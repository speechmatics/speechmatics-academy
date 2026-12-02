#!/usr/bin/env python3
"""
Bulk Batch Transcription web app: serves ../public and runs batches with main.py's engine.

    python server.py   # or double-click "Start Bulk Transcribe" in the use-case folder

The API key comes from the page or from SPEECHMATICS_API_KEY in .env, and is never written to disk.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import io
import json
import os
import platform
import re
import socket
import statistics
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
import zipfile
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

import aiohttp
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

if sys.version_info < (3, 11):  # main.py uses asyncio.TaskGroup and except*
    sys.exit("Python 3.11 or newer is needed. Install it from https://www.python.org/downloads/ and start again.")

import features as feature_options  # noqa: E402
import main as engine  # noqa: E402
from main import (  # noqa: E402
    DONE,
    FAILED,
    MAX_UPLOAD_BYTES,
    PENDING,
    RUNNING,
    SUBMITTING,
    AccountMismatch,
    AsyncClient,
    AuthenticationError,
    ConnectionConfig,
    Item,
    Manifest,
    Run,
    discover_files,
    key_fingerprint,
    name_clashes,
    url_items,
)

HERE = Path(__file__).resolve().parent
PUBLIC = HERE.parent / "public"
DATA = Path(os.getenv("BULK_OUTPUT_DIR", str(HERE / "transcripts")))
MODELS = engine.MODELS
FORMATS = engine.OUTPUT_FORMATS
# Folders an option adds next to the formats (see features.extra_outputs); all go in the zip
EXTRA_FOLDERS = ("translations", "summary", "chapters", "topics")
LOG_LINES = 400
UPLOAD_TIMEOUT_S = 1800.0  # Allow an hour of audio to upload on a slow connection
JOB_TIMEOUT_S = 7200.0


def now_ms() -> int:
    return int(time.time() * 1000)


def iso_ms(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    try:
        return int(engine.parse_time(value).timestamp() * 1000)
    except ValueError:
        return None


def api_key_for(request: Request) -> Optional[str]:
    """The key the page sent, or the one in .env. Never logged or stored."""
    return request.headers.get("x-speechmatics-key") or os.getenv("SPEECHMATICS_API_KEY") or None


def slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "-", text).strip("-")[:40] or "batch"


# --- Request bodies -----------------------------------------------------------


class ScanRequest(BaseModel):
    path: str
    renameFrom: str = ""
    renameTo: str = ""


class LinkCheck(BaseModel):
    url: str = Field(max_length=4000)
    header: Optional[str] = Field(default=None, max_length=4000)


class GroupSpec(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    path: Optional[str] = None  # a folder on this computer
    include: Optional[list[str]] = None  # file keys to keep (files removed in the page are left out)
    urls: Optional[list[str]] = None  # or links Speechmatics fetches


class BatchSettings(BaseModel):
    model: str = "melia-1"
    language: str = "en"  # a code, a pack code, "multi" (Melia 1/Oak 1 detect) or "auto" (Enhanced/Standard)
    languageName: str = "English"
    domain: Optional[str] = None  # "bilingual-en" for the Spanish & English pack
    hints: list[str] = []
    speakers: bool = False
    formats: list[str] = list(FORMATS)
    renameFrom: str = ""
    renameTo: str = ""
    parallel: int = Field(default=4, ge=1, le=20)
    linkAuthHeader: Optional[str] = None  # "Name: value" for private links; kept in memory only
    features: dict[str, Any] = {}  # translation, summary, redaction, ...: the keys features.py documents


class BatchCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    groups: list[GroupSpec]
    settings: BatchSettings


class RetryRequest(BaseModel):
    fileIds: list[str]


def check_settings(s: BatchSettings) -> None:
    """The same rules the command line enforces, as readable errors."""
    if s.model not in MODELS:
        raise HTTPException(400, f"Unknown model {s.model!r}.")
    if feature_options.is_multilingual(s.model):
        if s.language == "auto":
            raise HTTPException(400, 'Melia 1 and Oak 1 detect the language with "multi", not "auto".')
        if "_" in s.language or s.domain:
            raise HTTPException(400, "Bilingual packs need the Enhanced or Standard model.")
    else:
        if s.language == "multi":
            raise HTTPException(400, 'Enhanced and Standard need a language code or "auto".')
        if s.hints:
            raise HTTPException(400, "Language hints only apply to Melia 1 and Oak 1.")
    problems = feature_options.check(s.model, s.language, s.features)
    if problems:
        raise HTTPException(400, " ".join(problems))
    if not s.formats or set(s.formats) - set(FORMATS):
        raise HTTPException(400, f"Outputs must be some of {', '.join(FORMATS)}.")
    if s.renameFrom and any(sep in s.renameFrom + s.renameTo for sep in "/\\"):
        raise HTTPException(400, "The naming rule takes parts of a file name, e.g. VO and AS.")


# --- Live progress --------------------------------------------------------------


class WebDisplay(engine.Display):
    """
    Receives the engine's progress events (the terminal Display draws bars from the same
    calls) and keeps what the page needs: bytes sent per upload, when each job started,
    and the log lines.
    """

    def __init__(self, batch: WebBatch, group: str, log_path: Path):
        super().__init__([], enabled=False, log_path=log_path)
        self.batch = batch
        self.group = group

    def log(self, line: str) -> None:
        if self.log_path:
            try:
                with self.log_path.open("a", encoding="utf-8") as log_file:
                    log_file.write(f"{datetime.now(timezone.utc):%Y-%m-%d %H:%M:%S} {line}\n")
            except OSError:
                pass
        if line.strip():
            self.batch.add_log(f"{self.group}: {line}")

    def upload_started(self, item: Item) -> Callable[[int], None]:
        started = time.monotonic()
        state = {"sent": 0, "size": item.size or 0, "speed": 0.0, "mark": (started, 0), "started": now_ms()}
        self.batch.uploads[(self.group, item.key)] = state

        def progress(position: int) -> None:
            state["sent"] = position
            mark_t, mark_bytes = state["mark"]
            t = time.monotonic()
            if t - mark_t >= 1.0:  # Smooth the speed over about a second, like the page's simulation
                instant = (position - mark_bytes) / 1_000_000 / (t - mark_t)
                state["speed"] = instant if not state["speed"] else state["speed"] * 0.6 + instant * 0.4
                state["mark"] = (t, position)

        return progress

    def upload_ended(self, item: Item) -> None:
        sharing = len(self.batch.uploads)  # Uploads in flight, this one included, sharing the connection
        state = self.batch.uploads.pop((self.group, item.key), None)
        if state and state["size"] and state["sent"] >= state["size"] * 0.99:
            seconds = max(1.0, (now_ms() - state["started"]) / 1000)
            # Connection speed: this upload's speed times the uploads it shared the line with
            self.batch.upload_speeds.append(state["size"] / 1_000_000 / seconds * max(1, sharing))

    def job_started(self, item: Item) -> None:
        self.batch.job_starts.setdefault((self.group, item.key), now_ms())

    def job_ended(self, item: Item) -> None:
        self.batch.job_starts.pop((self.group, item.key), None)


# --- Batches ----------------------------------------------------------------


class WebBatch:
    """One batch from the page: its folders (or links), settings and the task that runs it."""

    def __init__(self, spec: dict[str, Any]):
        self.spec = spec
        self.dir = DATA / spec["id"]
        self.task: Optional[asyncio.Task] = None
        self.run: Optional[Run] = None
        self.run_group: Optional[str] = None
        self.pause_requested = False
        self.uploads: dict[tuple[str, str], dict[str, Any]] = {}
        self.job_starts: dict[tuple[str, str], int] = {}
        self.upload_speeds: deque[float] = deque(maxlen=20)
        self.log: deque[dict[str, Any]] = deque(maxlen=LOG_LINES)
        self.link_auth_header: Optional[str] = None  # never persisted
        self.run_began = 0.0
        self._items: dict[str, list[Item]] = {}

    # -- persistence
    @property
    def id(self) -> str:
        return self.spec["id"]

    def save(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        temp = self.dir / "batch.json.tmp"
        temp.write_text(json.dumps(self.spec, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, self.dir / "batch.json")

    def add_log(self, text: str) -> None:
        self.log.append({"ts": now_ms(), "text": text})

    def set_status(self, status: str, note: Optional[str] = None) -> None:
        self.spec["status"] = status
        if status == "complete":
            self.spec["finishedAt"] = now_ms()
        if note:
            self.add_log(note)
        self.save()

    # -- the work
    def group_dir(self, group: str) -> Path:
        return self.dir / slug(group)

    def output_formats(self) -> list[str]:
        s = self.spec["settings"]
        return engine.output_formats(argparse.Namespace(formats=s["formats"], features=s.get("features") or {}))

    def rename(self) -> Optional[tuple[str, str]]:
        s = self.spec["settings"]
        return (s["renameFrom"], s["renameTo"]) if s.get("renameFrom") else None

    def items(self, group: dict[str, Any]) -> list[Item]:
        """The group's files (read once, then cached) or links."""
        name = group["name"]
        if name not in self._items:
            if group.get("urls"):
                items = url_items(group["urls"], self.rename())
            else:
                folder = Path(group["path"])
                items = discover_files(folder, self.rename()) if folder.is_dir() else []
                if group.get("include") is not None:
                    keep = set(group["include"])
                    items = [item for item in items if item.key in keep]
            self._items[name] = items
        return self._items[name]

    def args(self, group: dict[str, Any]) -> argparse.Namespace:
        """What the command line's parse_args() would produce for these settings."""
        s = self.spec["settings"]
        return argparse.Namespace(
            language=s["language"],
            model=s["model"],
            model_source="from the web page",
            language_hints=s["hints"] if feature_options.is_multilingual(s["model"]) else [],
            diarization=s["speakers"],
            domain=s.get("domain"),
            features=s.get("features") or {},
            link_auth_headers=[self.link_auth_header] if self.link_auth_header and group.get("urls") else None,
            output=str(self.group_dir(group["name"])),
            formats=s["formats"],
            rename_suffix=self.rename(),
            concurrency=s["parallel"],
            job_timeout=JOB_TIMEOUT_S,
            upload_timeout=UPLOAD_TIMEOUT_S,
            retry_failed=False,
            delete_after_download=False,
            no_progress=True,
            dry_run=False,
        )

    def manifest_jobs(self, group: dict[str, Any]) -> dict[str, dict[str, Any]]:
        """Live job states while the group runs, otherwise as saved on disk."""
        if self.run is not None and self.run_group == group["name"]:
            return self.run.manifest.jobs
        path = self.group_dir(group["name"]) / "manifest.json"
        return Manifest(path).jobs if path.exists() else {}

    def remaining(self) -> int:
        """Files not yet done (failed files count as finished: they need a retry from the page)."""
        left = 0
        for group in self.spec["groups"]:
            jobs = self.manifest_jobs(group)
            left += sum(
                jobs.get(item.key, {}).get("status", PENDING) not in (DONE, FAILED) for item in self.items(group)
            )
        return left

    def start(self, api_key: str) -> None:
        if self.task and not self.task.done():
            if self.pause_requested:
                raise HTTPException(
                    409, "Still pausing - files already sent are finishing. Resume once it shows Paused."
                )
            return
        self.pause_requested = False
        self.spec.setdefault("startedAt", now_ms())
        self.spec.pop("error", None)
        self.set_status("running")
        self.task = asyncio.create_task(self._run(api_key))

    def attach(self, run: Run) -> None:
        self.run = run
        if self.pause_requested:
            run.stopping = True

    async def _run(self, api_key: str) -> None:
        began = self.run_began = time.monotonic()
        try:
            connection = ConnectionConfig(operation_timeout=UPLOAD_TIMEOUT_S)
            async with AsyncClient(api_key=api_key, conn_config=connection) as client:
                for group in self.spec["groups"]:  # One folder at a time, each with its own manifest
                    if self.pause_requested:
                        break
                    items = self.items(group)
                    if not items:
                        self.add_log(f"{group['name']}: no audio files found - skipped")
                        continue
                    jobs = self.manifest_jobs(group)
                    if all(jobs.get(item.key, {}).get("status") in (DONE, FAILED) for item in items):
                        continue
                    self.run_group = group["name"]
                    out = self.group_dir(group["name"])
                    out.mkdir(parents=True, exist_ok=True)
                    display = WebDisplay(self, group["name"], out / "run.log")
                    await engine.run_batch(
                        client,
                        self.args(group),
                        items,
                        account=key_fingerprint(api_key),
                        display=display,
                        on_run=self.attach,
                    )
                    self.run, self.run_group = None, None
            # Finished is finished, even when Pause was pressed while the last files were still going
            if not self.remaining():
                self.set_status("complete", "batch complete")
            elif self.pause_requested:
                self.set_status("paused", "paused - files already sent finished; Resume continues with the rest")
            else:
                self.set_status(
                    "paused", "some files could not be confirmed or sent yet - Resume checks them before sending again"
                )
        except asyncio.CancelledError:
            self.set_status("stopped", "stopped - Resume checks any interrupted upload before sending it again")
        except AuthenticationError as error:
            self.spec["error"] = f"Speechmatics refused the API key ({error}). Check it in Settings."
            self.set_status("paused", self.spec["error"])
        except AccountMismatch as error:
            self.spec["error"] = str(error)
            self.set_status("paused", f"cannot resume: {error}")
        except Exception as error:  # Keep the server up; the manifest still holds every job
            self.spec["error"] = f"{type(error).__name__}: {error}"
            self.set_status("paused", f"error - {self.spec['error']}")
        finally:
            self.spec["elapsedMs"] = self.spec.get("elapsedMs", 0) + int((time.monotonic() - began) * 1000)
            self.run, self.run_group = None, None
            self.uploads.clear()
            self.job_starts.clear()
            self.save()

    def pause(self) -> None:
        if self.pause_requested:
            return  # Already pausing
        self.pause_requested = True
        if self.run:
            self.run.stopping = True  # No new submissions; jobs already sent are collected
        if self.task and not self.task.done():
            self.add_log("pausing - files already sent will finish")
        else:
            self.set_status("paused")

    def stop(self) -> None:
        if self.task and not self.task.done():
            self.task.cancel()
        else:
            self.set_status("stopped")

    def retry(self, file_ids: set[str]) -> int:
        """Set failed files back to pending so the next run sends them again."""
        if self.task and not self.task.done():
            raise HTTPException(409, "Pause the batch first; failed files are retried when it resumes.")
        count = 0
        for group in self.spec["groups"]:
            path = self.group_dir(group["name"]) / "manifest.json"
            if not path.exists():
                continue
            manifest = Manifest(path)
            for item in self.items(group):
                if file_id(group["name"], item) in file_ids and manifest.get(item.key)["status"] == FAILED:
                    manifest.update(item.key, status=PENDING, job_id=None, error=None)
                    count += 1
        if count:
            self.add_log(f"{count} failed file(s) queued for retry")
        return count

    # -- what the page shows
    def snapshot(self) -> dict[str, Any]:
        s = self.spec["settings"]
        files = []
        now = now_ms()
        for group in self.spec["groups"]:
            jobs = self.manifest_jobs(group)
            for item in self.items(group):
                files.append(self.file_view(group, item, jobs.get(item.key, {"status": PENDING}), now))
        running = bool(self.task and not self.task.done())
        status = self.spec.get("status", "paused")
        if status == "running" and not running:
            status = "paused"
        has_links = any(g.get("urls") for g in self.spec["groups"])
        has_folders = any(g.get("path") for g in self.spec["groups"])
        return {
            "id": self.id,
            "name": self.spec["name"],
            "mode": "real",
            "source": "Mixed" if has_links and has_folders else "Link" if has_links else "Upload",
            "groups": [g["name"] for g in self.spec["groups"]],
            "folders": {g["name"]: g.get("path") for g in self.spec["groups"] if g.get("path")},
            "files": files,
            "status": status,
            "pausing": running and self.pause_requested,
            "error": self.spec.get("error"),
            "startedAt": self.spec.get("startedAt"),
            "createdAt": self.spec.get("createdAt"),
            "finishedAt": self.spec.get("finishedAt") if status == "complete" else None,
            "elapsedMs": self.spec.get("elapsedMs", 0)
            + (int((time.monotonic() - self.run_began) * 1000) if running else 0),
            "parallel": s["parallel"],
            "model": s["model"],
            "cfg": {
                "language": s["language"],
                "languageName": s.get("languageName", s["language"]),
                "hints": s["hints"],
                "speakers": s["speakers"],
                "features": feature_options.active(s.get("features") or {}),
                "options": feature_options.describe(s.get("features") or {}),
            },
            "outputs": [f.upper() for f in self.output_formats()],
            "outputDir": str(self.dir),
            "log": list(self.log),
        }

    def file_view(self, group: dict[str, Any], item: Item, entry: dict[str, Any], now: int) -> dict[str, Any]:
        key = (group["name"], item.key)
        status = entry.get("status", PENDING)
        view: dict[str, Any] = {
            "id": file_id(group["name"], item),
            "name": item.path.name if item.path else Path(item.url or "").name or item.url,
            "outName": Path(item.name).name,
            "sizeMB": (item.size or 0) / 1_000_000,
            "durationMin": (entry.get("duration") or item.seconds or 0) / 60,
            "source": "link" if item.url else "upload",
            "group": group["name"],
            "url": item.url,
            "jobId": entry.get("job_id"),
            "status": "queued",
            "progress": 0,
            "speed": 0,
            "stageStart": 0,
        }
        submitted = iso_ms(entry.get("submit_started"))
        upload = self.uploads.get(key)
        running = bool(self.task and not self.task.done())
        if status == DONE:
            view.update(
                status="done", progress=1, doneAt=iso_ms(entry.get("finished")), outputs=entry.get("outputs", [])
            )
        elif status == FAILED:
            error = entry.get("error") or "Failed."
            view.update(status="attention", reason=error, rejected="rejected" in error, failedPct=0)
        elif status == RUNNING:
            started = self.job_starts.get(key) or submitted or now
            fetching = bool(item.url) and submitted and now - submitted < 60_000
            view.update(
                status="fetching" if fetching else "transcribing", progress=1, stageStart=started, submittedAt=submitted
            )
        elif status == SUBMITTING and upload:
            size = upload["size"] or 1
            view.update(
                status="uploading",
                progress=min(1.0, upload["sent"] / size),
                speed=upload["speed"],
                stageStart=upload["started"],
            )
        elif status == SUBMITTING and running:
            view.update(
                status="retrying", reason="Checking whether Speechmatics already has this job before sending it again."
            )
        elif status == SUBMITTING:
            view.update(
                status="attention",
                needsCheck=True,
                reason="Couldn't confirm whether this file was submitted. Resume checks the job list before sending it again.",
            )
        if status == PENDING and item.path and not item.supported:
            view.update(
                status="attention",
                reason=f"{item.path.suffix} is not an accepted upload format - extract the audio first.",
            )
        elif status == PENDING and item.size and item.size >= MAX_UPLOAD_BYTES:
            view.update(
                status="attention",
                reason="Over the 1 GB upload limit - convert it to FLAC or host it and add it as a link.",
            )
        return view


