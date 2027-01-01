#!/usr/bin/env python3
"""
Bulk Batch Transcription: transcribe a folder of recordings, or a list of URLs, with the Batch API.

Jobs run concurrently under a cap, and a manifest records every job ID as soon as it exists, so a
rerun resumes without submitting (and paying for) a file twice. Title_01.wav -> srt/Title_01.srt.
"""

from __future__ import annotations

import argparse
import asyncio
import dataclasses
import hashlib
import io
import json
import os
import secrets
import sys
import time
from datetime import datetime, timedelta, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

import features as feature_options
import mutagen
from dotenv import load_dotenv
from rich.console import Console, Group
from rich.live import Live
from rich.progress import (
    BarColumn,
    DownloadColumn,
    Progress,
    SpinnerColumn,
    TaskID,
    TextColumn,
    TimeElapsedColumn,
    TimeRemainingColumn,
    TransferSpeedColumn,
)
from rich.table import Column

from speechmatics.batch import (
    AsyncClient,
    AuthenticationError,
    BatchError,
    ConnectionConfig,
    FetchData,
    FormatType,
    JobConfig,
    JobError,
    JobExpiredError,
    JobStatus,
    JobType,
    Model,
    TransportError,
)
from speechmatics.batch import ConnectionError as SpeechmaticsConnectionError
from speechmatics.batch import TimeoutError as JobWaitTimeout

# speechmatics-batch 1.2.0 does not re-export TrackingConfig from the package root.
from speechmatics.batch._models import TrackingConfig

load_dotenv()

# The Batch API's documented input formats; the docs call this list exhaustive
SUPPORTED_EXTENSIONS = {".aac", ".amr", ".flac", ".m4a", ".mp3", ".mp4", ".mpeg", ".mpg", ".oga", ".ogg", ".wav"}
# Other media often found in video archives: reported with an audio-extraction hint instead of uploaded
OTHER_MEDIA_EXTENSIONS = {
    ".3gp",
    ".avi",
    ".m4v",
    ".mkv",
    ".mov",
    ".mts",
    ".mxf",
    ".opus",
    ".ts",
    ".webm",
    ".wma",
    ".wmv",
}
MAX_UPLOAD_BYTES = 1024**3  # Uploaded files must be under 1 GB; host larger files and use --urls
MELIA = Model.MELIA_1.value  # "melia-1": multilingual model, the default here
OAK = Model.OAK_1.value  # "oak-1": multilingual, tuned for healthcare audio; same options as Melia 1
MODELS = (MELIA, OAK, Model.ENHANCED.value, Model.STANDARD.value)
SUBMITS_PER_SECOND = 5.0  # Half the documented guidance of 10 new jobs per second
MAX_SUBMIT_ATTEMPTS = 4
RETRY_DELAY_S = 5.0  # First back-off after a failed submission; doubles each attempt, up to a minute
RATE_LIMIT_DELAY_S = 30.0  # First pause of all submissions after an HTTP 429; doubles, up to 5 minutes
MAX_RATE_LIMITED = 12  # 429s one file may get (about 45 minutes of pauses) before it is left for the next run
MAX_REJECTED_IN_A_ROW = 5  # Stop submitting when this many files in a row are rejected: something account-wide
LOOKUP_DELAY_S = 15.0  # Give an accepted-but-unconfirmed job time to appear before searching for it
LOOKUP_MARGIN = timedelta(minutes=10)  # Tolerance for clock differences when matching job creation times
JOB_TAG = "academy-bulk-batch"
OUTPUT_FORMATS = ("srt", "txt", "json")

# Job states recorded in the manifest
PENDING = "pending"  # not submitted yet
SUBMITTING = "submitting"  # a submission started; the job may or may not exist on the server
RUNNING = "running"  # the server has the job; its ID is recorded
DONE = "done"  # transcripts downloaded
FAILED = "failed"  # will not succeed without a change (see "error")
NOT_SUBMITTED = (PENDING, SUBMITTING)  # an interrupted submission is checked, then usually sent again


class LookupUnavailable(Exception):
    """The job list could not be searched, so a submission's outcome is still unknown."""


class AccountMismatch(Exception):
    """The manifest has jobs in flight that were submitted with a different API key."""


class BatchStopped(Exception):
    """The account refused new jobs (for example, out of credit), so the batch stops with its progress saved."""


def key_fingerprint(api_key: str) -> str:
    """A short one-way hash that tells API keys apart without storing or printing the key."""
    return hashlib.sha256(f"bulk-batch-transcription:{api_key}".encode("utf-8")).hexdigest()[:12]


def audio_seconds(path: Path) -> Optional[float]:
    """Duration from the file's header, without decoding it; None when it cannot be read."""
    try:
        media = mutagen.File(path)
    except Exception:  # Unknown or damaged headers: the Batch API may still accept the file
        return None
    length = getattr(media.info, "length", None) if media is not None else None
    return float(length) if length else None


def format_hours(seconds: float) -> str:
    return f"{seconds / 3600:.1f} hours" if seconds >= 3600 else f"{seconds / 60:.1f} minutes"


