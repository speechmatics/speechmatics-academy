"""Offline tests for the web server: the HTTP API runs real batches against the same fake client as test_main."""

import io
import os
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import main  # noqa: E402
import server  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from test_main import FakeClient  # noqa: E402

from speechmatics.batch import BatchError, TransportError  # noqa: E402

KEY = "test-key-never-written-anywhere"


class FakeContext:
    """Stands in for AsyncClient(...) used as `async with`."""

    def __init__(self, fake):
        self.fake = fake

    async def __aenter__(self):
        return self.fake

    async def __aexit__(self, *exc):
        return False


class ServerCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.folders = {}
        for group, names in {
            "Batch_1": ["ep01-EN-VO.wav", "ep02-EN-VO.wav"],
            "Batch_2": ["ep03-EN-VO.mp3", "notes.txt"],
        }.items():
            folder = root / "Asset" / group
            folder.mkdir(parents=True)
            for name in names:
                (folder / name).write_bytes(b"fake audio")
            self.folders[group] = folder
        self.fake = FakeClient()
        patches = [
            mock.patch.object(server, "DATA", root / "transcripts"),
            mock.patch.object(server, "AsyncClient", lambda **kwargs: FakeContext(self.fake)),
            mock.patch.object(main, "LOOKUP_DELAY_S", 0),
            mock.patch.object(main, "RETRY_DELAY_S", 0),
            mock.patch.object(main, "SUBMITS_PER_SECOND", 1000),
            mock.patch.dict(os.environ, {"SPEECHMATICS_API_KEY": ""}),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        server.BATCHES.clear()
        self.client = TestClient(server.app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.addCleanup(self.temp.cleanup)
        self.headers = {"x-speechmatics-key": KEY}

    def settings(self, **overrides):
        return {"model": "melia-1", "language": "en", "renameFrom": "VO", "renameTo": "AS", "parallel": 2, **overrides}

    def start(self, groups, **settings):
        response = self.client.post(
            "/api/batches",
            json={"name": "Test batch", "groups": groups, "settings": self.settings(**settings)},
            headers=self.headers,
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["id"]

    def wait(self, batch_id, until=("complete", "paused", "stopped")):
        for _ in range(200):
            snap = self.client.get(f"/api/batches/{batch_id}").json()
            if snap["status"] in until and not snap["pausing"]:
                return snap
            time.sleep(0.05)
        self.fail(f"batch did not finish: {snap['status']}")


class ScanTests(ServerCase):
    def test_scan_lists_audio_with_output_names(self):
        body = self.client.post(
            "/api/folders/scan", json={"path": str(self.folders["Batch_1"]), "renameFrom": "VO", "renameTo": "AS"}
        ).json()
        self.assertEqual(body["group"], "Batch_1")
        self.assertEqual([f["name"] for f in body["files"]], ["ep01-EN-VO.wav", "ep02-EN-VO.wav"])
        self.assertEqual([f["outName"] for f in body["files"]], ["ep01-EN-AS", "ep02-EN-AS"])
        self.assertTrue(all(f["renameMatched"] and f["supported"] for f in body["files"]))

    def test_scan_skips_non_audio(self):
        body = self.client.post("/api/folders/scan", json={"path": str(self.folders["Batch_2"])}).json()
        self.assertEqual([f["name"] for f in body["files"]], ["ep03-EN-VO.mp3"])

    def test_scan_needs_a_full_existing_path(self):
        self.assertEqual(self.client.post("/api/folders/scan", json={"path": "Asset/Batch_1"}).status_code, 400)
        missing = str(self.folders["Batch_1"].parent / "nope")
        self.assertEqual(self.client.post("/api/folders/scan", json={"path": missing}).status_code, 404)


class PickTests(ServerCase):
    def pick(self, chosen):
        with mock.patch.object(server, "ask_folder", return_value=str(chosen) if chosen else None):
            return self.client.post("/api/folders/pick").json()

    def test_a_folder_of_recordings_is_added_as_is(self):
        body = self.pick(self.folders["Batch_1"])
        self.assertEqual(body["folders"], [str(self.folders["Batch_1"])])

    def test_a_parent_folder_adds_each_subfolder_with_recordings(self):
        (self.folders["Batch_1"].parent / "empty").mkdir()
        body = self.pick(self.folders["Batch_1"].parent)
        self.assertEqual(body["folders"], [str(self.folders["Batch_1"]), str(self.folders["Batch_2"])])

    def test_cancelling_adds_nothing(self):
        self.assertEqual(self.pick(None), {"path": None, "folders": []})

    def test_no_display_gives_a_clear_message(self):
        with mock.patch.object(server, "ask_folder", side_effect=RuntimeError("no display")):
            response = self.client.post("/api/folders/pick")
        self.assertEqual(response.status_code, 501)
        self.assertIn("Paste the folder path", response.json()["detail"])


class FilePickTests(ServerCase):
    def test_picked_files_are_grouped_by_folder(self):
        chosen = [str(self.folders["Batch_1"] / "ep01-EN-VO.wav"), str(self.folders["Batch_2"] / "ep03-EN-VO.mp3")]
        with mock.patch.object(server, "ask_files", return_value=chosen):
            body = self.client.post("/api/files/pick").json()
        self.assertEqual(
            body["groups"],
            [
                {"path": str(self.folders["Batch_1"]), "keys": ["ep01-EN-VO.wav"]},
                {"path": str(self.folders["Batch_2"]), "keys": ["ep03-EN-VO.mp3"]},
            ],
        )

    def test_files_cannot_be_uploaded_into_the_app(self):
        # Files are only ever read from where they are; nothing is copied into the app's folder
        self.assertIn(self.client.put("/api/stage/abcdefgh12/g/a.wav", content=b"x").status_code, (404, 405))
        self.assertFalse((server.DATA / "_dropped").exists())


class BatchTests(ServerCase):
    def test_two_folders_run_one_after_another_into_their_own_folders(self):
        batch_id = self.start([{"name": g, "path": str(p)} for g, p in self.folders.items()])
        snap = self.wait(batch_id)
        self.assertEqual(snap["status"], "complete")
        self.assertEqual([f["status"] for f in snap["files"]], ["done"] * 3)
        out = server.DATA / batch_id
        self.assertTrue((out / "Batch_1" / "srt" / "ep01-EN-AS.srt").is_file())
        self.assertTrue((out / "Batch_2" / "txt" / "ep03-EN-AS.txt").is_file())
        self.assertTrue((out / "Batch_1" / "manifest.json").is_file() and (out / "Batch_2" / "manifest.json").is_file())
        self.assertEqual(sorted(self.fake.submit_calls), ["ep01-EN-VO.wav", "ep02-EN-VO.wav", "ep03-EN-VO.mp3"])

    def test_removed_files_are_left_out(self):
        batch_id = self.start(
            [{"name": "Batch_1", "path": str(self.folders["Batch_1"]), "include": ["ep02-EN-VO.wav"]}]
        )
        snap = self.wait(batch_id)
        self.assertEqual([f["name"] for f in snap["files"]], ["ep02-EN-VO.wav"])
        self.assertEqual(self.fake.submit_calls, ["ep02-EN-VO.wav"])

    def test_links_are_fetched_by_speechmatics(self):
        batch_id = self.start([{"name": "Links", "urls": ["https://example.com/audio/ep09-EN-VO.wav"]}])
        snap = self.wait(batch_id)
        self.assertEqual(snap["files"][0]["source"], "link")
        self.assertEqual(snap["files"][0]["status"], "done")
        job = next(iter(self.fake.jobs.values()))
        self.assertEqual(job.config.fetch_data.url, "https://example.com/audio/ep09-EN-VO.wav")

    def test_downloads_and_zip(self):
        batch_id = self.start([{"name": "Batch_1", "path": str(self.folders["Batch_1"])}])
        snap = self.wait(batch_id)
        file_id = snap["files"][0]["id"]
        srt = self.client.get(f"/api/batches/{batch_id}/files/{file_id}/srt")
        self.assertEqual(srt.status_code, 200)
        self.assertIn("ep01-EN-VO.wav", srt.text)
        archive = zipfile.ZipFile(io.BytesIO(self.client.get(f"/api/batches/{batch_id}/zip").content))
        self.assertIn("Batch_1/srt/ep01-EN-AS.srt", archive.namelist())
        self.assertEqual(self.client.get(f"/api/batches/{batch_id}/files/{file_id}/doc").status_code, 400)

    def test_failed_file_can_be_retried(self):
        refused = BatchError("rejected")
        refused.__cause__ = TransportError("bad request", status_code=400)
        self.fake.submit_errors.append(("refused", refused))
        batch_id = self.start([{"name": "Batch_1", "path": str(self.folders["Batch_1"])}], parallel=1)
        snap = self.wait(batch_id)
        failed = [f for f in snap["files"] if f["status"] == "attention"]
        self.assertEqual(len(failed), 1)
        retried = self.client.post(
            f"/api/batches/{batch_id}/retry", json={"fileIds": [failed[0]["id"]]}, headers=self.headers
        )
        self.assertEqual(retried.status_code, 200)
        snap = self.wait(batch_id)
        self.assertEqual([f["status"] for f in snap["files"]], ["done", "done"])

    def test_pause_while_the_last_files_finish_still_completes(self):
        started = server.asyncio.Event()
        release = server.asyncio.Event()
        original = self.fake.wait_for_completion

        async def slow_wait(job_id, **kwargs):  # Both files are in flight when Pause is pressed
            started.set()
            await release.wait()
            return await original(job_id, **kwargs)

        self.fake.wait_for_completion = slow_wait
        batch_id = self.start([{"name": "Batch_1", "path": str(self.folders["Batch_1"])}])
        for _ in range(100):
            if len(self.fake.submit_calls) == 2:
                break
            time.sleep(0.02)
        for _ in range(3):  # Pressed more than once, as happened in a real run
            self.client.post(f"/api/batches/{batch_id}/pause")
        self.assertTrue(self.client.get(f"/api/batches/{batch_id}").json()["pausing"])
        self.client.portal.call(release.set)
        snap = self.wait(batch_id)
        self.assertEqual(snap["status"], "complete")
        self.assertEqual(sum("pausing" in line["text"] for line in snap["log"]), 1)

    def test_key_is_never_written_to_disk(self):
        batch_id = self.start([{"name": "Batch_1", "path": str(self.folders["Batch_1"])}])
        self.wait(batch_id)
        for path in (server.DATA / batch_id).rglob("*"):
            if path.is_file():
                self.assertNotIn(KEY, path.read_text(encoding="utf-8", errors="ignore"), path)

    def test_batches_survive_a_server_restart(self):
        batch_id = self.start([{"name": "Batch_1", "path": str(self.folders["Batch_1"])}])
        self.wait(batch_id)
        server.BATCHES.clear()
        server.load_batches()
        snap = self.client.get(f"/api/batches/{batch_id}").json()
        self.assertEqual(snap["status"], "complete")
        self.assertEqual([f["status"] for f in snap["files"]], ["done", "done"])


class SettingsTests(ServerCase):
    def post(self, **settings):
        group = [{"name": "Batch_1", "path": str(self.folders["Batch_1"])}]
        return self.client.post(
            "/api/batches",
            json={"name": "x", "groups": group, "settings": self.settings(**settings)},
            headers=self.headers,
        )

    def test_rules_match_the_command_line(self):
        self.assertEqual(self.post(language="auto").status_code, 400)  # Melia 1 uses "multi"
        self.assertEqual(self.post(model="enhanced", hints=["en"]).status_code, 400)  # hints are Melia 1 only
        self.assertEqual(self.post(language="cmn_en").status_code, 400)  # packs need Enhanced/Standard
        self.assertEqual(self.post(formats=["doc"]).status_code, 400)

    def test_options_are_checked_per_model(self):
        response = self.post(model="melia-1", language="multi", features={"translation": ["es"]})
        self.assertEqual(response.status_code, 400)
        self.assertIn("Translation need the Enhanced or Standard model", response.json()["detail"])
        self.assertEqual(self.post(model="oak-1", language="auto").status_code, 400)  # Oak 1 uses "multi"
        self.assertEqual(self.post(model="enhanced", language="multi").status_code, 400)
        self.assertEqual(self.post(model="enhanced", features={"speaker_sensitivity": 0.5}).status_code, 400)

    def test_oak_options_reach_the_job_and_show_on_the_batch(self):
        features = {"diarization": "speaker", "entities": True, "redaction": ["pii"], "output_locale": "en-GB"}
        self.assertEqual(self.post(model="oak-1", language="multi", hints=["en"], features=features).status_code, 200)
        batch_id = next(iter(server.BATCHES))
        snap = self.wait(batch_id)
        config = next(iter(self.fake.jobs.values())).config.to_dict()["transcription_config"]
        self.assertEqual(config["model"], "oak-1")
        self.assertEqual(config["language_hints"], ["en"])
        self.assertEqual(config["redaction_config"], {"entity_classes": ["pii"]})
        self.assertEqual(config["entities_config"], {"detect_advanced_entities": True})
        self.assertEqual(config["output_locale"], "en-GB")
        self.assertEqual(
            snap["cfg"]["options"], "speaker diarization, Entity Detection, PII Redaction (pii), output locale en-GB"
        )
        self.assertIn("JSON", snap["outputs"])  # Entities only exist in the JSON

    def test_extra_outputs_go_in_the_zip(self):
        async def raw_transcript(path, params=None):
            return {"results": [], "summary": {"content": "A summary."}}

        self.fake._transport = SimpleNamespace(get=raw_transcript)
        self.assertEqual(self.post(model="enhanced", features={"summary": {}}).status_code, 200)
        batch_id = next(iter(server.BATCHES))
        self.wait(batch_id)
        archive = zipfile.ZipFile(io.BytesIO(self.client.get(f"/api/batches/{batch_id}/zip").content))
        self.assertIn("Batch_1/summary/ep01-EN-AS.txt", archive.namelist())

    def test_a_key_is_required(self):
        self.headers = {}
        self.assertEqual(self.post().status_code, 401)

    def test_pack_settings_reach_the_job(self):
        self.assertEqual(self.post(model="enhanced", language="es", domain="bilingual-en").status_code, 200)
        batch_id = next(iter(server.BATCHES))
        self.wait(batch_id)
        config = next(iter(self.fake.jobs.values())).config.transcription_config
        self.assertEqual((config.language, config.domain, config.model.value), ("es", "bilingual-en", "enhanced"))


class StateTests(ServerCase):
    def test_an_interrupted_submission_is_flagged_not_resent(self):
        batch = server.WebBatch(
            {
                "id": "b",
                "name": "b",
                "groups": [{"name": "Batch_1", "path": str(self.folders["Batch_1"])}],
                "settings": self.settings(formats=["srt"], hints=[], speakers=False),
            }
        )
        item = batch.items(batch.spec["groups"][0])[0]
        view = batch.file_view(
            batch.spec["groups"][0],
            item,
            {"status": main.SUBMITTING, "submit_started": main.now_iso()},
            server.now_ms(),
        )
        self.assertEqual(view["status"], "attention")
        self.assertTrue(view["needsCheck"])


if __name__ == "__main__":
    unittest.main()