def file_id(group: str, item: Item) -> str:
    return hashlib.sha256(f"{group}\n{item.key}".encode("utf-8")).hexdigest()[:16]


BATCHES: dict[str, WebBatch] = {}


def load_batches() -> None:
    """Batches from earlier sessions. One that was running when the server stopped resumes on request."""
    if not DATA.is_dir():
        return
    for spec_path in sorted(DATA.glob("*/batch.json")):
        try:
            spec = json.loads(spec_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        batch = WebBatch(spec)
        if spec.get("status") == "running":
            spec["status"] = "paused"
            batch.add_log(
                "the server restarted - Resume continues; interrupted uploads are checked before sending again"
            )
        BATCHES[batch.id] = batch


def get_batch(batch_id: str) -> WebBatch:
    batch = BATCHES.get(batch_id)
    if not batch:
        raise HTTPException(404, "No batch with this id.")
    return batch


# --- HTTP API -----------------------------------------------------------------


@asynccontextmanager
async def lifespan(_: FastAPI):
    load_batches()
    yield


app = FastAPI(title="Bulk Batch Transcription", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.get("/api/config")
async def config() -> dict[str, Any]:
    return {"envKey": bool(os.getenv("SPEECHMATICS_API_KEY")), "outputRoot": str(DATA)}


@app.post("/api/key/test")
async def test_key(request: Request) -> dict[str, Any]:
    key = api_key_for(request)
    if not key:
        raise HTTPException(401, "Add your Speechmatics API key in Settings, or SPEECHMATICS_API_KEY to .env.")
    try:
        async with AsyncClient(api_key=key) as client:
            await client.list_jobs(limit=1)
    except AuthenticationError:
        raise HTTPException(401, "Speechmatics did not accept this API key. Check that it was copied completely.")
    except Exception as error:
        raise HTTPException(502, f"Could not reach Speechmatics ({type(error).__name__}).")
    return {"ok": True, "message": "Connected to Speechmatics."}


_picking = asyncio.Lock()
_last_pick: Optional[Path] = None


def ask_folder(initial: Optional[Path]) -> Optional[str]:
    """
    The system folder picker, shown by the server because a web page cannot learn a folder's
    real path. macOS uses osascript: Tk windows only open from the main thread there.
    """
    if platform.system() == "Darwin":
        script = 'POSIX path of (choose folder with prompt "Choose a folder of recordings")'
        if initial and initial.is_dir():
            location = str(initial).replace('"', '\\"')
            script = f'POSIX path of (choose folder with prompt "Choose a folder of recordings" default location POSIX file "{location}")'
        result = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
        chosen = result.stdout.strip()  # Empty when canceled (osascript exits with an error)
        return str(Path(chosen)) if chosen else None

    import tkinter
    from tkinter import filedialog

    root = tkinter.Tk()
    root.withdraw()
    root.attributes("-topmost", True)  # Open in front of the browser
    try:
        chosen = filedialog.askdirectory(
            parent=root,
            title="Choose a folder of recordings",
            mustexist=True,
            initialdir=str(initial) if initial else None,
        )
    finally:
        root.destroy()
    return str(Path(chosen)) if chosen else None


def has_audio(folder: Path, recursive: bool) -> bool:
    files = folder.rglob("*") if recursive else folder.iterdir()
    return any(
        p.is_file() and p.suffix.lower() in engine.SUPPORTED_EXTENSIONS | engine.OTHER_MEDIA_EXTENSIONS for p in files
    )


@app.post("/api/folders/pick")
async def pick_folder() -> dict[str, Any]:
    """
    Lets the user choose a folder. When it holds no recordings itself but its subfolders do
    (an archive split into Batch_1, Batch_2, ...), each subfolder becomes its own group.
    """
    global _last_pick
    if _picking.locked():
        raise HTTPException(409, "A folder picker is already open - check behind the browser window.")
    async with _picking:
        try:
            chosen = await asyncio.to_thread(ask_folder, _last_pick)
        except Exception as error:  # No display or no Tk on this machine
            raise HTTPException(
                501,
                f"This computer can't show a folder picker ({type(error).__name__}). Paste the folder path instead.",
            )
    if not chosen:
        return {"path": None, "folders": []}
    folder = Path(chosen)
    _last_pick = folder.parent
    if has_audio(folder, recursive=False):
        return {"path": chosen, "folders": [chosen]}
    subfolders = [str(sub) for sub in sorted(folder.iterdir()) if sub.is_dir() and has_audio(sub, recursive=True)]
    return {"path": chosen, "folders": subfolders or [chosen]}


def ask_files(initial: Optional[Path]) -> list[str]:
    """The system's file picker, several files at once (see ask_folder for why the server shows it)."""
    if platform.system() == "Darwin":
        script = (
            'set picked to choose file with prompt "Choose recordings" with multiple selections allowed\n'
            'set out to ""\n'
            "repeat with f in picked\n"
            "set out to out & POSIX path of f & linefeed\n"
            "end repeat\n"
            "return out"
        )
        result = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
        return [str(Path(line)) for line in result.stdout.splitlines() if line.strip()]

    import tkinter
    from tkinter import filedialog

    root = tkinter.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    patterns = " ".join(f"*{ext}" for ext in sorted(engine.SUPPORTED_EXTENSIONS))
    try:
        chosen = filedialog.askopenfilenames(
            parent=root,
            title="Choose recordings",
            initialdir=str(initial) if initial else None,
            filetypes=[("Audio and video", patterns), ("All files", "*.*")],
        )
    finally:
        root.destroy()
    return [str(Path(path)) for path in chosen]


@app.post("/api/files/pick")
async def pick_files() -> dict[str, Any]:
    """Lets the user choose files. They are grouped by the folder they are in: one batch group per folder."""
    global _last_pick
    if _picking.locked():
        raise HTTPException(409, "A file picker is already open - check behind the browser window.")
    async with _picking:
        try:
            chosen = await asyncio.to_thread(ask_files, _last_pick)
        except Exception as error:
            raise HTTPException(
                501, f"This computer can't show a file picker ({type(error).__name__}). Paste a folder path instead."
            )
    groups: dict[str, list[str]] = {}
    for path in map(Path, chosen):
        groups.setdefault(str(path.parent), []).append(path.name)
    if chosen:
        _last_pick = Path(chosen[0]).parent
    return {"groups": [{"path": folder, "keys": names} for folder, names in groups.items()]}


@app.post("/api/folders/scan")
async def scan_folder(body: ScanRequest) -> dict[str, Any]:
    folder = Path(body.path.strip().strip('"'))
    if not folder.is_absolute():
        raise HTTPException(400, "Enter a full folder path, for example D:\\Archive\\Batch_1")
    if not folder.is_dir():
        raise HTTPException(404, f"Folder not found: {folder}")
    rename = (body.renameFrom, body.renameTo) if body.renameFrom else None
    items = await asyncio.to_thread(discover_files, folder, rename)  # Reads each file's header for its length
    clashes = {item.key for group in name_clashes(items).values() for item in group}
    return {
        "group": folder.name or str(folder),
        "path": str(folder),
        "files": [
            {
                "key": item.key,
                "name": item.key,
                "outName": Path(item.name).name,
                "sizeMB": (item.size or 0) / 1_000_000,
                "sizeBytes": item.size,
                "durationMin": item.seconds / 60 if item.seconds else None,
                "format": (item.path.suffix.lstrip(".") if item.path else "").upper(),
                "supported": item.supported,
                "overLimit": bool(item.size and item.size >= MAX_UPLOAD_BYTES),
                "renameMatched": item.rename_matched,
                "nameClash": item.key in clashes,
            }
            for item in items
        ],
    }


@app.post("/api/links/check")
async def check_link(body: LinkCheck) -> dict[str, Any]:
    """Checks that a link answers, and reads its size, before Speechmatics is asked to fetch it."""
    url = body.url.strip()
    if not url.lower().startswith("https://"):
        return {"reachable": False, "reason": "Only https links can be fetched by Speechmatics."}
    headers = {"Range": "bytes=0-0"}
    if body.header and ":" in body.header:
        name, value = body.header.split(":", 1)
        headers[name.strip()] = value.strip()
    try:
        timeout = aiohttp.ClientTimeout(total=10)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(url, headers=headers, allow_redirects=True) as response:
                total = response.headers.get("Content-Range", "").rpartition("/")[2]
                size = int(total) if total.isdigit() else int(response.headers.get("Content-Length") or 0)
                return {"reachable": response.status < 400, "status": response.status, "sizeBytes": size}
    except Exception:
        return {"reachable": False, "reason": "The link did not answer."}


@app.get("/api/speed")
async def last_speed() -> dict[str, Any]:
    """Median connection speed to Speechmatics over recent uploads, the best guess for the next batch."""
    speeds = [speed for batch in BATCHES.values() for speed in batch.upload_speeds]
    return {"mbps": statistics.median(speeds) if speeds else None, "samples": len(speeds)}


@app.get("/api/batches")
async def list_batches() -> list[dict[str, Any]]:
    return [batch.snapshot() for batch in BATCHES.values()]


@app.post("/api/batches")
async def create_batch(body: BatchCreate, request: Request) -> dict[str, Any]:
    check_settings(body.settings)
    key = api_key_for(request)
    if not key:
        raise HTTPException(401, "Add your Speechmatics API key in Settings, or SPEECHMATICS_API_KEY to .env.")
    groups = []
    for group in body.groups:
        if group.urls:
            groups.append({"name": group.name, "urls": group.urls})
        elif group.path and Path(group.path).is_dir():
            groups.append({"name": group.name, "path": group.path, "include": group.include})
        else:
            raise HTTPException(400, f"Folder not found for {group.name}: {group.path}")
    if len({slug(g["name"]).lower() for g in groups}) < len(groups):
        raise HTTPException(400, "Two folders have the same name; rename one so their outputs stay apart.")
    settings = body.settings.model_dump()
    link_header = settings.pop("linkAuthHeader", None)
    batch_id = f"{datetime.now():%Y%m%d-%H%M%S}-{slug(body.name)}"
    batch = WebBatch(
        {
            "id": batch_id,
            "name": body.name,
            "createdAt": now_ms(),
            "groups": groups,
            "settings": settings,
            "status": "running",
        }
    )
    batch.link_auth_header = link_header
    for group in groups:  # Two files that would write the same transcript: refuse before anything is billed
        clashes = name_clashes(batch.items(group))
        if clashes:
            names = ", ".join(item.key for item in next(iter(clashes.values())))
            raise HTTPException(
                400,
                f"{group['name']}: these files would write the same transcript: {names}. Change the naming rule or remove one.",
            )
    BATCHES[batch_id] = batch
    batch.add_log(
        f"batch created - {sum(len(batch.items(g)) for g in groups)} files in {len(groups)} folder(s), model {settings['model']}, language {settings['language']}"
    )
    batch.start(key)
    return batch.snapshot()


@app.get("/api/batches/{batch_id}")
async def batch_detail(batch_id: str) -> dict[str, Any]:
    return get_batch(batch_id).snapshot()


@app.post("/api/batches/{batch_id}/pause")
async def pause_batch(batch_id: str) -> dict[str, Any]:
    batch = get_batch(batch_id)
    batch.pause()
    return batch.snapshot()


@app.post("/api/batches/{batch_id}/stop")
async def stop_batch(batch_id: str) -> dict[str, Any]:
    batch = get_batch(batch_id)
    batch.stop()
    await asyncio.sleep(0.2)  # Let the cancellation settle so the page sees the new state
    return batch.snapshot()


@app.post("/api/batches/{batch_id}/resume")
async def resume_batch(batch_id: str, request: Request) -> dict[str, Any]:
    batch = get_batch(batch_id)
    key = api_key_for(request)
    if not key:
        raise HTTPException(401, "Add your Speechmatics API key in Settings, or SPEECHMATICS_API_KEY to .env.")
    batch.add_log("resumed - finished files are skipped")
    batch.start(key)
    return batch.snapshot()


@app.post("/api/batches/{batch_id}/retry")
async def retry_files(batch_id: str, body: RetryRequest, request: Request) -> dict[str, Any]:
    batch = get_batch(batch_id)
    batch.retry(set(body.fileIds))
    key = api_key_for(request)
    if key:
        batch.start(key)
    return batch.snapshot()


@app.post("/api/batches/{batch_id}/open-folder")
async def open_folder(batch_id: str) -> dict[str, Any]:
    """Shows the batch's transcripts folder in Explorer (Windows) or Finder (macOS)."""
    folder = get_batch(batch_id).dir
    if not folder.is_dir():
        raise HTTPException(404, "The transcripts folder is not there any more.")
    system = platform.system()
    if system == "Windows":
        os.startfile(folder)  # type: ignore[attr-defined]  # Windows only
    else:
        subprocess.Popen(["open" if system == "Darwin" else "xdg-open", str(folder)])
    return {"ok": True}


def output_path(batch: WebBatch, file_id_: str, fmt: str) -> Path:
    for group in batch.spec["groups"]:
        jobs = batch.manifest_jobs(group)
        for item in batch.items(group):
            if file_id(group["name"], item) == file_id_:
                for rel in jobs.get(item.key, {}).get("outputs", []):
                    if rel.startswith(f"{fmt}/"):
                        path = (batch.group_dir(group["name"]) / rel).resolve()
                        if batch.dir.resolve() in path.parents and path.is_file():
                            return path
    raise HTTPException(404, "That transcript is not ready.")


@app.get("/api/batches/{batch_id}/files/{file}/{fmt}")
async def download(batch_id: str, file: str, fmt: str) -> FileResponse:
    if fmt not in FORMATS:
        raise HTTPException(400, "Unknown format.")
    path = output_path(get_batch(batch_id), file, fmt)
    return FileResponse(
        path, filename=path.name, media_type="application/json" if fmt == "json" else "text/plain; charset=utf-8"
    )


@app.get("/api/batches/{batch_id}/zip")
async def download_zip(batch_id: str) -> Response:
    """Every finished transcript, one folder per batch folder: Batch_1/srt/..., Batch_1/translations/es/..."""
    batch = get_batch(batch_id)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for group in batch.spec["groups"]:
            folder = batch.group_dir(group["name"])
            for kind in (*FORMATS, *EXTRA_FOLDERS):
                for path in sorted((folder / kind).rglob("*")) if (folder / kind).is_dir() else []:
                    if path.is_file():
                        archive.write(path, f"{slug(group['name'])}/{path.relative_to(folder).as_posix()}")
    filename = f"{slug(batch.spec['name'])}-transcripts.zip"
    return Response(
        buffer.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.middleware("http")
async def revalidate_page_files(request: Request, call_next: Any) -> Response:
    """Browsers re-check the page's files on every load, so an updated app is never mixed with cached old code."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


# The page itself; registered last so the API routes above take precedence
app.mount("/", StaticFiles(directory=PUBLIC, html=True), name="page")


def already_running(port: int) -> bool:
    """True when this app is already serving on the port (so a second start just opens the page)."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/config", timeout=1) as response:
            return "outputRoot" in json.loads(response.read())
    except Exception:
        return False


def port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        return probe.connect_ex(("127.0.0.1", port)) != 0


def main() -> None:
    first = int(os.getenv("PORT", "8000"))
    for port in range(first, first + 20):
        if already_running(port):
            print(f"Already running - opening http://localhost:{port}")
            webbrowser.open(f"http://localhost:{port}")
            return
        if port_free(port):
            break
    else:
        sys.exit(f"Ports {first}-{first + 19} are all in use. Set PORT to a free port and start again.")

    url = f"http://localhost:{port}"
    print()
    print("  Speechmatics Bulk Transcribe is running")
    print(f"  Open {url} if your browser did not open by itself.")
    print(f"  Transcripts are saved in {DATA}")
    print("  Keep this window open while batches run; close it to stop.")
    print()
    if not os.getenv("BULK_NO_BROWSER"):
        threading.Timer(1.5, webbrowser.open, [url]).start()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