@dataclasses.dataclass(frozen=True)
class Item:
    """One recording to transcribe: a local file or a URL the Batch API fetches."""

    key: str  # Manifest key: the path relative to the input folder, or the URL
    name: str  # Output name without any extension: Title_01.wav -> Title_01
    path: Optional[Path] = None
    url: Optional[str] = None
    size: Optional[int] = None
    seconds: Optional[float] = None  # Audio duration, when the file header gives it
    supported: bool = True  # False for media the Batch API does not accept as an upload
    rename_matched: bool = True  # False when --rename-suffix was given but this name does not end in it

    @property
    def legacy_reference(self) -> str:
        """Older manifests used the path or URL alone to recover an unconfirmed submission."""
        return hashlib.sha256(self.key.encode("utf-8")).hexdigest()[:32]


class Manifest:
    """Job state on disk, rewritten atomically after every change so a crash never loses a job ID."""

    def __init__(self, path: Path):
        self.path = path
        data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        self.account: Optional[str] = data.get("account")  # key_fingerprint() of the key that submitted the jobs
        self.jobs: dict[str, dict[str, Any]] = data.get("jobs", {})

    def get(self, key: str) -> dict[str, Any]:
        return self.jobs.setdefault(key, {"status": PENDING})

    def update(self, key: str, **fields: Any) -> None:
        self.get(key).update(fields)
        self.save()

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temp = self.path.with_name(self.path.name + ".tmp")
        data = {"version": 1, "account": self.account, "jobs": self.jobs}
        temp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(temp, self.path)
                return
            except PermissionError:  # Windows: another process (e.g. a virus scanner) briefly holds the file
                if attempt == 4:
                    raise
                time.sleep(0.2)


class SubmitRateLimiter:
    """Spaces job submissions evenly to stay below the Batch API's POST rate guidance."""

    def __init__(self, per_second: float):
        self.interval = 1.0 / per_second
        self.next_slot = 0.0
        self.lock = asyncio.Lock()

    async def wait(self) -> None:
        async with self.lock:
            now = time.monotonic()
            if self.next_slot > now:
                await asyncio.sleep(self.next_slot - now)
            self.next_slot = max(now, self.next_slot) + self.interval

    def pause(self, seconds: float) -> None:
        """Hold back every submission, not just the one that was refused."""
        self.next_slot = max(self.next_slot, time.monotonic() + seconds)


@dataclasses.dataclass
class Run:
    """Everything the workers share."""

    client: Any
    args: argparse.Namespace
    manifest: Manifest
    output_dir: Path
    total: int
    limiter: SubmitRateLimiter = dataclasses.field(default_factory=lambda: SubmitRateLimiter(SUBMITS_PER_SECOND))
    slots: Optional[asyncio.Semaphore] = None
    finished: int = 0
    rejected_in_a_row: int = 0
    stopping: bool = False  # Set when the batch must stop; no new submission starts after it
    display: Display = dataclasses.field(default_factory=lambda: Display([], enabled=False))

    def log(self, item: Item, message: str) -> None:
        self.display.log(f"[{self.finished:>{len(str(self.total))}}/{self.total}] {item.name}: {message}")

    def mark_finished(self, item: Item) -> None:
        self.finished += 1
        self.display.finished(item)

    def fail(self, item: Item, error: str) -> None:
        self.manifest.update(item.key, status=FAILED, error=error)
        self.mark_finished(item)
        self.log(item, f"FAILED - {error}")


# --- Showing progress --------------------------------------------------------


class UploadReader(io.BufferedReader):
    """
    An audio file opened for upload, reporting how far the upload has read it.

    The SDK reads a file *path* into memory before sending it; an open file is
    streamed in small chunks instead, so ten 1 GB uploads at once stay cheap.
    """

    def __init__(self, path: Path, on_progress: Callable[[int], None]):
        super().__init__(io.FileIO(str(path), "rb"))
        self.on_progress = on_progress

    def read(self, size: Optional[int] = -1) -> bytes:
        data = super().read(size)
        self.on_progress(self.tell())
        return data

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        position = super().seek(offset, whence)  # A retried request rewinds, and the bar follows it back
        self.on_progress(position)
        return position


