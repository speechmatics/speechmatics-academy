"""Offline tests for the bulk runner: a fake client stands in for the Batch API, so nothing is billed."""

import asyncio
import io
import json
import os
import re
import sys
import tempfile
import unittest
import wave
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import main  # noqa: E402

from speechmatics.batch import (  # noqa: E402
    AuthenticationError,
    BatchError,
    JobError,
    JobStatus,
    Transcript,
    TransportError,
)
from speechmatics.batch import TimeoutError as JobWaitTimeout  # noqa: E402
from speechmatics.batch._models import TrackingConfig  # noqa: E402


def transcript_for(job_id, name, duration=3600.0):
    return Transcript.from_dict(
        {
            "format": "2.9",
            "job": {"id": job_id, "created_at": "2026-11-26T10:00:00.000Z", "data_name": name, "duration": duration},
            "metadata": {"created_at": "2026-11-26T10:05:00.000Z", "type": "transcription"},
            "results": [
                {
                    "type": "word",
                    "start_time": 0.1,
                    "end_time": 0.5,
                    "alternatives": [{"content": "Hello", "confidence": 0.98, "language": "en", "speaker": "S1"}],
                }
            ],
        }
    )


def lost_response(status_code=None):
    """A BatchError like the SDK raises when a request times out (no status) or the server errors."""
    error = BatchError("Job submission failed")
    error.__cause__ = TransportError("Request timeout" if status_code is None else "error", status_code=status_code)
    return error


class FakeClient:
    """Mimics the parts of AsyncClient the runner uses, keeping server-side jobs in memory."""

    def __init__(self):
        self.jobs = {}  # job_id -> SimpleNamespace(details), newest last
        self.submit_calls = []
        self.uploaded = {}  # filename -> bytes the upload read
        self.upload_files = []  # the open files handed to submit_job
        self.submit_errors = []  # Popped per call: ("accepted" | "refused", error)
        self.wait_errors = {}  # data_name -> exception raised by wait_for_completion
        self.deleted = []

    def _create(self, name, config):
        job_id = f"job{len(self.jobs) + 1}"
        created = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        self.jobs[job_id] = SimpleNamespace(
            id=job_id, data_name=name, created_at=created, status=JobStatus.RUNNING, config=config, errors=None
        )
        return job_id

    async def submit_job(self, audio_file, *, config):
        await asyncio.sleep(0)  # A real request yields to other tasks, so a stopped batch can cancel them here
        if audio_file is None:
            name = Path(config.fetch_data.url).name
        else:
            name = Path(audio_file.name).name  # The SDK takes the upload's filename from the open file
            self.uploaded[name] = b"".join(iter(lambda: audio_file.read(4), b""))  # Read in chunks, like aiohttp
            self.upload_files.append(audio_file)
        self.submit_calls.append(name)
        if self.submit_errors:
            outcome, error = self.submit_errors.pop(0)
            if outcome == "accepted":
                self._create(name, config)  # The server kept the job but the response was lost
            raise error
        return SimpleNamespace(id=self._create(name, config), status=JobStatus.RUNNING)

    async def list_jobs(self, *, limit=None, created_before=None, created_after=None):
        # Like the live API: newest first, tracking omitted, created_after ignored
        jobs = sorted(self.jobs.values(), key=lambda job: job.created_at, reverse=True)
        if created_before:
            jobs = [job for job in jobs if job.created_at < created_before]
        return [SimpleNamespace(**{**vars(job), "config": None}) for job in jobs[:limit]]

    async def get_job_info(self, job_id, *, wait=None):
        return self.jobs[job_id]

    async def wait_for_completion(self, job_id, **kwargs):
        job = self.jobs[job_id]
        if job.data_name in self.wait_errors:
            raise self.wait_errors[job.data_name]
        job.status = JobStatus.DONE
        return transcript_for(job_id, job.data_name)

    async def get_transcript(self, job_id, *, format_type):
        return f"{format_type.value} transcript of {self.jobs[job_id].data_name}"

    async def delete_job(self, job_id, *, force=False):
        self.deleted.append(job_id)


