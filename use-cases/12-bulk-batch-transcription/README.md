# Bulk Batch Transcription

**Transcribe hundreds of hours of recordings with the Batch API: concurrent jobs, one subtitle file per recording, safe resume, no file billed twice.**

![The web app: add a folder of recordings, choose the model and extra options such as PII Redaction, translation and a summary, review the estimates, then follow every file as it uploads and is transcribed](assets/bulk-batch-transcription.gif)

Sending one file to the Batch API takes a few lines. Sending an archive of 300 recordings takes more care: some files are too large to upload, uploads must be paced, the account may slow you down or stop taking jobs partway through, an interrupted run has to pick up where it stopped, and a retry after a lost response can create a second billable job. This example handles all of it. Use it from the command line, or from a web app that runs on your own computer: point it at folders or a list of URLs, and rerun until everything is done. Each recording gets SRT subtitles, plain text and a JSON transcript named after it: `Title_01.wav` becomes `srt/Title_01.srt`.

## What You'll Learn

- Feeding the Batch API from a folder of files **or** a list of URLs it fetches itself (`fetch_data`)
- Choosing between Melia 1 (the default here), Oak 1, Enhanced and Standard, and which extra options each model accepts
- Adding translation, summaries, chapters, topics, Entity Detection, PII Redaction and more, and saving each result as its own file
- Capping concurrent jobs, pacing submissions below the [rate limits](https://docs.speechmatics.com/speech-to-text/batch/limits), and backing off together on `HTTP 429`
- Checking the model and total audio duration before anything is billed
- Recording every job ID in a manifest so a crash, Ctrl+C or an account that stops taking jobs never loses a job
- Recovering a job whose submit response was lost, using tracking metadata, instead of blindly resubmitting
- Wrapping the same engine in a local web app: a FastAPI server streams files from disk to the Batch API and reports per-file progress to a plain HTML/CSS/JavaScript page

## Prerequisites

- **Speechmatics API key**: Get one from [portal.speechmatics.com](https://portal.speechmatics.com/)
- **Python 3.12** (the repository CI version; also the version this example was tested with). The web app's launcher accepts Python 3.11 or newer
- A desktop browser for the web app (tested in Chromium-based browsers on Windows)
- A folder of audio files (or video), or a text file of URLs the Batch API can download
- Optional: [ffmpeg](https://ffmpeg.org/) to shrink WAV files over 1 GB, or to extract audio from video

## Quick Start

### The web app (easiest)

A control panel in your browser for the same engine: pick folders, choose the model and language, see cost and time estimates, then watch every file upload and transcribe. It runs on your own computer, reads the files straight from disk, and saves the transcripts next to the command line's.

1. Install [Python 3.11 or newer](https://www.python.org/downloads/) (on Windows, tick **Add python.exe to PATH**). If you already use [uv](https://docs.astral.sh/uv/), that works too.
2. Double-click the launcher in this folder:
   - **Windows:** `Start Bulk Transcribe.bat`
   - **macOS:** `Start Bulk Transcribe.command` (the first time, right-click it and choose **Open**, because macOS asks before running a downloaded script)
3. Your browser opens the app at `http://localhost:8000`. Add your API key under **Settings** (or put `SPEECHMATICS_API_KEY` in `python/.env`, as in step 3 of the command-line setup below), then add audio with **Browse folder** or **Browse files**. The recordings are read straight from where they are on disk; nothing is copied. Picking a parent folder (an archive split into `Batch_1`, `Batch_2`, ...) adds each subfolder as its own batch.

The first start sets everything up, which takes about a minute; later starts open straight away. Keep the launcher window open while batches run, and close it to stop. Starting it again while it runs just reopens the page, and a stopped batch resumes from where it was without submitting any file twice.

Transcripts are saved in `python/transcripts/<batch>/<folder>/` with `srt/`, `txt/` and `json/` inside, and you can also download them, or a ZIP of everything, from the app. Your API key stays in your browser and on this computer; the app never writes it to disk.

### Python (command line)

**Step 1: Create and activate a virtual environment**

**On Windows (PowerShell):**
```powershell
cd python
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

**On macOS/Linux:**
```bash
cd python
python3 -m venv .venv
source .venv/bin/activate
```

**Step 2: Install dependencies**

```bash
python -m pip install -r requirements.txt
```

**Step 3: Configure your API key**

**PowerShell:**

```powershell
Copy-Item ..\.env.example .env
```

**macOS/Linux:**

```bash
cp ../.env.example .env
```

Edit `python/.env` and set `SPEECHMATICS_API_KEY`. The key is read only from the environment or this file. It is never printed and never written to the manifest.

> [!IMPORTANT]
> **Why `.env`?** Never commit API keys to version control. The `.env` file keeps secrets out of your code.

**Step 4: Check what will be sent**

A dry run lists every file with its size and duration, the model and settings every job will use, the total audio to be transcribed, and anything that needs attention first (too large, or a format the API does not accept). It needs no API key and submits nothing:

```bash
python main.py /path/to/recordings --dry-run
```

For a folder of WAV files it ends like this:

```
   590.6 MB    53.6 min  pending     Title_01
   488.0 MB    44.3 min  pending     Title_02
...
Model melia-1 (default), language multi, speaker labels off, outputs srt, txt, json
300 files, 248.5 hours of audio not yet submitted, 156.30 GB to upload
0 need attention first. Nothing was submitted.
```

Batch jobs are billed by audio duration, so check the model line and the hours before a large run. Durations are read from the file headers; a file whose header cannot be read is listed as `?` and left out of the total.

**Step 5: Run the batch**

```bash
python main.py /path/to/recordings --diarization
```

No recordings to hand? Try the Academy's sample video:

```bash
python main.py ../../02-video-captioning/assets
```

Transcripts are written to `python/transcripts/`, one folder per format (`srt/`, `txt/`, `json/`), next to `manifest.json`. If the run stops for any reason, run the same command again.

## Two Ways to Supply Media

### A folder of files (upload)

```bash
python main.py /path/to/recordings
```

This is the usual route when the recordings arrive as a download (an unzipped transfer, a shared drive folder). The folder is searched recursively. Files in the Batch API's [supported formats](https://docs.speechmatics.com/speech-to-text/batch/input) are uploaded: `wav`, `mp3`, `aac`, `ogg`, `mpeg`, `amr`, `m4a`, `mp4` and `flac`. The docs describe that list as exhaustive, so other files (`.opus`, `.mov`, `.mkv`, `.mxf`, ...) are listed in the results with an ffmpeg command to convert them instead of being uploaded.

Uploads must be under 1 GB. An hour of compressed audio is far below that, but an hour of 24-bit 48 kHz stereo WAV is about 1 GB. Large WAVs get a lossless FLAC conversion command, which roughly halves their size without changing the audio; large video gets an audio-extraction command:

```bash
ffmpeg -i "Title_01.wav" "Title_01.flac"
ffmpeg -i "title-001.mov" -vn -c:a aac "title-001.m4a"
```

Each upload of a large file can take a while: `--upload-timeout` (default 30 minutes per request) allows for that.

### A list of URLs (the API downloads them)

```text
# urls.txt: one URL per line; blank lines and # comments are ignored
https://storage.example.com/recordings/Title_01.wav?X-Amz-Signature=...
https://storage.example.com/recordings/Title_02.wav?X-Amz-Signature=...
```

```bash
python main.py --urls urls.txt
```

Each job is submitted with `fetch_data`, so nothing is uploaded from your machine and the 1 GB upload limit does not apply. Use this when the recordings already sit in cloud storage such as Amazon S3 or Azure Blob Storage, with any URL the API can download, such as a pre-signed URL. If the API cannot download a URL, the job is rejected and the item is marked `failed` with the reason. The dry run cannot read durations for URLs.

> [!CAUTION]
> The manifest stores each URL as its key. With pre-signed URLs, treat `manifest.json` as a secret until those URLs expire, and make them valid for longer than the whole batch will take.

## Choosing a Model

| Model | `--model` | Language setting | Notes |
|---|---|---|---|
| [Melia 1](https://docs.speechmatics.com/speech-to-text/models#melia-1) | `melia-1` (default) | `multi` (default) | Multilingual. `--language-hints en` tells it which languages to expect |
| [Oak 1](https://docs.speechmatics.com/speech-to-text/models#oak-1) | `oak-1` | Same as Melia 1 | Multilingual, tuned for healthcare audio. Same options as Melia 1 |
| [Enhanced](https://docs.speechmatics.com/speech-to-text/models) | `enhanced` | A language code, a bilingual pack, or `auto` for language identification | Highest accuracy. Every extra option in the table below |
| [Standard](https://docs.speechmatics.com/speech-to-text/models) | `standard` | Same as Enhanced | Faster turnaround and lower cost. Every extra option in the table below |

```bash
python main.py /path/to/recordings                                   # Melia 1, language detected
python main.py /path/to/recordings --language-hints en               # Melia 1, expecting English
python main.py /path/to/recordings --model enhanced --language en    # Enhanced, English
```

The models are priced differently; see [speechmatics.com/pricing](https://www.speechmatics.com/pricing). The same defaults can be set in `.env` as `SPEECHMATICS_MODEL`, `SPEECHMATICS_LANGUAGE` and `SPEECHMATICS_LANGUAGE_HINTS`.

Because a model set in the environment applies silently, the dry run and every real run print where the model came from: `(default)`, `(from --model)` or `(from SPEECHMATICS_MODEL)`. The manifest also records the model each job was submitted with.

## Who Runs the Batch

The script is the same whether the media owner runs it or someone runs it for them. What matters is whose API key is used: jobs are billed to, and only visible to, the account that submitted them.

**The media owner runs it.** They use their own API key in `python/.env` and keep the output folder. Nothing else is shared.

**You run it for them.** Use the account that should be billed. Keep one output folder per batch and per key, and finish the batch with that same key. If the manifest has jobs still running or unconfirmed and the script sees a different key, it stops instead of continuing:

```
Error: 12 jobs in transcripts/manifest.json were submitted with a different API key. Rerun with that key, or use a new --output folder.
```

The manifest records only a 12-character one-way fingerprint of the key, so it can tell keys apart without containing the key. A temporary key can be revoked as soon as the batch is done; nothing in the output folder needs it. Zip `transcripts/srt/` (and `txt/` if wanted) to deliver the subtitles.

**Accounts with a credit or usage limit.** Run `--dry-run` first and check that the hours on the chosen model fit what the account can pay for. If the account stops accepting jobs partway through, the runner stops submitting and keeps every job it already has:

- `HTTP 429` (rate or concurrent-job limit): every worker pauses, starting at 30 seconds and doubling up to 5 minutes. The refused file was never created, so it is simply sent again. After 12 refusals in a row for one file it is left unsubmitted for the next run.
- `HTTP 401`/`403`, or `HTTP 402`: the batch stops. The file that was refused stays unsubmitted, so a rerun sends it once the account is fixed. Jobs already accepted keep their IDs and are collected on the next run.
- Five rejected submissions in a row also stop the batch, so a problem that affects every file does not mark the whole archive `failed`.

The Batch API docs do not say which status an account that has run out of credit returns. Whatever the response, the manifest keeps jobs that were accepted, and a rerun continues without sending any file twice.

## How It Works

> [!NOTE]
> 1. **Discover**: Every supported file under the folder, or every URL in the list, becomes one job.
> 2. **Submit**: Up to `--concurrency` jobs are in flight at once, submitted no faster than 5 per second. The runner saves a new tracking reference in the manifest before uploading each recording. An `HTTP 429` pauses all submissions.
> 3. **Record**: The manifest is written before each upload starts (`submitting`) and as soon as the job ID is known (`running`).
> 4. **Wait and save**: Each job is polled with back-off, then its SRT, TXT and JSON are saved and the item is marked `done`.
> 5. **Resume**: A rerun skips `done` items, keeps waiting on `running` ones, and checks `submitting` ones against the server before deciding whether to submit them again.

### Why not just retry a failed submission?

Submitting a job is not idempotent. If an upload times out after the server has accepted it, sending it again creates a second job, and you pay for both. The runner classifies every failed submission:

| What happened | Example | What the runner does |
|---|---|---|
| The API is busy | `HTTP 429` | Pauses all submissions, then resubmits |
| The account refused the job | `HTTP 401`, `402`, `403` | Stops the batch; the file stays unsubmitted |
| The request can never succeed | `HTTP 400` such as "invalid audio", unreadable file | Marks the item `failed` |
| The response was lost | Timeout, dropped connection, `HTTP 5xx` | Searches for the job first; resubmits only if it does not exist |

```python
def submit_failure_kind(error: Exception) -> str:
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
```

The SDK raises `AuthenticationError` for `401` and `403` before this function is reached; the runner treats it like `402`. If the search itself fails, the item stays `submitting` and is not resubmitted. The next run tries the search again.

### Finding a job after a lost response

Two batches on the same account can both contain `interview.wav`. Before sending the file, the runner saves a random `tracking.reference` in the batch's manifest. If the response is lost, it checks recent jobs for that exact reference, even if another batch has since submitted a file with the same name.

For a submission started with an older manifest that has no saved reference, the runner still uses the original hash of the relative path or URL. Those older submissions can be ambiguous when batches overlap.

```python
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
```

> [!NOTE]
> The `GET /jobs` list does not return tracking metadata or filter by `created_after`, so the runner pages back with `created_before`, at most 100 jobs per page, and reads each job's tracking reference with `get_job_info()`. Jobs submitted by URL have an empty `data_name`, so URL items are matched on the tracking reference alone.

### Extra options

Each model accepts a different set of extra options, the same split the [Speechmatics portal](https://portal.speechmatics.com/) shows. The web app offers them in its settings step. On the command line, put them in a JSON file and pass it with `--features`:

```json
{
  "diarization": "speaker",
  "entities": true,
  "redaction": ["pii"],
  "translation": ["es", "de"],
  "summary": {"summary_length": "brief", "summary_type": "bullets"},
  "chapters": true
}
```

```bash
python main.py /path/to/recordings --model enhanced --language en --features features.json
```

| Option (`--features` key) | Melia 1, Oak 1 | Enhanced, Standard | Result |
|---|---|---|---|
| [Output locale](https://docs.speechmatics.com/speech-to-text/formatting#output-locale) (`output_locale`: `en-GB`, `en-US`, `en-AU`, `cmn-Hans`, `cmn-Hant`) | Yes | Yes | Spelling in every transcript |
| [Diarization](https://docs.speechmatics.com/speech-to-text/features/diarization) (`diarization`: `speaker` or `channel`; `speaker_sensitivity` 0-1, `prefer_current_speaker`, `channel_labels`) | Yes | Yes | Speaker or channel labels in every transcript |
| [Entity Detection](https://docs.speechmatics.com/speech-to-text/features/entity-detection) (`entities`) | Yes | Yes | `entity` results with an `entity_class` in the JSON |
| [PII Redaction](https://docs.speechmatics.com/speech-to-text/features/pii-redaction) (`redaction`: groups such as `pii`, `pci`, `health`, `gdpr`, or any of the 60 entity classes) | Yes | Yes | Personal details replaced with their class, e.g. `[name_given]` |
| Expected languages (`expected_languages`, with `--language auto`) | No (use `--language-hints`) | Yes | Narrows language identification |
| [Custom dictionary](https://docs.speechmatics.com/speech-to-text/features/custom-dictionary) (`vocab`: `[{"content": "...", "sounds_like": ["..."]}]`) | No | Yes | Better recognition of names and terms |
| [Translation](https://docs.speechmatics.com/speech-to-text/features/translation) (`translation`: up to 5 language codes) | No | Yes | `translations/<code>/<name>.txt`, plus `.srt` when SRT is chosen |
| [Audio filtering](https://docs.speechmatics.com/speech-to-text/features/audio-filtering) (`volume_threshold`: 0-100) | No | Yes | Quiet background speech left out. On a quiet 10-second call recording, 3.4 removed all of it, so try one file first |
| Punctuation (`punctuation`: `permitted_marks`, `sensitivity`) | No | Yes | Which marks appear, and how readily |
| Subtitle format (`srt`: `max_line_length`, `max_lines`) | No | Yes | Line length and lines per caption in the SRT |
| [Summary](https://docs.speechmatics.com/speech-to-text/batch/speech-intelligence/summarization) (`summary`: `content_type`, `summary_length`, `summary_type`, or `{}`) | No | Yes | `summary/<name>.txt` |
| [Topics](https://docs.speechmatics.com/speech-to-text/batch/speech-intelligence/topic-detection) (`topics`: `true` or up to 10 topics) | No | Yes | `topics/<name>.txt` |
| [Chapters](https://docs.speechmatics.com/speech-to-text/batch/speech-intelligence/auto-chapters) (`chapters`) | No | Yes | `chapters/<name>.txt` with timestamps |
| [Audio events](https://docs.speechmatics.com/speech-to-text/features/audio-events) (`audio_events`: `true` or some of `applause`, `laughter`, `music`) | No | Yes | Events in the JSON |
| [Sentiment analysis](https://docs.speechmatics.com/speech-to-text/batch/speech-intelligence/sentiment-analysis) (`sentiment`) | No | Yes | Sentiment per segment in the JSON |

PII Redaction in the web app works like the portal: three groups (personal information, 48 classes; payment card information, 5; health information, 7), each opening to its individual classes. Choosing a class also chooses its subclasses (Location covers City and Country). A fully chosen group is sent by its group name. The API also takes regulation groups the portal does not show (`gdpr`, `gdpr_sensitive`, `hipaa_safe_harbor`, `cpra`, `quebec_privacy_act`, `appi`, `appi_sensitive`), which you can use in a `--features` file. Note that `pii` is broad: it also redacts dates, times, amounts of money and organization names. See [Entity Detection classes](https://docs.speechmatics.com/speech-to-text/features/entity-detection-classes) for what each group covers.

`features.py` checks the options against the model and language before anything is submitted, in the dry run as well. Options whose results exist only in the JSON transcript (Entity Detection, audio events and sentiment analysis) always save the JSON, even when `--formats` leaves it out. A feature the API could not apply to a file, such as a summary of a very short recording, is logged as a warning for that file; the transcript is still saved.

speechmatics-batch 1.2.0 has no fields for PII Redaction or Entity Detection (`entities_config`), so `features.py` adds them to a subclass of `TranscriptionConfig`. The SDK also rebuilds each job's config when it reads job status, and fails on fields it does not know, which would stop the runner from waiting for those jobs or finding them after a lost response. `features.py` therefore points the SDK's parser at the same subclass. Its JSON `Transcript` model drops each entity's `entity_class`, so the JSON file is the API's response as received.

### Configuration sent with each job

```python
JobConfig(
    type=JobType.TRANSCRIPTION,
    transcription_config=feature_options.transcription_config(
        language=args.language,  # "multi" on Melia 1 and Oak 1; a code or "auto" on Enhanced/Standard
        model=Model(args.model),  # melia-1 (default), oak-1, enhanced or standard
        diarization=args.diarization,
        language_hints=args.language_hints or None,  # Melia 1 and Oak 1 only
        domain=getattr(args, "domain", None),
        features=features,  # the extra options above
    ),
    fetch_data=FetchData(url=item.url, auth_headers=auth_headers) if item.url else None,
    tracking=TrackingConfig(title=item.name[-200:], reference=reference, tags=[JOB_TAG]),
    **feature_options.job_extras(args.language, features),  # translation, summary, chapters, ...
)
```

`TrackingConfig` is imported from `speechmatics.batch._models` because speechmatics-batch 1.2.0 does not export it from the package root.

### The web app

The web app is a thin layer over the same engine. `python/server.py` is a [FastAPI](https://fastapi.tiangolo.com/) server that serves the page in `public/` and calls `run_batch()` from `main.py` for each folder, so every rule above applies unchanged: streamed uploads, the manifest, lost-response recovery and rate-limit back-off.

```
browser (public/)  --HTTP-->  server.py on localhost  --Batch API-->  Speechmatics
  pick folders,                 reads files from disk,
  watch progress                runs main.run_batch(), writes transcripts
```

- **Folders, not uploads through the browser.** A web page never learns where a file lives on disk, so **Browse folder** and **Browse files** ask the server, which runs on the same computer, to show the system's own picker (Tk on Windows and Linux, `osascript` on macOS). The server then reads the files directly.
- **One folder, one batch group.** Folders run one after another, each with its own manifest in `python/transcripts/<batch>/<folder>/`, the same layout as running the command line once per folder.
- **Live progress.** `run_batch()` accepts a `display`, the object the terminal uses to draw its bars. The server passes a `WebDisplay` that records bytes sent, job start times and log lines instead, and the page reads them every second.
- **Pause and Stop.** **Pause** sets the run's `stopping` flag: no new file is submitted, and files already sent are collected. **Stop** cancels the run at once; an upload cut off mid-way stays `submitting` in the manifest and is checked against the job list on **Resume**.
- **The API key.** The page keeps the key in the browser and sends it with each request to the local server, which passes it to the Batch API. Without one, the server uses `SPEECHMATICS_API_KEY` from `python/.env`. The key is never written to disk; the manifest stores only a fingerprint.

The page is plain HTML, CSS and JavaScript modules with no build step. A **Demo mode** in **Settings** shows simulated batches, so you can explore the interface without an API key or audio files.

## Expected Output

```
2 files, 2 to process, up to 10 at a time
Model melia-1 (default), language multi, speaker labels on, outputs srt, txt, json
2 files, 0.4 minutes of audio not yet submitted

[0/2] interview-01: submitted as job ba8u35m36e
[0/2] interview-02: submitted as job tmuc8scygu
[1/2] interview-01: done (0.2 min of audio, job ba8u35m36e) -> srt/interview-01.srt, txt/interview-01.txt, json/interview-01.json
[2/2] interview-02: done (0.1 min of audio, job tmuc8scygu) -> srt/interview-02.srt, txt/interview-02.txt, json/interview-02.json

Done: 2  Failed: 0  Still running: 0  Not submitted: 0  Unconfirmed submissions: 0
Audio transcribed: 0.4 minutes  |  Manifest: transcripts/manifest.json
```

In a terminal, live bars sit below the log lines while the batch runs. Each upload has a percentage and speed. Transcription has no percentage, because the API reports a job only as running or done, so each job shows a timer instead:

```
[3/40] episode-03: done (48.2 min of audio, job 4bq7xk2m1d) -> srt/episode-03.srt, txt/episode-03.txt, json/episode-03.json
Batch ━━━━━╸━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━   8% 3/40 files  2.6 / 32.4 h 0:41:10
  uploading     episode-07 ━━━━━━━━━━━━╸━━━━━━━━━━━━━━━━━━━━━  34% 298.0/875.8 MB 3.4 MB/s
  uploading     episode-08 ━━━━━━╸━━━━━━━━━━━━━━━━━━━━━━━━━━━  17% 141.2/831.0 MB 3.1 MB/s
  transcribing  episode-04 ⠹ 0:02:41
  transcribing  episode-05 ⠹ 0:00:58
```

The batch bar measures hours of audio when every file's length is known, and files otherwise (for example in URL mode). When the output is piped or redirected to a file, or with `--no-progress`, you get the plain log lines only. Either way, every log line is also appended with a UTC time to `run.log` in the output folder, so an error stays readable after the bars have redrawn over it.

```
transcripts/
├── manifest.json
├── srt/
│   ├── interview-01.srt
│   └── interview-02.srt
├── txt/
│   └── ...
└── json/
    └── ...
```

Extra options add folders of their own next to these: `translations/<code>/`, `summary/`, `chapters/` and `topics/`.

```
1
00:00:00,320 --> 00:00:04,080
Hello, today we are testing
our bulk transcription system.
```

A recovered submission looks like this:

```
[0/1] recovery-test: submission outcome unknown (Job submission failed: Request timeout); checking whether the job was created
[0/1] recovery-test: found the job from the earlier submission (mhomugye7t); not resubmitting
```

Each output is named after its recording without the extension, and subfolders of the input are mirrored inside each format folder: `season-2/Title_14.wav` becomes `transcripts/srt/season-2/Title_14.srt`. URL items are named after the last part of the URL, prefixed with a short hash so two URLs ending in the same filename stay separate.

### Naming outputs to a delivery convention

When the subtitles must follow a naming scheme that differs from the source, `--rename-suffix FROM TO` replaces the end of each name. It changes the SRT, TXT and JSON names together:

```bash
python main.py /path/to/recordings --rename-suffix VO AS
```

```
EP000101-EN-VO.wav  ->  srt/EP000101-EN-AS.srt, txt/EP000101-EN-AS.txt, json/EP000101-EN-AS.json
```

- `FROM` must be the whole last part of the name, after a `-`, `_`, `.` or space: `VO AS` renames `X-EN-VO` but not `BRAVO`. Case must match.
- A file whose name does not end in `FROM` is still transcribed and keeps its name. It is listed in a warning before the run starts and flagged in the dry run.
- The manifest is always keyed on the source file name, so a rerun with or without the option never resubmits a file.

If two inputs would produce the same output name, because they differ only by extension (`Title_01.wav` and `Title_01.mp3`), only by case, or because a rename makes them equal, the run stops before submitting anything and lists each group. The dry run reports the same groups. Names are compared without regard to case, because Windows and macOS file systems ignore it.

With `--diarization`, the TXT output starts each speaker turn with a line such as `SPEAKER: S1`, and the JSON carries a `speaker` on every word.

## Key Features Demonstrated

**Recording archives:**
- Folder upload and URL fetching are both full input modes
- Unsupported formats and files of 1 GB or more are reported before anything is uploaded, with an ffmpeg command to convert them
- SRT, TXT and JSON for every recording by default, one folder per format, named after the recording
- Every extra option each model accepts, checked per model before submitting, with translations, summaries, chapters and topics saved as files of their own
- Optional suffix rename for delivery naming schemes; clashing output names stop the run before anything is submitted

**Cost control:**
- The dry run shows the model, where it came from, and the total audio duration before anything is billed
- The manifest records the model each job was submitted with

**Progress you can watch:**
- A batch bar measured in hours of audio, with an ETA, a bar per upload with speed, and a timer per job while it is transcribed
- Uploads are streamed from an open file rather than passed as a path, which the SDK would read into memory first; the same file object reports how much has been sent
- Plain log lines when the output is piped, so a log file stays readable

**Bounded concurrency:**
- A semaphore caps jobs in flight, which also caps parallel uploads and status polling
- Submissions are spaced to half the documented guidance of 10 new jobs per second
- An `HTTP 429` pauses every worker, not just the one that was refused

**A local web app:**
- One double-click start on Windows and macOS: the launcher sets up a virtual environment on first run, then opens the browser
- Folder and file pickers that read recordings in place; a parent folder adds each subfolder as its own batch
- Model, language (with bilingual packs for Enhanced and Standard), outputs, diarization and naming rule in one settings step
- An options panel that shows what the chosen model offers, as the portal does: Entity Detection and PII Redaction for every model, and translation, summary, chapters and the rest for Enhanced and Standard
- Cost and time estimates before starting, using your own price per hour of audio
- Per-file upload percentage and speed, transcription time, failures with a reason and a retry, and an activity log
- Pause, Stop and Resume; downloads of each transcript, a ZIP of the batch, and a button that opens the output folder

**Resumable, no double billing:**
- The manifest is replaced atomically after every state change
- Lost submit responses are resolved by looking the job up, not by resending
- An account that stops accepting jobs stops the batch without marking the remaining files `failed`
- A wait that exceeds `--job-timeout` leaves the job running; the next run keeps waiting
- Resuming in-flight jobs with a different API key is refused

## Configuration Options

| Option | Default | Purpose |
|---|---|---|
| `folder` | | Folder of audio (or video) files, searched recursively |
| `--urls FILE` | | Text file with one URL per line, fetched by the API (use instead of `folder`) |
| `--model` | `melia-1` | `melia-1`, `oak-1`, `enhanced` or `standard` (or `SPEECHMATICS_MODEL`) |
| `--language` | `multi` on Melia 1 and Oak 1 | Required for Enhanced and Standard: a code such as `en`, or `auto` (or `SPEECHMATICS_LANGUAGE`). See [supported languages](https://docs.speechmatics.com/speech-to-text/languages) |
| `--language-hints` | | Melia 1 and Oak 1 only: comma-separated languages to expect (or `SPEECHMATICS_LANGUAGE_HINTS`) |
| `--diarization` | off | Label speakers as S1, S2, ... |
| `--features FILE` | | JSON file of extra options; see [Extra options](#extra-options) |
| `--output` | `transcripts` | Output folder: one subfolder per format, plus `manifest.json` |
| `--formats` | `srt,txt,json` | Any of `srt`, `txt`, `json` |
| `--rename-suffix FROM TO` | off | Replace `FROM` at the end of each output name with `TO`, e.g. `VO AS` |
| `--concurrency` | `10` | Jobs in flight at once |
| `--job-timeout` | `7200` | Seconds to wait for one job before moving on (it stays `running`) |
| `--upload-timeout` | `1800` | Seconds allowed for each API request, including uploads. The SDK default of 300 is too short for large files on a slow connection |
| `--retry-failed` | off | Resubmit items marked `failed` |
| `--delete-after-download` | off | Delete each job from Speechmatics once its transcripts are saved |
| `--dry-run` | off | List what would be sent and stop |
| `--no-progress` | off | Plain log lines only, no progress bars. Bars are already off when the output is piped or redirected |

### Web app settings

The page has its own **Settings** for the API key, demo mode, prices and transcription defaults. These environment variables configure the server:

| Variable | Default | Purpose |
|---|---|---|
| `SPEECHMATICS_API_KEY` | | Used when the page has no key saved |
| `PORT` | `8000` | First port to try; the next free one is used if it is taken |
| `BULK_OUTPUT_DIR` | `python/transcripts` | Where batches, manifests and transcripts are saved |
| `BULK_NO_BROWSER` | | Set to any value to start without opening the browser |

Run the server directly with `python server.py` from the `python` folder, with the virtual environment active.

### Project structure

```
12-bulk-batch-transcription/
├── Start Bulk Transcribe.bat       # Windows launcher for the web app
├── Start Bulk Transcribe.command   # macOS launcher for the web app
├── .env.example                    # Copy to python/.env
├── assets/                         # README media
├── public/                         # The web app's page: index.html, styles.css, js/
└── python/
    ├── main.py                     # Command line and batch engine
    ├── features.py                 # Extra options: per-model rules, job config, extra output files
    ├── server.py                   # Web app server (FastAPI)
    ├── requirements.txt
    └── tests/                      # Offline tests with a fake client
```

### Planning a large batch

For an archive of about 300 recordings averaging 50 minutes:

- **Cost**: run `--dry-run` first and multiply the hours by the price of the model it shows.
- **Volume**: 300 jobs is far below the Batch API's documented 20,000 concurrent job backstop, but trial or credit-limited accounts may allow less. The default concurrency of 10 is moderate; raise it on an account with headroom, and the runner backs off on its own if it gets `HTTP 429`.
- **Upload size**: convert WAVs over 1 GB to FLAC, extract the audio from large or unsupported video, or switch to `--urls`.
- **Upload time**: up to `--concurrency` uploads share your connection, so each one gets a fraction of it. Uploads that take longer than about 10 minutes can be cut off with `HTTP 502` and are then sent again from the start, even with a longer `--upload-timeout`. Divide your upload speed by the concurrency and check that your largest file fits well inside that. For example, 14 MB/s shared by 10 uploads gives each one 1.4 MB/s, which is about 12 minutes for 1 GB. `--concurrency 4` brings that to about 5 minutes, and the batch takes about as long, because the connection is the limit either way. Uploads are streamed from disk, so ten 1 GB files in flight do not need 10 GB of memory.
- **Retention**: download within 7 days. After that the job and transcript expire. `--delete-after-download` removes them as soon as they are saved.

> [!TIP]
> For a production service, use [notifications](https://docs.speechmatics.com/speech-to-text/batch/notifications) (webhooks) instead of polling. This example polls so it can run from a laptop without a public endpoint.

## Testing

The tests use a fake client, so they need no API key and submit nothing:

```bash
cd python
python -m unittest discover -s tests -v
```

`test_main.py` covers lost responses for accepted and refused jobs, crashes mid-submission, rate limiting that clears and rate limiting that does not, an account refusing jobs mid-batch, repeated rejections, rejected jobs, wait timeouts, oversize and unsupported files, output naming and suffix renaming (including names that do not match and names that clash), the dry run, URL lists, API key changes between runs, and the command-line defaults, plus a run with a `--features` file that checks the job config and every extra output file.

`test_features.py` covers the per-model option rules, where each option lands in the job config, and the translation, summary, chapters and topics files.

`test_server.py` drives the web app's HTTP API with the same fake client: folder scans and pickers, folders running one after another into their own output folders, files left out of a batch, links, downloads and the ZIP, retrying a failed file, pausing while the last files finish, the model, language and option rules, Oak 1 options reaching the job, extra outputs in the ZIP, the API key never reaching disk, and batches surviving a server restart.

## Next Steps

- **[Melia Multilingual](../../basics/12-melia-multilingual/)** - Melia 1 on its own, with per-word language tags
- **[Video Captioning](../02-video-captioning/)** - SRT captions for a single video
- **[Call Center Analytics](../03-call-center-analytics/)** - Add sentiment, topics and summaries to Enhanced Batch jobs

## Troubleshooting

**"The API refused the key"**
- Check `SPEECHMATICS_API_KEY` in `python/.env`: it may be mistyped or revoked
- The account may also be unable to take jobs, for example out of credit. Check it in the portal
- The run stops on the first refusal; the manifest keeps any progress, so rerun the same command once it is fixed

**"output names would be written by more than one file"**
- Two inputs map to the same output name. Rename or move one file in each listed group, or change `--rename-suffix`. Nothing was submitted

**"files do not end in ..."**
- Those files are transcribed under their original name. If they should follow the scheme too, rename the source files and rerun; finished files are skipped

**"Stopped early"**
- The account refused new jobs, or several files in a row were rejected. The message gives the last error
- Files that were never accepted stay unsubmitted; rerun the same command once the cause is fixed. Use `--retry-failed` only for the files that were rejected

**"rate limited; pausing submissions"**
- The account is at its request or concurrent-job limit. The runner waits on its own; lower `--concurrency` if it happens often

**"submitted with a different API key"**
- Jobs in flight belong to the key that submitted them. Rerun with that key, or start a new batch with a different `--output` folder

**"Job rejected due to invalid audio"**
- The file has no usable audio track, for example a silent screen recording, or it is damaged. Check it plays with sound

**"not a Batch API input format" / "over the 1 GB upload limit"**
- Convert the file with the ffmpeg command shown, or host the file and pass its URL with `--urls`

**"still running after ...; rerun to keep waiting"**
- The job is still being processed and its ID is saved. Run the same command again later

**"could not confirm whether the job exists ... not resubmitting"**
- A submission's outcome is unknown and the job list could not be searched. Run again later; the item is not resubmitted until the search confirms there is no job

**Items marked `failed`**
- Check the `error` field in `manifest.json`, fix the cause, then rerun with `--retry-failed`. In the web app, use **Retry** on the file or **Retry all failed**

**Web app: "Python 3.11 or newer is needed"**
- Install Python from [python.org](https://www.python.org/downloads/); on Windows, tick **Add python.exe to PATH**. Then double-click the launcher again

**Web app: macOS says the launcher can't be opened**
- Right-click `Start Bulk Transcribe.command` and choose **Open** the first time. If it reports a permission error, run `chmod +x "Start Bulk Transcribe.command"` in Terminal

**Web app: "local server not answering"**
- The launcher window was closed or the server stopped. Double-click the launcher again; batches resume from where they were

**Web app: Browse folder does nothing**
- The picker opens on the computer running the server and can appear behind the browser window. If no picker can be shown at all (for example over a remote session), use **or paste a folder path**

## Resources

- [Batch API quickstart](https://docs.speechmatics.com/speech-to-text/batch/quickstart)
- [Batch input formats and fetch URL](https://docs.speechmatics.com/speech-to-text/batch/input)
- [Batch limits](https://docs.speechmatics.com/speech-to-text/batch/limits)
- [Models](https://docs.speechmatics.com/speech-to-text/models)
- [Entity Detection](https://docs.speechmatics.com/speech-to-text/features/entity-detection) and [PII Redaction](https://docs.speechmatics.com/speech-to-text/features/pii-redaction)
- [Translation](https://docs.speechmatics.com/speech-to-text/features/translation) and [summarization](https://docs.speechmatics.com/speech-to-text/batch/speech-intelligence/summarization)
- [Notifications](https://docs.speechmatics.com/speech-to-text/batch/notifications)
- [speechmatics-batch on PyPI](https://pypi.org/project/speechmatics-batch/)

---

## Feedback

Help us improve this guide:
- Found an issue? [Report it](https://github.com/speechmatics/speechmatics-academy/issues)
- Have suggestions? [Open a discussion](https://github.com/speechmatics/community/discussions/categories/academy)

---

**Time to Complete**: 15 minutes
**Difficulty**: Intermediate
**APIs used**: Batch API

[Back to Use Cases](../) | [Back to Academy](../../README.md)