class Display:
    """
    Terminal progress: a batch bar, a bar per upload, and a timer per job (the API reports no
    transcription percentage). Plain log lines when piped. Every line also goes to log_path.
    """

    def __init__(self, items: list[Item], enabled: bool, log_path: Optional[Path] = None):
        self.enabled = enabled
        self.log_path = log_path
        self.live: Optional[Live] = None
        if not enabled:
            return
        self.console = Console()  # Bound to the stdout of the moment, so a redirected run gets no bars
        self.files = len(items)
        self.by_audio = bool(items) and all(item.seconds for item in items)
        self.total = sum(item.seconds for item in items) if self.by_audio else len(items)
        self.files_done = 0
        self.amount_done = 0.0

        # One line per bar however narrow the terminal: columns are cut short with "...", never wrapped.
        # Each percentage sits in its line's first column, so a narrow terminal loses the bar before the number.
        def fit(**options: Any) -> Column:
            return Column(no_wrap=True, overflow="ellipsis", **options)

        self.batch = Progress(
            TextColumn("[bold]Batch[/] {task.percentage:>3.0f}%  {task.fields[detail]}", table_column=fit()),
            BarColumn(bar_width=None, table_column=fit(ratio=1)),
            TimeRemainingColumn(table_column=fit()),
            speed_estimate_period=900,  # Files finish in bursts; average over 15 minutes for a steadier ETA
            expand=True,
        )
        self.uploads = Progress(
            TextColumn("  uploading     {task.percentage:>3.0f}%  {task.description}", table_column=fit(min_width=12)),
            BarColumn(bar_width=20, table_column=fit()),
            DownloadColumn(table_column=fit()),
            TransferSpeedColumn(table_column=fit()),
        )
        self.jobs = Progress(
            TextColumn("  transcribing  {task.description}", table_column=fit(min_width=12)),
            SpinnerColumn("dots", table_column=fit()),
            TimeElapsedColumn(table_column=fit()),
        )
        self.batch_task = self.batch.add_task("", total=self.total, detail="")
        self.tasks: dict[tuple[str, str], TaskID] = {}
        self.refresh_batch()

    def __enter__(self) -> Display:
        if self.enabled:
            self.live = Live(Group(self.batch, self.uploads, self.jobs), console=self.console, refresh_per_second=4)
            self.live.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        if self.live:
            self.live.stop()
            self.live = None

    def log(self, line: str) -> None:
        if self.log_path:
            try:
                with self.log_path.open("a", encoding="utf-8") as log_file:
                    log_file.write(f"{datetime.now(timezone.utc):%Y-%m-%d %H:%M:%S} {line}\n")
            except OSError:
                pass  # The manifest is the record that matters; never stop a batch over the log
        if self.live:
            self.live.console.print(line, markup=False, highlight=False, soft_wrap=True)  # Above the bars, unbroken
        else:
            print(line, flush=True)

    def refresh_batch(self) -> None:
        detail = f"{self.files_done}/{self.files} files"
        if self.by_audio:
            detail += f"  {self.amount_done / 3600:.1f} / {self.total / 3600:.1f} h"
        self.batch.update(self.batch_task, completed=self.amount_done, detail=detail)

    def finished(self, item: Item) -> None:
        if not self.enabled:
            return
        self.files_done += 1
        self.amount_done += item.seconds if self.by_audio else 1
        self.refresh_batch()

    def upload_started(self, item: Item) -> Callable[[int], None]:
        if not self.enabled:
            return lambda position: None
        task = self.uploads.add_task(item.name, total=item.size)
        self.tasks[("upload", item.key)] = task
        return lambda position: self.uploads.update(task, completed=position)

    def upload_ended(self, item: Item) -> None:
        if self.enabled and (task := self.tasks.pop(("upload", item.key), None)) is not None:
            self.uploads.remove_task(task)

    def job_started(self, item: Item) -> None:
        if self.enabled:
            self.tasks[("job", item.key)] = self.jobs.add_task(item.name, total=None)

    def job_ended(self, item: Item) -> None:
        if self.enabled and (task := self.tasks.pop(("job", item.key), None)) is not None:
            self.jobs.remove_task(task)


# --- Discovering work -------------------------------------------------------


def output_stem(stem: str, rename: Optional[tuple[str, str]]) -> tuple[str, bool]:
    """
    Apply --rename-suffix FROM TO to the end of a file name (without its extension).

    Returns the output name and whether FROM matched. FROM must be the whole last part of the
    name, so VO AS turns EP000101-EN-VO into EP000101-EN-AS but leaves BRAVO alone.
    """
    if not rename:
        return stem, True
    old, new = rename
    head = stem[: len(stem) - len(old)]
    if not stem.endswith(old) or (old[0].isalnum() and head and head[-1].isalnum()):
        return stem, False
    return head + new, True


def discover_files(folder: Path, rename: Optional[tuple[str, str]] = None) -> list[Item]:
    """Every audio or video file under the folder, in a stable order, named for output (Title_01.wav -> Title_01)."""
    items = []
    for path in sorted(folder.rglob("*")):
        suffix = path.suffix.lower()
        if not path.is_file() or suffix not in SUPPORTED_EXTENSIONS | OTHER_MEDIA_EXTENSIONS:
            continue
        relative = path.relative_to(folder)
        stem, matched = output_stem(relative.stem, rename)
        supported = suffix in SUPPORTED_EXTENSIONS
        items.append(
            Item(
                key=relative.as_posix(),  # The manifest always keys on the source file
                name=relative.with_name(stem).as_posix(),
                path=path,
                size=path.stat().st_size,
                seconds=audio_seconds(path) if supported else None,
                supported=supported,
                rename_matched=matched,
            )
        )
    return items


def discover_urls(list_file: Path, rename: Optional[tuple[str, str]] = None) -> list[Item]:
    """One URL per line; blank lines and lines starting with # are ignored."""
    lines = (line.strip() for line in list_file.read_text(encoding="utf-8").splitlines())
    return url_items([line for line in lines if line and not line.startswith("#")], rename)


def url_items(urls: list[str], rename: Optional[tuple[str, str]] = None) -> list[Item]:
    """Items for a list of URLs (duplicates dropped), named after each URL's file name."""
    urls = list(dict.fromkeys(urls))
    items = []
    for url in urls:
        # Prefix a short hash so two URLs ending in the same filename get separate outputs
        stem, matched = output_stem(Path(urlsplit(url).path).stem or "audio", rename)
        digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:8]
        items.append(Item(key=url, name=f"{digest}-{stem}", url=url, rename_matched=matched))
    return items


def name_clashes(items: list[Item]) -> dict[str, list[Item]]:
    """Output names used by more than one input. Case is ignored: Windows and macOS file systems ignore it too."""
    groups: dict[str, list[Item]] = {}
    for item in items:
        groups.setdefault(item.name.lower(), []).append(item)
    return {name: group for name, group in groups.items() if len(group) > 1}