class BulkRunnerCase(unittest.IsolatedAsyncioTestCase):
    """Shared fixtures: a folder of fake recordings and a fake client."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.audio = root / "audio"
        (self.audio / "day2").mkdir(parents=True)
        for name in ("a.mp3", "b.wav", "day2/c.m4a"):
            (self.audio / name).write_bytes(b"fake audio")
        (self.audio / "notes.txt").write_text("not audio")
        self.output = root / "out"
        self.client = FakeClient()
        # No waiting in tests: no settle delay before lookups, no back-off, no rate spacing
        no_waiting = (
            ("LOOKUP_DELAY_S", 0),
            ("RETRY_DELAY_S", 0),
            ("RATE_LIMIT_DELAY_S", 0),
            ("SUBMITS_PER_SECOND", 1000),
        )
        for name, value in no_waiting:
            patch = mock.patch.object(main, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        self.temp.cleanup()

    def args(self, *extra):
        return main.parse_args([str(self.audio), "--language", "en", "--output", str(self.output), *extra])

    async def run_batch(self, *extra, items=None, account=None):
        args = self.args(*extra)
        items = items if items is not None else main.discover_files(self.audio)
        with redirect_stdout(io.StringIO()) as printed:
            code = await main.run_batch(self.client, args, items, account=account)
        return code, printed.getvalue()

    def manifest(self):
        return json.loads((self.output / "manifest.json").read_text(encoding="utf-8"))["jobs"]


class BulkRunnerTests(BulkRunnerCase):
    async def test_transcribes_every_audio_file_and_writes_outputs(self):
        code, printed = await self.run_batch("--formats", "json,txt,srt", "--delete-after-download")

        self.assertEqual(code, 0)
        self.assertEqual(sorted(self.client.submit_calls), ["a.mp3", "b.wav", "c.m4a"])
        self.assertEqual({entry["status"] for entry in self.manifest().values()}, {"done"})
        saved = json.loads((self.output / "json/day2/c.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["results"][0]["alternatives"][0]["content"], "Hello")
        self.assertNotIn("speakers", saved)  # Fields the API did not send are left out
        # Subtitles are named after the recording, in a folder of their own: a.mp3 -> srt/a.srt
        self.assertEqual((self.output / "srt/a.srt").read_text(encoding="utf-8"), "srt transcript of a.mp3")
        self.assertEqual(
            sorted(path.name for path in (self.output / "srt").rglob("*")), ["a.srt", "b.srt", "c.srt", "day2"]
        )
        self.assertEqual(len(self.client.deleted), 3)
        self.assertEqual(self.manifest()["a.mp3"]["model"], "melia-1")
        self.assertIn("3.0 hours", printed)

    async def test_two_files_with_the_same_output_name_stop_the_batch_before_submitting(self):
        (self.audio / "A.wav").write_bytes(b"fake audio")  # Same name as a.mp3 once the extension goes

        code, printed = await self.run_batch()

        self.assertEqual(code, 1)
        self.assertEqual(self.client.submit_calls, [])
        clash = next(line for line in printed.splitlines() if line.casefold().startswith("  a: "))
        self.assertEqual(sorted(clash[5:].split(", ")), ["A.wav", "a.mp3"])
        self.assertFalse((self.output / "manifest.json").exists())

    async def test_sends_language_model_and_tracking_reference(self):
        await self.run_batch("--diarization", "--model", "standard")

        config = self.client.jobs["job1"].config.to_dict()
        self.assertEqual(config["transcription_config"]["language"], "en")
        self.assertEqual(config["transcription_config"]["diarization"], "speaker")
        self.assertEqual(config["tracking"]["tags"], [main.JOB_TAG])
        self.assertEqual(len(config["tracking"]["reference"]), 32)

    async def test_features_file_sends_its_options_and_saves_every_extra_output(self):
        options = {"entities": True, "translation": ["es"], "summary": {}, "chapters": True}
        (self.output.parent / "features.json").write_text(json.dumps(options), encoding="utf-8")
        raw = {
            "results": [
                {
                    "type": "entity",
                    "entity_class": "date",
                    "start_time": 0.1,
                    "end_time": 0.5,
                    "alternatives": [{"content": "today"}],
                }
            ],
            "translations": {"es": [{"start_time": 0.1, "end_time": 0.5, "content": "Hola."}]},
            "summary": {"content": "A greeting."},
            "chapters": [{"title": "Hello", "summary": "A greeting.", "start_time": 0, "end_time": 0.5}],
            "metadata": {"translation_errors": [{"type": "x", "message": "one language skipped"}]},
        }

        async def raw_transcript(path, params=None):
            self.assertEqual(params, {"format": "json-v2"})
            return raw

        self.client._transport = SimpleNamespace(get=raw_transcript)
        code, printed = await self.run_batch(
            "--model", "enhanced", "--formats", "srt", "--features", str(self.output.parent / "features.json")
        )

        self.assertEqual(code, 0)
        config = self.client.jobs["job1"].config.to_dict()
        self.assertTrue(config["transcription_config"]["enable_entities"])
        self.assertEqual(config["translation_config"], {"target_languages": ["es"]})
        self.assertEqual(config["summarization_config"], {})
        # JSON is added for the entities, and keeps entity_class (the SDK's Transcript model drops it)
        saved = json.loads((self.output / "json/a.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["results"][0]["entity_class"], "date")
        self.assertEqual((self.output / "translations/es/a.txt").read_text(encoding="utf-8"), "Hola.\n")
        self.assertTrue((self.output / "translations/es/a.srt").is_file())
        self.assertEqual((self.output / "summary/a.txt").read_text(encoding="utf-8"), "A greeting.\n")
        self.assertTrue((self.output / "chapters/a.txt").is_file())
        self.assertIn("summary/a.txt", self.manifest()["a.mp3"]["outputs"])
        self.assertIn("warning: translation: one language skipped", printed)
        self.assertIn("Options: Entity Detection, translation (es), summary, chapters", printed)

    async def test_rerun_after_completion_submits_nothing(self):
        await self.run_batch()
        self.client.submit_calls.clear()

        code, _ = await self.run_batch()

        self.assertEqual(code, 0)
        self.assertEqual(self.client.submit_calls, [])

    async def test_lost_response_for_an_accepted_job_is_not_resubmitted(self):
        self.client.submit_errors = [("accepted", lost_response())]

        code, printed = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 0)
        self.assertEqual(len(self.client.submit_calls), 3)  # One per file: the lost one was found, not resent
        self.assertEqual(len(self.client.jobs), 3)
        self.assertIn("not resubmitting", printed)

    async def test_lost_response_for_a_job_that_never_arrived_is_resent(self):
        self.client.submit_errors = [("refused", lost_response(503))]

        code, _ = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 0)
        self.assertEqual(len(self.client.submit_calls), 4)
        self.assertEqual(len(self.client.jobs), 3)

    async def test_rate_limited_submission_is_retried_without_lookup(self):
        self.client.submit_errors = [("refused", lost_response(429))]
        with mock.patch.object(main, "find_submitted_job", wraps=main.find_submitted_job) as lookup:
            code, _ = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 0)
        lookup.assert_not_called()
        self.assertEqual(len(self.client.jobs), 3)

    async def test_persistent_rate_limiting_leaves_the_file_for_the_next_run(self):
        self.client.submit_errors = [("refused", lost_response(429))] * 3
        with mock.patch.object(main, "MAX_RATE_LIMITED", 2):
            code, printed = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 1)
        self.assertEqual(self.manifest()["a.mp3"]["status"], "pending")  # Not failed: no --retry-failed needed
        self.assertIn("left unsubmitted", printed)

        code, _ = await self.run_batch()

        self.assertEqual(code, 0)
        self.assertEqual(len(self.client.jobs), 3)

    async def test_account_refusing_jobs_stops_the_batch_and_a_rerun_continues(self):
        # Stands in for running out of credit mid-batch (the exact status code is not documented)
        self.client.submit_errors = [("refused", lost_response(402))]

        code, printed = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 1)
        self.assertIn("Stopped early", printed)
        self.assertEqual({entry["status"] for entry in self.manifest().values()}, {"pending"})
        self.assertEqual(len(self.client.jobs), 0)

        code, _ = await self.run_batch()

        self.assertEqual(code, 0)
        self.assertEqual(len(self.client.jobs), 3)

    async def test_repeated_rejections_stop_the_batch(self):
        self.client.submit_errors = [("refused", lost_response(400))] * 2
        with mock.patch.object(main, "MAX_REJECTED_IN_A_ROW", 2):
            code, printed = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 1)
        self.assertIn("2 submissions in a row were rejected", printed)
        self.assertEqual(len(self.client.submit_calls), 2)  # The third file was never sent
        self.assertEqual(self.manifest()["day2/c.m4a"]["status"], "pending")

    async def test_recovery_ignores_a_newer_batch_with_the_same_relative_path(self):
        item = main.discover_files(self.audio)[0]
        self.client.submit_errors = [("accepted", lost_response())]
        with mock.patch.object(self.client, "list_jobs", side_effect=BatchError("offline")):
            code, _ = await self.run_batch(items=[item])
        self.assertEqual(code, 1)
        self.assertEqual(self.manifest()[item.key]["status"], main.SUBMITTING)

        # A second batch on this account finishes before the first one resumes.
        with mock.patch.object(self, "output", self.output.parent / "other"):
            code, _ = await self.run_batch("--model", "standard", items=[item])
            self.assertEqual(code, 0)
            self.assertEqual(self.manifest()[item.key]["job_id"], "job2")

        code, _ = await self.run_batch(items=[item])

        self.assertEqual(code, 0)
        self.assertEqual(self.manifest()[item.key]["job_id"], "job1")
        self.assertEqual(self.client.submit_calls, [item.path.name, item.path.name])

    async def test_crash_mid_submission_with_a_legacy_manifest_is_recovered_on_the_next_run(self):
        items = main.discover_files(self.audio)
        item = items[0]
        # Simulate a run that died after the server accepted the upload but before the job ID was saved
        self.client._create(item.path.name, main.job_config(self.args(), item, item.legacy_reference))
        manifest = main.Manifest(self.output / "manifest.json")
        started = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        manifest.update(item.key, status=main.SUBMITTING, submit_started=started)

        code, printed = await self.run_batch()

        self.assertEqual(code, 0)
        banner = printed.split("not yet submitted")[0].splitlines()[-1]
        self.assertTrue(banner.startswith("3 files,"), banner)  # the interrupted submission still counts as to-do
        self.assertEqual(sorted(self.client.submit_calls), ["b.wav", "c.m4a"])
        self.assertEqual(self.manifest()[item.key]["job_id"], "job1")

    async def test_another_file_with_the_same_name_is_not_mistaken_for_ours(self):
        items = main.discover_files(self.audio)
        item = items[0]
        other = SimpleNamespace(config=None)
        other.config = main.JobConfig(
            type=main.JobType.TRANSCRIPTION, tracking=TrackingConfig(reference="someone-else")
        )
        self.client._create(item.path.name, other.config)
        manifest = main.Manifest(self.output / "manifest.json")
        manifest.update(item.key, status=main.SUBMITTING, submit_started=datetime.now(timezone.utc).isoformat())

        await self.run_batch()

        self.assertIn("a.mp3", self.client.submit_calls)  # Not found, so it was submitted fresh
        self.assertNotEqual(self.manifest()[item.key]["job_id"], "job1")

    async def test_unavailable_lookup_never_resubmits(self):
        self.client.submit_errors = [("accepted", lost_response())]
        failing = mock.AsyncMock(side_effect=BatchError("Failed to list jobs"))
        with mock.patch.object(self.client, "list_jobs", failing):
            code, printed = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 1)
        self.assertEqual(len(self.client.submit_calls), 3)
        self.assertIn("not resubmitting", printed)
        self.assertEqual(sum(entry["status"] == "submitting" for entry in self.manifest().values()), 1)

    async def test_bad_request_fails_without_retrying(self):
        self.client.submit_errors = [("refused", lost_response(400))]

        code, _ = await self.run_batch("--concurrency", "1")

        self.assertEqual(code, 1)
        self.assertEqual(len(self.client.submit_calls), 3)
        self.assertEqual(sum(entry["status"] == "failed" for entry in self.manifest().values()), 1)

    async def test_wait_timeout_keeps_the_job_and_rerun_only_waits(self):
        self.client.wait_errors["b.wav"] = JobWaitTimeout("still running")
        code, _ = await self.run_batch()
        self.assertEqual(code, 1)
        self.assertEqual(self.manifest()["b.wav"]["status"], "running")

        del self.client.wait_errors["b.wav"]
        self.client.submit_calls.clear()
        code, _ = await self.run_batch()

        self.assertEqual(code, 0)
        self.assertEqual(self.client.submit_calls, [])

    async def test_rejected_job_fails_and_can_be_retried(self):
        self.client.wait_errors["a.mp3"] = JobError("Job job1 was rejected")
        await self.run_batch("--concurrency", "1")
        self.assertEqual(self.manifest()["a.mp3"]["status"], "running")  # Status unknown, so not failed yet

        self.client.jobs["job1"].status = JobStatus.REJECTED
        await self.run_batch()
        self.assertEqual(self.manifest()["a.mp3"]["status"], "failed")
        self.assertIn("rejected", self.manifest()["a.mp3"]["error"])

        del self.client.wait_errors["a.mp3"]
        code, _ = await self.run_batch("--retry-failed")

        self.assertEqual(code, 0)
        self.assertEqual(self.client.submit_calls.count("a.mp3"), 2)

    async def test_files_over_the_upload_limit_are_not_submitted(self):
        with mock.patch.object(main, "MAX_UPLOAD_BYTES", 5):
            code, printed = await self.run_batch()

        self.assertEqual(code, 1)
        self.assertEqual(self.client.submit_calls, [])
        self.assertIn("use --urls", printed)
        self.assertIn('ffmpeg -i "b.wav" "b.flac"', self.manifest()["b.wav"]["error"])

    async def test_authentication_error_stops_the_batch(self):
        self.client.submit_job = mock.AsyncMock(side_effect=AuthenticationError("Access forbidden"))

        with self.assertRaises(AuthenticationError):
            await self.run_batch("--concurrency", "1")
        self.assertEqual(self.manifest()["a.mp3"]["status"], "pending")  # Refused, so a rerun simply sends it

    async def test_url_list_submits_fetch_jobs(self):
        urls = Path(self.temp.name) / "urls.txt"
        urls.write_text("# recordings\nhttps://example.com/a/recording.mp3\n\nhttps://example.com/b/recording.mp3\n")
        items = main.discover_urls(urls)

        code, _ = await self.run_batch(items=items)

        self.assertEqual(code, 0)
        self.assertEqual(len({item.name for item in items}), 2)  # Same filename, separate outputs
        self.assertEqual(self.client.jobs["job1"].config.fetch_data.url, "https://example.com/a/recording.mp3")


class SafetyTests(BulkRunnerCase):
    async def test_other_video_formats_get_an_extraction_hint_instead_of_an_upload(self):
        (self.audio / "title.mkv").write_bytes(b"fake video")

        code, printed = await self.run_batch()

        self.assertEqual(code, 1)
        self.assertNotIn("title.mkv", self.client.submit_calls)
        self.assertIn('ffmpeg -i "title.mkv" -vn -c:a aac "title.m4a"', self.manifest()["title.mkv"]["error"])

    async def test_resuming_in_flight_jobs_with_a_different_key_is_refused(self):
        self.client.wait_errors["b.wav"] = JobWaitTimeout("still running")
        await self.run_batch(account=main.key_fingerprint("key-one"))
        self.client.submit_calls.clear()

        with self.assertRaises(main.AccountMismatch):
            await self.run_batch(account=main.key_fingerprint("key-two"))
        self.assertEqual(self.client.submit_calls, [])

    async def test_a_finished_manifest_can_be_reused_with_another_key(self):
        await self.run_batch(account=main.key_fingerprint("key-one"))

        code, _ = await self.run_batch(account=main.key_fingerprint("key-two"))

        self.assertEqual(code, 0)

    async def test_manifest_never_contains_the_api_key(self):
        await self.run_batch(account=main.key_fingerprint("sk-secret-value"))

        text = (self.output / "manifest.json").read_text(encoding="utf-8")
        self.assertNotIn("sk-secret-value", text)
        self.assertIn(main.key_fingerprint("sk-secret-value"), text)

    def test_dry_run_shows_model_source_and_audio_duration_without_submitting(self):
        with wave.open(str(self.audio / "real.wav"), "wb") as recording:
            recording.setnchannels(1)
            recording.setsampwidth(2)
            recording.setframerate(16000)
            recording.writeframes(b"\0" * 2 * 16000 * 90)  # 90 seconds of silence

        with redirect_stdout(io.StringIO()) as printed:
            main.dry_run(self.args(), main.discover_files(self.audio))

        self.assertIn("Model melia-1 (default)", printed.getvalue())
        self.assertIn("4 files, 1.5 minutes of audio (3 of unknown length not included)", printed.getvalue())
        self.assertEqual(self.client.submit_calls, [])
        self.assertFalse((self.output / "manifest.json").exists())


class RenameTests(BulkRunnerCase):
    """--rename-suffix: EP000101-EN-VO.wav -> EP000101-EN-AS.srt, keyed in the manifest by the source file."""

    def make_folder(self, *names):
        folder = Path(self.temp.name) / "delivery"
        for name in names:
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(b"fake audio")
        return folder

    async def run_renamed(self, folder, *extra):
        args = main.parse_args([str(folder), "--output", str(self.output), "--rename-suffix", "VO", "AS", *extra])
        items = main.discover_files(folder, args.rename_suffix)
        with redirect_stdout(io.StringIO()) as printed:
            code = await main.run_batch(self.client, args, items)
        return code, printed.getvalue()

    def test_output_stem_replaces_only_a_whole_last_part(self):
        rename = ("VO", "AS")
        self.assertEqual(main.output_stem("EP000101-EN-VO", rename), ("EP000101-EN-AS", True))
        self.assertEqual(main.output_stem("EP000101_EN_VO", rename), ("EP000101_EN_AS", True))
        self.assertEqual(main.output_stem("BRAVO", rename), ("BRAVO", False))  # VO is not a part of its own here
        self.assertEqual(main.output_stem("EP1-EN-vo", rename), ("EP1-EN-vo", False))  # Case must match
        self.assertEqual(main.output_stem("VO-EP1", rename), ("VO-EP1", False))  # Only the end is touched
        self.assertEqual(main.output_stem("EP1-VO", ("-VO", "-AS")), ("EP1-AS", True))
        self.assertEqual(main.output_stem("EP1-VO", None), ("EP1-VO", True))

    async def test_renamed_outputs_for_every_format_and_manifest_keys_on_the_source(self):
        folder = self.make_folder("EP000101-EN-VO.wav", "season2/EP000102-EN-VO.wav")

        code, printed = await self.run_renamed(folder)

        self.assertEqual(code, 0)
        for output in ("srt/EP000101-EN-AS.srt", "txt/EP000101-EN-AS.txt", "json/EP000101-EN-AS.json"):
            self.assertTrue((self.output / output).exists(), output)
        self.assertTrue((self.output / "srt/season2/EP000102-EN-AS.srt").exists())
        self.assertEqual(sorted(self.manifest()), ["EP000101-EN-VO.wav", "season2/EP000102-EN-VO.wav"])
        self.assertIn("names ending VO -> AS", printed)
        self.assertNotIn("Warning", printed)

    async def test_a_name_without_the_suffix_keeps_its_name_with_a_warning(self):
        folder = self.make_folder("EP000101-EN-VO.wav", "EP000103-EN.wav")

        code, printed = await self.run_renamed(folder)

        self.assertEqual(code, 0)  # Still transcribed, not skipped
        self.assertIn("Warning: 1 files do not end in 'VO'", printed)
        self.assertIn("EP000103-EN.wav -> EP000103-EN", printed)
        self.assertTrue((self.output / "srt/EP000103-EN.srt").exists())
        self.assertEqual(len(self.client.submit_calls), 2)

    async def test_two_files_renamed_to_the_same_output_are_an_error_in_the_run_and_the_dry_run(self):
        folder = self.make_folder("EP000101-EN-VO.wav", "EP000101-EN-AS.wav", "EP000104-EN-VO.wav")

        code, printed = await self.run_renamed(folder)

        self.assertEqual(code, 1)
        self.assertEqual(self.client.submit_calls, [])  # Nothing at all is submitted, not even the clean file
        self.assertIn("EP000101-EN-AS: EP000101-EN-AS.wav, EP000101-EN-VO.wav", printed)

        args = main.parse_args([str(folder), "--output", str(self.output), "--rename-suffix", "VO", "AS", "--dry-run"])
        with redirect_stdout(io.StringIO()) as printed:
            code = main.dry_run(args, main.discover_files(folder, args.rename_suffix))
        self.assertEqual(code, 1)
        self.assertIn("<- output name used by another file", printed.getvalue())


class Terminal(io.StringIO):
    """Captured output that claims to be a terminal, so the progress bars switch on."""

    def isatty(self):
        return True


class ProgressTests(BulkRunnerCase):
    def test_upload_reader_reports_how_far_it_has_read_and_follows_a_rewind(self):
        positions = []
        path = self.audio / "b.wav"
        with main.UploadReader(path, positions.append) as reader:
            self.assertEqual(Path(reader.name).name, "b.wav")
            reader.read(4)
            reader.read(4)
            reader.seek(0)  # aiohttp rewinds before resending a request
            reader.read()
        self.assertEqual(positions, [4, 8, 0, len(b"fake audio")])

    async def test_uploads_are_streamed_from_an_open_file_that_is_closed_afterwards(self):
        code, _ = await self.run_batch()

        self.assertEqual(code, 0)
        self.assertEqual(self.client.uploaded["b.wav"], b"fake audio")
        self.assertTrue(self.client.upload_files)
        self.assertTrue(all(upload.closed for upload in self.client.upload_files))

    async def test_a_terminal_gets_progress_bars_and_still_every_log_line(self):
        with redirect_stdout(Terminal()) as screen:
            code = await main.run_batch(self.client, self.args(), main.discover_files(self.audio))

        self.assertEqual(code, 0)
        output = screen.getvalue()
        self.assertIn("Batch", output)
        self.assertIn("3/3 files", output)
        for name in ("a", "b", "day2/c"):
            self.assertIn(f"{name}: submitted as job", output)

    async def test_no_progress_and_piped_output_print_plain_lines(self):
        with redirect_stdout(Terminal()) as screen:
            await main.run_batch(self.client, self.args("--no-progress"), main.discover_files(self.audio))
        _, piped = await self.run_batch("--retry-failed")  # A StringIO is not a terminal

        for output in (screen.getvalue(), piped):
            self.assertNotIn("Batch", output)
            self.assertNotIn("\x1b[", output)  # No terminal control codes in a log file

    async def test_every_log_line_is_kept_in_run_log_with_a_time(self):
        await self.run_batch()

        lines = (self.output / "run.log").read_text(encoding="utf-8").splitlines()
        self.assertTrue(any(line.endswith("3 files, 3 to process, up to 10 at a time") for line in lines))
        self.assertTrue(any("b: submitted as job" in line for line in lines))
        self.assertTrue(any("Done: 3  Failed: 0" in line for line in lines))
        self.assertRegex(lines[0], r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ")

    def test_bars_stay_one_line_each_in_a_narrow_terminal(self):
        items = [
            main.Item(key=f"{name}.wav", name=name, size=900_000_000, seconds=3000.0)
            for name in ("EP000201-01003-EN-AS", "EP000202-EN-AS")
        ]
        with mock.patch.dict(os.environ, {"COLUMNS": "50"}), redirect_stdout(Terminal()) as screen:
            display = main.Display(items, enabled=True)
            for item in items:
                display.upload_started(item)(300_000_000)
            display.job_started(items[0])
            display.console.print(main.Group(display.batch, display.uploads, display.jobs))

        plain = re.sub(r"\x1b\[[0-9;]*m", "", screen.getvalue())  # Drop color codes; count what is visible
        lines = [line for line in plain.splitlines() if line.strip()]
        self.assertEqual(len(lines), 4)  # batch, two uploads, one job: nothing wrapped onto a second line
        self.assertTrue(all(len(line) <= 50 for line in lines), lines)
        self.assertIn("33%", lines[1])  # The percentage survives a narrow terminal

    def test_batch_bar_counts_hours_of_audio_when_every_length_is_known(self):
        items = [
            main.Item(key="long.wav", name="long", seconds=3000.0),
            main.Item(key="short.wav", name="short", seconds=600.0),
        ]
        with redirect_stdout(Terminal()):
            display = main.Display(items, enabled=True)
            display.finished(items[1])

        self.assertTrue(display.by_audio)
        self.assertEqual(display.batch.tasks[0].total, 3600.0)
        self.assertEqual(display.batch.tasks[0].completed, 600.0)
        self.assertEqual(display.batch.tasks[0].fields["detail"], "1/2 files  0.2 / 1.0 h")


class ParseArgsTests(unittest.TestCase):
    def parse(self, *argv):
        with mock.patch.dict("os.environ", {}, clear=False):
            for name in ("SPEECHMATICS_MODEL", "SPEECHMATICS_LANGUAGE", "SPEECHMATICS_LANGUAGE_HINTS"):
                os.environ.pop(name, None)
            return main.parse_args(["audio", *argv])

    def assert_rejected(self, *argv):
        with redirect_stdout(io.StringIO()), mock.patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit):
            self.parse(*argv)

    def test_defaults_to_melia_multi_with_all_three_outputs(self):
        args = self.parse()

        self.assertEqual((args.model, args.language, args.formats), ("melia-1", "multi", ["srt", "txt", "json"]))
        self.assertEqual((args.model_source, args.concurrency), ("default", 10))

    def test_melia_accepts_language_hints(self):
        self.assertEqual(self.parse("--language-hints", "en, es").language_hints, ["en", "es"])

    def test_enhanced_needs_a_language_code(self):
        self.assert_rejected("--model", "enhanced")
        self.assert_rejected("--model", "enhanced", "--language", "multi")
        self.assertEqual(self.parse("--model", "enhanced", "--language", "en").language, "en")

    def test_language_hints_are_melia_only(self):
        self.assert_rejected("--model", "standard", "--language", "en", "--language-hints", "en")

    def test_model_can_come_from_the_environment(self):
        with mock.patch.dict("os.environ", {"SPEECHMATICS_MODEL": "enhanced", "SPEECHMATICS_LANGUAGE": "en"}):
            args = main.parse_args(["audio"])
            flag_wins = main.parse_args(["audio", "--model", "melia-1"])
        self.assertEqual((args.model, args.language), ("enhanced", "en"))
        self.assertEqual(args.model_source, "from SPEECHMATICS_MODEL")  # Shown before anything is submitted
        self.assertEqual((flag_wins.model, flag_wins.model_source), ("melia-1", "from --model"))

    def test_oak_works_like_melia(self):
        args = self.parse("--model", "oak-1", "--language-hints", "en,es")
        self.assertEqual((args.model, args.language, args.language_hints), ("oak-1", "multi", ["en", "es"]))
        self.assert_rejected("--model", "oak-1", "--language", "auto")

    def test_features_file_is_checked_against_the_model(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "features.json"
            path.write_text('{"chapters": true}', encoding="utf-8")
            self.assertEqual(
                self.parse("--model", "enhanced", "--language", "en", "--features", str(path)).features,
                {"chapters": True},
            )
            self.assert_rejected("--features", str(path))  # Melia 1 has no chapters
            path.write_text("[1, 2]", encoding="utf-8")
            self.assert_rejected("--model", "enhanced", "--language", "en", "--features", str(path))
        self.assertEqual(self.parse().features, {})

    def test_rejects_unknown_models_and_formats(self):
        self.assert_rejected("--model", "unknown-model")
        self.assert_rejected("--formats", "json,docx")

    def test_rename_suffix_is_off_by_default_and_takes_two_name_parts(self):
        self.assertIsNone(self.parse().rename_suffix)
        self.assertEqual(self.parse("--rename-suffix", "VO", "AS").rename_suffix, ("VO", "AS"))
        self.assert_rejected("--rename-suffix", "VO")
        self.assert_rejected("--rename-suffix", "VO", "sub/AS")


if __name__ == "__main__":
    unittest.main()