def report_names(args: argparse.Namespace, items: list[Item]) -> bool:
    """Print naming problems before anything is submitted; return False if the batch must not start."""
    unmatched = [item for item in items if not item.rename_matched]
    if unmatched:
        print(f"Warning: {len(unmatched)} files do not end in {args.rename_suffix[0]!r}; their outputs keep the name:")
        for item in unmatched:
            print(f"  {item.key} -> {item.name}")
    clashes = name_clashes(items)
    if clashes:
        print(f"Error: {len(clashes)} output names would be written by more than one file; nothing was submitted:")
        for group in clashes.values():
            print(f"  {group[0].name}: {', '.join(item.key for item in group)}")
        print("Rename or move one file in each group (or change --rename-suffix), then run again.")
    if unmatched or clashes:
        print()
    return not clashes


# --- Talking to the Batch API ----------------------------------------------


def job_config(args: argparse.Namespace, item: Item, reference: str) -> JobConfig:
    # domain (the Spanish & English pack) and link_auth_headers (private links) are only set by the web app
    auth_headers = getattr(args, "link_auth_headers", None) or None
    features = getattr(args, "features", None) or {}  # Optional extras such as translation: see features.py
    return JobConfig(
        type=JobType.TRANSCRIPTION,
        transcription_config=feature_options.transcription_config(
            language=args.language,  # "multi" on Melia 1 and Oak 1; a code or "auto" on Enhanced/Standard
            model=Model(args.model),
            diarization=args.diarization,
            language_hints=args.language_hints or None,  # Melia 1 and Oak 1 only
            domain=getattr(args, "domain", None),
            features=features,
        ),
        fetch_data=FetchData(url=item.url, auth_headers=auth_headers) if item.url else None,
        tracking=TrackingConfig(title=item.name[-200:], reference=reference, tags=[JOB_TAG]),
        **feature_options.job_extras(args.language, features),
    )


def submit_failure_kind(error: Exception) -> str:
    """
    Classify a failed submission.

    "busy"    - HTTP 429: rate or concurrent-job limit; nothing was created, so wait and send again
    "account" - HTTP 402: the account cannot take new jobs; nothing was created, so stop the batch
    "fatal"   - the request can never succeed as it is (bad file, invalid config, rejected input)
    "unknown" - the response was lost, so the job may already exist and must be looked up first

    401 and 403 never reach here: the SDK raises AuthenticationError for them.
    """
    cause = error.__cause__ if isinstance(error, BatchError) else error
    if isinstance(cause, TransportError) and cause.status_code is not None:
        if cause.status_code == 429:
            return "busy"
        if cause.status_code == 402:
            return "account"
        if 400 <= cause.status_code < 500:
            return "fatal"
        return "unknown"  # 5xx: the server may have stored the job before failing
    if isinstance(cause, (TransportError, SpeechmaticsConnectionError)):
        return "unknown"  # Timeout or dropped connection mid-upload
    return "fatal"  # Unreadable file or invalid configuration


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


async def find_submitted_job(client: Any, item: Item, submitted_at: datetime, reference: str) -> Optional[str]:
    """
    Find the job an earlier submission of this item created, if any.

    The job list omits tracking metadata, so candidates are checked with
    get_job_info(). The list also ignores created_after, so pages are read
    newest first with created_before until they are older than the submission.
    """
    earliest = submitted_at - LOOKUP_MARGIN
    before = None
    while True:
        jobs = await client.list_jobs(limit=100, created_before=before)
        for job in jobs:
            if parse_time(job.created_at) < earliest:
                return None
            if job.status == JobStatus.DELETED or (item.path and job.data_name != item.path.name):
                continue
            details = await client.get_job_info(job.id, wait=0)
            tracking = details.config.tracking if details.config else None
            if tracking and tracking.reference == reference:
                return job.id
        if len(jobs) < 100:
            return None
        before = jobs[-1].created_at


async def recover_job(run: Run, item: Item) -> Optional[str]:
    """Resolve a submission with an unknown outcome: adopt the job if it exists, else return None."""
    entry = run.manifest.get(item.key)
    submitted_at = parse_time(entry["submit_started"])
    reference = entry.get("reference") or item.legacy_reference
    settle = LOOKUP_DELAY_S - (datetime.now(timezone.utc) - submitted_at).total_seconds()
    if settle > 0:
        await asyncio.sleep(settle)
    try:
        job_id = await find_submitted_job(run.client, item, submitted_at, reference)
    except (BatchError, JobError) as error:
        raise LookupUnavailable(str(error)) from error
    if job_id:
        run.manifest.update(item.key, status=RUNNING, job_id=job_id)
        run.log(item, f"found the job from the earlier submission ({job_id}); not resubmitting")
    return job_id


async def send(run: Run, item: Item, reference: str) -> Any:
    """Upload one file, streamed from disk with its progress shown, or hand the API the item's URL."""
    config = job_config(run.args, item, reference)
    if not item.path:
        return await run.client.submit_job(None, config=config)  # The API fetches item.url itself
    with UploadReader(item.path, run.display.upload_started(item)) as audio:
        try:
            return await run.client.submit_job(audio, config=config)
        finally:
            run.display.upload_ended(item)


async def submit(run: Run, item: Item) -> Optional[str]:
    """Submit one item, retrying only when the job is known not to exist."""
    # Two batches on the same account can contain different recordings under the same relative path.
    reference = secrets.token_hex(16)
    attempts = rate_limited = 0
    while attempts < MAX_SUBMIT_ATTEMPTS:
        await run.limiter.wait()
        if run.stopping:  # Another worker hit an account-wide refusal: leave this item for the next run
            return None
        # Record the attempt before sending, so a crash mid-upload is detected on the next run
        run.manifest.update(item.key, status=SUBMITTING, submit_started=now_iso(), reference=reference)
        try:
            job = await send(run, item, reference)
        except AuthenticationError:
            run.stopping = True
            run.manifest.update(item.key, status=PENDING)  # Refused outright, so no job exists
            raise
        except BatchError as error:
            kind = submit_failure_kind(error)
            if kind == "account":
                run.stopping = True
                run.manifest.update(item.key, status=PENDING)
                raise BatchStopped(f"the API refused new jobs: {error}") from error
            if kind == "busy":
                # Refused, so nothing was created. Pause everyone: more requests now would only be refused too.
                run.manifest.update(item.key, status=PENDING)
                rate_limited += 1
                if rate_limited > MAX_RATE_LIMITED:
                    run.log(item, "still rate limited; left unsubmitted for the next run")
                    return None
                delay = min(300.0, RATE_LIMIT_DELAY_S * 2 ** (rate_limited - 1))
                run.limiter.pause(delay)
                run.log(item, f"rate limited ({error}); pausing submissions for {delay:.0f}s")
                continue
            if kind == "fatal":
                run.fail(item, f"submission rejected: {error}")
                run.rejected_in_a_row += 1
                if run.rejected_in_a_row >= MAX_REJECTED_IN_A_ROW:
                    run.stopping = True
                    raise BatchStopped(
                        f"{run.rejected_in_a_row} submissions in a row were rejected, most recently: {error}. "
                        "Check the error, then rerun with --retry-failed"
                    ) from error
                return None
            attempts += 1
            run.log(item, f"submission outcome unknown ({error}); checking whether the job was created")
            job_id = await recover_job(run, item)
            if job_id:
                return job_id
            delay = min(60.0, RETRY_DELAY_S * 2 ** (attempts - 1))
            run.log(item, f"submission attempt {attempts} did not create a job; retrying in {delay:.0f}s")
            await asyncio.sleep(delay)
        else:
            run.rejected_in_a_row = 0
            run.manifest.update(item.key, status=RUNNING, job_id=job.id, model=run.args.model, error=None)
            run.log(item, f"submitted as job {job.id}")
            return job.id
    run.fail(item, f"gave up after {MAX_SUBMIT_ATTEMPTS} submission attempts")
    return None


def output_formats(args: argparse.Namespace) -> list[str]:
    """The chosen formats, plus JSON when an option's results only exist there (entities, events, sentiment)."""
    formats = list(args.formats)
    if "json" not in formats and feature_options.needs_json(getattr(args, "features", None) or {}):
        formats.append("json")
    return formats


async def transcript_json(client: Any, job_id: str, transcript: Any) -> dict[str, Any]:
    """
    The JSON transcript exactly as the API returns it. The SDK's Transcript model drops some
    fields (each entity's entity_class, for one), so the raw response is read when possible.
    """
    transport = getattr(client, "_transport", None)  # Private in speechmatics-batch 1.2.0; no public raw call yet
    if transport is not None:
        try:
            return await transport.get(f"/jobs/{job_id}/transcript", params={"format": "json-v2"})
        except (BatchError, JobError, TransportError):
            pass  # Fall back to the parsed copy rather than lose the job's outputs
    return transcript_to_dict(transcript)


def transcript_to_dict(transcript: Any) -> dict[str, Any]:
    """Turn the SDK's Transcript back into JSON, leaving out fields the API did not send."""

    def clean(value: Any) -> Any:
        if isinstance(value, dict):
            return {key: clean(inner) for key, inner in value.items() if inner is not None}
        if isinstance(value, list):
            return [clean(inner) for inner in value]
        if isinstance(value, Enum):
            return value.value
        return value

    return clean(dataclasses.asdict(transcript))


async def collect(run: Run, item: Item, job_id: str) -> None:
    """Wait for a job, save its transcripts, and optionally delete it from Speechmatics."""
    run.display.job_started(item)
    try:
        transcript = await run.client.wait_for_completion(
            job_id, polling_interval=30.0, min_polling_interval=5.0, timeout=run.args.job_timeout
        )
    except JobWaitTimeout:
        run.display.job_ended(item)
        run.log(item, f"job {job_id} still running after {run.args.job_timeout:.0f}s; rerun to keep waiting")
        return
    except JobExpiredError:
        run.display.job_ended(item)
        run.fail(item, f"job {job_id} expired (results are kept for 7 days); use --retry-failed to resubmit")
        return
    except JobError as error:
        run.display.job_ended(item)
        # A rejected job is final; a status check that kept failing is not, so ask once more
        details = await run.client.get_job_info(job_id, wait=0)
        if details.status in (JobStatus.REJECTED, JobStatus.DELETED):
            reasons = "; ".join(str(detail.message) for detail in details.errors or []) or str(error)
            run.fail(item, f"job {job_id} {details.status.value}: {reasons}")
        else:
            run.log(item, f"could not read job {job_id} status ({error}); rerun to keep waiting")
        return

    run.display.job_ended(item)
    formats = output_formats(run.args)
    features = feature_options.active(getattr(run.args, "features", None) or {})
    raw = await transcript_json(run.client, job_id, transcript) if "json" in formats or features else None
    files: dict[str, str] = {}
    for output_format in formats:
        # One folder per format, so the subtitles can be zipped and delivered on their own
        path = f"{output_format}/{item.name}.{output_format}"
        if output_format == "json":
            files[path] = json.dumps(raw, indent=2, ensure_ascii=False)
        else:
            files[path] = await run.client.get_transcript(job_id, format_type=FormatType(output_format))
    if raw is not None:
        # Translations, summary, chapters and topics: the TXT and SRT transcripts leave these out
        files.update(feature_options.extra_outputs(raw, item.name, run.args.formats))
        for problem in feature_options.feature_errors(raw):
            run.log(item, f"warning: {problem}")
    outputs = []
    for path, content in files.items():
        target = run.output_dir / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        outputs.append(path)

    run.manifest.update(item.key, status=DONE, outputs=outputs, duration=transcript.job.duration, finished=now_iso())
    run.mark_finished(item)
    minutes = (transcript.job.duration or 0) / 60
    run.log(item, f"done ({minutes:.1f} min of audio, job {job_id}) -> {', '.join(outputs)}")

    if run.args.delete_after_download:
        try:
            await run.client.delete_job(job_id)
            run.manifest.update(item.key, deleted=True)
        except JobError as error:
            run.log(item, f"transcripts saved, but deleting job {job_id} failed: {error}")


async def process(run: Run, item: Item) -> None:
    """Take one item from wherever the manifest says it stopped through to saved transcripts."""
    async with run.slots:
        entry = run.manifest.get(item.key)
        try:
            if entry["status"] == SUBMITTING:
                run.log(item, "the last run stopped mid-submission; checking whether the job was created")
                if not await recover_job(run, item):
                    run.manifest.update(item.key, status=PENDING)
            if entry["status"] == PENDING:
                if not await submit(run, item):
                    return
            await collect(run, item, entry["job_id"])
        except LookupUnavailable as error:
            run.log(item, f"could not confirm whether the job exists ({error}); not resubmitting - rerun later")
        except (AuthenticationError, BatchStopped):
            raise
        except Exception as error:  # Keep the recorded state, so a rerun resumes from here
            run.log(item, f"error ({type(error).__name__}: {error}); rerun to resume")


# --- Running a batch ---------------------------------------------------------


def prepare(run: Run, items: list[Item]) -> list[Item]:
    """Decide which items need work, and reject files the API would refuse."""
    todo = []
    for item in items:
        entry = run.manifest.get(item.key)
        if entry["status"] == FAILED and run.args.retry_failed:
            run.manifest.update(item.key, status=PENDING, job_id=None, error=None)
        if entry["status"] == DONE:
            run.mark_finished(item)
        elif entry["status"] == FAILED:
            run.mark_finished(item)
            run.log(item, f"skipped, failed earlier: {entry.get('error')} (use --retry-failed)")
        elif entry["status"] == PENDING and not item.supported:
            run.fail(item, f"{item.path.suffix} is not a Batch API input format; {extract_hint(item)}")
        elif entry["status"] == PENDING and item.size is not None and item.size >= MAX_UPLOAD_BYTES:
            gigabytes = item.size / 1024**3
            run.fail(item, f"{gigabytes:.2f} GB is over the 1 GB upload limit; {extract_hint(item)}, or use --urls")
        else:
            todo.append(item)
    run.manifest.save()
    return todo


def extract_hint(item: Item) -> str:
    """A smaller file with the same speech: lossless FLAC for big WAVs, the audio track alone for video."""
    if item.path.suffix.lower() == ".wav":
        return (
            f'convert it to FLAC (lossless, about half the size): ffmpeg -i "{item.path.name}" "{item.path.stem}.flac"'
        )
    return f'extract the audio first: ffmpeg -i "{item.path.name}" -vn -c:a aac "{item.path.stem}.m4a"'


def check_account(manifest: Manifest, account: Optional[str]) -> None:
    """Jobs belong to the account that submitted them, so refuse to resume them with a different API key."""
    if account is None:
        return
    in_flight = sum(entry["status"] in (SUBMITTING, RUNNING) for entry in manifest.jobs.values())
    if manifest.account and manifest.account != account and in_flight:
        raise AccountMismatch(
            f"{in_flight} jobs in {manifest.path} were submitted with a different API key. "
            "Rerun with that key, or use a new --output folder."
        )
    manifest.account = account


def summarise(run: Run, items: list[Item]) -> int:
    """Print totals for this batch; return a process exit code (0 only when everything is done)."""
    entries = [run.manifest.get(item.key) for item in items]
    counts = {state: sum(entry["status"] == state for entry in entries) for state in (DONE, FAILED, RUNNING, PENDING)}
    unconfirmed = sum(entry["status"] == SUBMITTING for entry in entries)
    seconds = sum(entry.get("duration") or 0 for entry in entries if entry["status"] == DONE)
    audio = format_hours(seconds)
    say = run.display.log  # Shown, and kept in run.log
    say("")
    say(
        f"Done: {counts[DONE]}  Failed: {counts[FAILED]}  Still running: {counts[RUNNING]}  "
        f"Not submitted: {counts[PENDING]}  Unconfirmed submissions: {unconfirmed}"
    )
    say(f"Audio transcribed: {audio}  |  Manifest: {run.manifest.path}")
    if counts[DONE] < len(items):
        say("Rerun the same command to continue; finished files are skipped and no file is submitted twice.")
    return 0 if counts[DONE] == len(items) else 1


async def run_batch(
    client: Any,
    args: argparse.Namespace,
    items: list[Item],
    account: Optional[str] = None,
    display: Optional[Display] = None,
    on_run: Optional[Callable[[Run], None]] = None,
) -> int:
    """
    Transcribe the items, resuming from the manifest in args.output.

    The web server (server.py) passes its own display to receive the progress events, and
    on_run to get hold of the Run so it can pause it (run.stopping) between files.
    """
    if not report_names(args, items):  # Two files writing the same subtitles: refuse before anything is billed
        return 1
    output_dir = Path(args.output)
    run = Run(
        client=client,
        args=args,
        manifest=Manifest(output_dir / "manifest.json"),
        output_dir=output_dir,
        total=len(items),
    )
    check_account(run.manifest, account)
    run.slots = asyncio.Semaphore(args.concurrency)
    output_dir.mkdir(parents=True, exist_ok=True)
    if display is None:
        display = Display(items, enabled=sys.stdout.isatty() and not args.no_progress, log_path=output_dir / "run.log")
    run.display = display
    if on_run:
        on_run(run)
    todo = prepare(run, items)
    new = [item for item in todo if run.manifest.get(item.key)["status"] in NOT_SUBMITTED]
    say = run.display.log  # Shown, and kept in run.log
    say(f"{len(items)} files, {len(todo)} to process, up to {args.concurrency} at a time")
    say(describe_settings(args))
    say(f"{describe_audio(new)} not yet submitted")
    say("")
    stopped = None
    try:
        with run.display:
            async with asyncio.TaskGroup() as group:  # An authentication error or a stop cancels the whole batch
                for item in todo:
                    group.create_task(process(run, item))
    except* AuthenticationError as errors:
        raise errors.exceptions[0] from None
    except* BatchStopped as errors:
        stopped = errors.exceptions[0]
    code = summarise(run, items)
    if stopped:
        say("")
        say(f"Stopped early: {stopped}")
        say("Progress is saved. Once the account can take jobs again, rerun the same command to continue.")
        return 1
    return code


def describe_settings(args: argparse.Namespace) -> str:
    """What every job is sent with, including where the model came from, so a costlier model is never a surprise."""
    speakers = "speaker labels on" if args.diarization else "speaker labels off"
    hints = f", language hints {','.join(args.language_hints)}" if args.language_hints else ""
    naming = f" (names ending {args.rename_suffix[0]} -> {args.rename_suffix[1]})" if args.rename_suffix else ""
    extras = feature_options.describe(getattr(args, "features", None) or {})
    return (
        f"Model {args.model} ({args.model_source}), language {args.language}{hints}, {speakers}, "
        f"outputs {', '.join(output_formats(args))}{naming}" + (f"\nOptions: {extras}" if extras else "")
    )


def describe_audio(items: list[Item]) -> str:
    """Total duration from the file headers; billing is by audio duration."""
    known = [item.seconds for item in items if item.seconds]
    text = f"{len(items)} files, {format_hours(sum(known))} of audio"
    if len(known) < len(items):
        text += f" ({len(items) - len(known)} of unknown length not included)"
    return text


def dry_run(args: argparse.Namespace, items: list[Item]) -> int:
    manifest = Manifest(Path(args.output) / "manifest.json")
    clashing = {item.key for group in name_clashes(items).values() for item in group}
    blocked = 0
    for item in items:
        status = manifest.jobs.get(item.key, {}).get("status", PENDING)
        size = f"{item.size / 1024**2:8.1f} MB" if item.size is not None else "     URL"
        length = f"{item.seconds / 60:6.1f} min" if item.seconds else "     ? min"
        flag = ""
        if item.key in clashing:
            flag = "  <- output name used by another file"
        elif not item.supported:
            flag = "  <- not an accepted format, extract the audio"
        elif item.size and item.size >= MAX_UPLOAD_BYTES:
            flag = "  <- over 1 GB, convert it or use --urls"
        elif not item.rename_matched:
            flag = f"  <- does not end in {args.rename_suffix[0]}, name kept"
        blocked += bool(flag)
        renamed = f"{item.key} -> " if args.rename_suffix else ""
        print(f"{size}  {length}  {status:<10}  {renamed}{item.name}{flag}")
    pending = [item for item in items if manifest.jobs.get(item.key, {}).get("status", PENDING) in NOT_SUBMITTED]
    total_gb = sum(item.size or 0 for item in pending if item.supported) / 1024**3
    print(f"\n{describe_settings(args)}")
    print(f"{describe_audio(pending)} not yet submitted, {total_gb:.2f} GB to upload")
    print(f"{blocked} need attention first. Nothing was submitted.\n")
    names_ok = report_names(args, items)
    return 0 if names_ok else 1


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Transcribe many recordings with the Speechmatics Batch API.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("folder", nargs="?", type=Path, help="folder of audio or video files (searched recursively)")
    source.add_argument("--urls", type=Path, help="text file with one media URL per line, fetched by the API")
    parser.add_argument("--model", help=f"{', '.join(MODELS)} (default: {MELIA}, or SPEECHMATICS_MODEL)")
    parser.add_argument(
        "--language",
        default=os.getenv("SPEECHMATICS_LANGUAGE"),
        help="Melia 1/Oak 1: multi (default) or a language code; Enhanced/Standard: a code or auto, e.g. en",
    )
    parser.add_argument(
        "--language-hints",
        default=os.getenv("SPEECHMATICS_LANGUAGE_HINTS", ""),
        help="Melia 1/Oak 1 only: comma-separated languages you expect, e.g. en,es",
    )
    parser.add_argument("--diarization", action="store_true", help="label speakers (S1, S2, ...)")
    parser.add_argument(
        "--features",
        dest="features_file",
        type=Path,
        help="JSON file of extra options such as translation, summary or redaction (see features.py)",
    )
    parser.add_argument("--output", default="transcripts", help="output folder, also holds manifest.json")
    parser.add_argument("--formats", default="srt,txt,json", help=f"comma-separated, from {', '.join(OUTPUT_FORMATS)}")
    parser.add_argument(
        "--rename-suffix",
        nargs=2,
        metavar=("FROM", "TO"),
        help="replace FROM at the end of each file name with TO in output names, e.g. VO AS: X-VO.wav -> X-AS.srt",
    )
    parser.add_argument("--concurrency", type=int, default=10, help="jobs in flight at once (default: 10)")
    parser.add_argument("--job-timeout", type=float, default=7200, help="seconds to wait per job before moving on")
    parser.add_argument("--upload-timeout", type=float, default=1800, help="seconds allowed for each API request")
    parser.add_argument("--retry-failed", action="store_true", help="resubmit items that failed earlier")
    parser.add_argument("--delete-after-download", action="store_true", help="delete each job once saved")
    parser.add_argument(
        "--no-progress", action="store_true", help="plain log lines only, no progress bars (automatic when piped)"
    )
    parser.add_argument("--dry-run", action="store_true", help="list what would be submitted, then stop")
    args = parser.parse_args(argv)
    args.formats = [value.strip().lower() for value in args.formats.split(",") if value.strip()]
    unknown = set(args.formats) - set(OUTPUT_FORMATS)
    if unknown or not args.formats:
        parser.error(f"--formats takes {', '.join(OUTPUT_FORMATS)}; got {args.formats}")
    if args.concurrency < 1:
        parser.error("--concurrency must be at least 1")
    if args.rename_suffix:
        old, new = args.rename_suffix
        if not old or any(separator in old + new for separator in "/\\"):
            parser.error("--rename-suffix takes two parts of a file name, e.g. VO AS")
        args.rename_suffix = (old, new)
    # Remember where the model came from: a stray SPEECHMATICS_MODEL would otherwise switch models silently
    if args.model:
        args.model_source = "from --model"
    elif os.getenv("SPEECHMATICS_MODEL"):
        args.model, args.model_source = os.getenv("SPEECHMATICS_MODEL"), "from SPEECHMATICS_MODEL"
    else:
        args.model, args.model_source = MELIA, "default"
    if args.model not in MODELS:
        parser.error(f"--model takes {', '.join(MODELS)}; got {args.model!r}")
    args.language_hints = [code.strip() for code in args.language_hints.split(",") if code.strip()]
    if feature_options.is_multilingual(args.model):
        args.language = args.language or "multi"
        if args.language == "auto":
            parser.error(f"--model {args.model} detects the language with multi, not auto")
    else:
        if not args.language or args.language == "multi":
            parser.error(f"--model {args.model} needs a language code or auto, e.g. --language en")
        if args.language_hints:
            parser.error("--language-hints only applies to --model melia-1 and oak-1")
    args.features = {}
    if args.features_file:
        try:
            args.features = json.loads(args.features_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            parser.error(f"--features could not be read: {error}")
        if not isinstance(args.features, dict):
            parser.error('--features must hold a JSON object, e.g. {"chapters": true}')
        problems = feature_options.check(args.model, args.language, args.features)
        if problems:
            parser.error("--features: " + " ".join(problems))
    return args


def main(argv: Optional[list[str]] = None) -> int:
    # Windows consoles default to a legacy code page that cannot print many non-English characters, such as "é" or "ł"
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    args = parse_args(argv)

    if args.urls:
        items = discover_urls(args.urls, args.rename_suffix)
    elif args.folder.is_dir():
        items = discover_files(args.folder, args.rename_suffix)
    else:
        print(f"Error: {args.folder} is not a folder")
        return 1
    if not items:
        print("Nothing to transcribe: no audio files or URLs found")
        return 1
    if args.dry_run:
        return dry_run(args, items)

    # The key is only ever read from the environment or .env, and is never printed or written to the manifest
    api_key = os.getenv("SPEECHMATICS_API_KEY")
    if not api_key:
        print("Error: SPEECHMATICS_API_KEY not set. Add it to your .env file.")
        return 1

    async def start() -> int:
        # The default request timeout (300 s) is too short to upload an hour of audio on a slow connection
        connection = ConnectionConfig(operation_timeout=args.upload_timeout)
        async with AsyncClient(api_key=api_key, conn_config=connection) as client:
            return await run_batch(client, args, items, account=key_fingerprint(api_key))

    try:
        return asyncio.run(start())
    except AuthenticationError as error:
        print(f"\nThe API refused the key ({error}).")
        print("Check SPEECHMATICS_API_KEY at portal.speechmatics.com: it may be mistyped or revoked,")
        print("or the account may be unable to take jobs (for example, out of credit).")
        print("Progress is saved; rerun the same command once it is fixed.")
        return 1
    except AccountMismatch as error:
        print(f"\nError: {error}")
        return 1
    except KeyboardInterrupt:
        print("\nStopped. Progress is saved; rerun the same command to resume without resubmitting.")
        return 130


if __name__ == "__main__":
    sys.exit(main())
