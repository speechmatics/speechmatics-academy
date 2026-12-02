"""
Extra options: which model accepts each one, the job config it adds, and the files it produces.

The web page and --features FILE pass the same JSON object, for example:

    {"output_locale": "en-US", "diarization": "speaker", "entities": true, "redaction": ["pii"],
     "translation": ["es", "de"], "summary": {"summary_length": "brief"}, "chapters": true}
"""

from __future__ import annotations

import dataclasses
from typing import Any, Optional

from speechmatics.batch import (
    AudioFilteringConfig,
    AutoChaptersConfig,
    OutputConfig,
    SentimentAnalysisConfig,
    SummarizationConfig,
    TopicDetectionConfig,
    TranscriptionConfig,
    TranslationConfig,
)
from speechmatics.batch import _models as sdk_models

# speechmatics-batch 1.2.0 does not export these two from the package root
from speechmatics.batch._models import AudioEventsConfig, LanguageIdentificationConfig

MULTILINGUAL_MODELS = ("melia-1", "oak-1")  # language "multi", fewer options

# Accepted by every model
ALL_MODELS = (
    "output_locale",
    "diarization",
    "speaker_sensitivity",
    "prefer_current_speaker",
    "channel_labels",
    "entities",
    "redaction",
)
# Enhanced and Standard only
ENHANCED_STANDARD_ONLY = (
    "expected_languages",
    "vocab",
    "translation",
    "volume_threshold",
    "punctuation",
    "srt",
    "summary",
    "topics",
    "chapters",
    "audio_events",
    "sentiment",
)
LABELS = {
    "output_locale": "Output locale",
    "diarization": "Diarization",
    "speaker_sensitivity": "Speaker sensitivity",
    "prefer_current_speaker": "Prefer current speaker",
    "channel_labels": "Channel labels",
    "entities": "Entity Detection",
    "redaction": "PII Redaction",
    "expected_languages": "Expected languages",
    "vocab": "Custom dictionary",
    "translation": "Translation",
    "volume_threshold": "Audio filtering",
    "punctuation": "Punctuation",
    "srt": "Subtitle format",
    "summary": "Summary",
    "topics": "Topics",
    "chapters": "Chapters",
    "audio_events": "Audio events",
    "sentiment": "Sentiment analysis",
}

OUTPUT_LOCALES = ("en-GB", "en-US", "en-AU", "cmn-Hans", "cmn-Hant")
REDACTION_GROUPS = (
    "pii",
    "pci",
    "health",
    "gdpr",
    "gdpr_sensitive",
    "hipaa_safe_harbor",
    "cpra",
    "quebec_privacy_act",
    "appi",
    "appi_sensitive",
)
# The 60 entity classes (PII 48, PCI 5, health 7)
ENTITY_CLASSES = (
    "account_number", "age", "date", "date_interval", "dob", "driver_license", "duration", "email_address", "event",
    "filename", "gender", "healthcare_number", "ip_address", "language", "location", "location_address",
    "location_address_street", "location_city", "location_coordinate", "location_country", "location_state",
    "location_zip", "marital_status", "money", "name", "name_family", "name_given", "name_medical_professional",
    "numerical_pii", "occupation", "organization", "organization_id", "organization_medical_facility", "origin",
    "passport_number", "password", "phone_number", "physical_attribute", "political_affiliation", "religion",
    "sexuality", "ssn", "ssn_in_aadhaar", "time", "url", "username", "vehicle_id", "zodiac_sign",
    "bank_account", "credit_card", "credit_card_expiration", "cvv", "routing_number",
    "blood_type", "condition", "dose", "drug", "injury", "medical_process", "statistics",
)  # fmt: skip
# Languages that translate to and from English (Batch and Realtime)
TRANSLATION_LANGUAGES = (
    "bg", "ca", "cmn", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "gl", "hi", "hr", "hu", "id",
    "it", "ja", "ko", "lt", "lv", "ms", "nl", "no", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi",
)  # fmt: skip
PUNCTUATION_MARKS = (".", ",", "?", "!")
AUDIO_EVENT_TYPES = ("applause", "laughter", "music")
SUMMARY_CHOICES = {
    "content_type": ("auto", "informative", "conversational"),
    "summary_length": ("brief", "detailed"),
    "summary_type": ("paragraphs", "bullets"),
}
MAX_TRANSLATIONS = 5
MAX_TOPICS = 10
MAX_VOCAB = 1000
# Results that only exist in the JSON transcript, so JSON is always saved with them
JSON_ONLY = ("entities", "audio_events", "sentiment")


@dataclasses.dataclass
class FullTranscriptionConfig(TranscriptionConfig):
    """TranscriptionConfig plus the Entity Detection and PII Redaction fields speechmatics-batch 1.2.0 lacks."""

    entities_config: Optional[dict[str, Any]] = None
    enable_redaction: Optional[bool] = None
    redaction_config: Optional[dict[str, Any]] = None


# The SDK parses each job's config when it reads job status and fails on fields it lacks, so without
# this, jobs sent with PII Redaction could not be polled or found again
sdk_models.TranscriptionConfig = FullTranscriptionConfig


def is_multilingual(model: str) -> bool:
    return model in MULTILINGUAL_MODELS


def active(features: dict[str, Any]) -> dict[str, Any]:
    """The options that are on: false, empty strings and empty lists are off; {"summary": {}} is on."""
    return {
        key: value
        for key, value in (features or {}).items()
        if value is not None and value is not False and value not in ("", [])
    }


def check(model: str, language: str, features: dict[str, Any]) -> list[str]:
    """Every reason these options cannot be sent with this model and language, as readable sentences."""
    problems: list[str] = []
    chosen = active(features)
    unknown = sorted(set(chosen) - set(ALL_MODELS) - set(ENHANCED_STANDARD_ONLY))
    if unknown:
        problems.append(f"Unknown options: {', '.join(unknown)}.")
    if is_multilingual(model):
        blocked = [LABELS[key] for key in ENHANCED_STANDARD_ONLY if key in chosen]
        if blocked:
            problems.append(f"{', '.join(blocked)} need the Enhanced or Standard model.")

    locale = chosen.get("output_locale")
    if locale:
        if locale not in OUTPUT_LOCALES:
            problems.append(f"Output locale must be one of {', '.join(OUTPUT_LOCALES)}.")
        elif language == "auto":
            problems.append("Output locale needs a specific language, not auto-detect.")
        elif language not in ("multi", locale.split("-")[0]):
            problems.append(f"Output locale {locale} does not match language {language}.")

    mode = chosen.get("diarization", "none")
    if mode not in ("none", "speaker", "channel"):
        problems.append("Diarization must be none, speaker or channel.")
    if "speaker_sensitivity" in chosen:
        if mode != "speaker":
            problems.append("Speaker sensitivity needs speaker diarization.")
        if not _number_between(chosen["speaker_sensitivity"], 0, 1):
            problems.append("Speaker sensitivity must be between 0 and 1.")
    if "prefer_current_speaker" in chosen and mode != "speaker":
        problems.append("Prefer current speaker needs speaker diarization.")
    if "channel_labels" in chosen:
        if mode != "channel":
            problems.append("Channel labels need channel diarization.")
        if not _strings(chosen["channel_labels"]):
            problems.append("Channel labels must be a list of names.")

    if "redaction" in chosen:
        if not _strings(chosen["redaction"]):
            problems.append("PII Redaction takes a list of entity classes or groups, e.g. pii or gdpr.")
        else:
            unknown_classes = sorted(set(chosen["redaction"]) - set(REDACTION_GROUPS) - set(ENTITY_CLASSES))
            if unknown_classes:
                problems.append(f"PII Redaction does not know {', '.join(unknown_classes)}.")

    if "expected_languages" in chosen:
        if language != "auto":
            problems.append("Expected languages only apply when the language is auto-detected.")
        if not _strings(chosen["expected_languages"]):
            problems.append("Expected languages must be a list of language codes.")

    vocab = chosen.get("vocab")
    if vocab is not None:
        if not isinstance(vocab, list) or len(vocab) > MAX_VOCAB:
            problems.append(f"Custom dictionary takes up to {MAX_VOCAB} words.")
        elif not all(_vocab_entry(entry) for entry in vocab):
            problems.append('Each custom dictionary entry needs "content", and "sounds_like" must be a list of words.')

    targets = chosen.get("translation")
    if targets is not None:
        if not _strings(targets) or len(targets) > MAX_TRANSLATIONS:
            problems.append(f"Translation takes 1 to {MAX_TRANSLATIONS} target languages.")
        elif set(targets) - set(TRANSLATION_LANGUAGES):
            problems.append(
                f"Translation does not support {', '.join(sorted(set(targets) - set(TRANSLATION_LANGUAGES)))}."
            )
        elif language in targets:
            problems.append("Translation targets must differ from the spoken language.")

    if "volume_threshold" in chosen and not _number_between(chosen["volume_threshold"], 0, 100):
        problems.append("Audio filtering volume must be between 0 and 100.")

    punctuation = chosen.get("punctuation")
    if punctuation is not None:
        marks = punctuation.get("permitted_marks") if isinstance(punctuation, dict) else None
        sensitivity = punctuation.get("sensitivity") if isinstance(punctuation, dict) else None
        if not isinstance(punctuation, dict) or set(punctuation) - {"permitted_marks", "sensitivity"}:
            problems.append("Punctuation takes permitted_marks and sensitivity.")
        elif marks is not None and (not isinstance(marks, list) or set(marks) - set(PUNCTUATION_MARKS)):
            problems.append(f"Permitted punctuation marks are some of {' '.join(PUNCTUATION_MARKS)}.")
        elif sensitivity is not None and not _number_between(sensitivity, 0, 1):
            problems.append("Punctuation sensitivity must be between 0 and 1.")

    srt = chosen.get("srt")
    if srt is not None:
        if not isinstance(srt, dict) or set(srt) - {"max_line_length", "max_lines"}:
            problems.append("Subtitle format takes max_line_length and max_lines.")
        elif not _whole_between(srt.get("max_line_length", 37), 10, 200) or not _whole_between(
            srt.get("max_lines", 2), 1, 10
        ):
            problems.append("Subtitle lines must be 10 to 200 characters, 1 to 10 lines per subtitle.")

    summary = chosen.get("summary")
    if summary is not None:
        if not isinstance(summary, dict):
            problems.append("Summary takes content_type, summary_length and summary_type.")
        else:
            for key, value in summary.items():
                if value not in SUMMARY_CHOICES.get(key, ()):
                    problems.append(f"Summary {key} {value!r} is not valid.")

    topics = chosen.get("topics")
    if topics is not None and topics is not True:
        if not _strings(topics) or len(topics) > MAX_TOPICS:
            problems.append(f"Topics takes true (detect any) or up to {MAX_TOPICS} topics to look for.")

    events = chosen.get("audio_events")
    if events is not None and events is not True:
        if not _strings(events) or set(events) - set(AUDIO_EVENT_TYPES):
            problems.append(f"Audio events takes true (all) or some of {', '.join(AUDIO_EVENT_TYPES)}.")
    return problems


def transcription_config(
    *,
    language: str,
    model: Any,
    diarization: bool,
    language_hints: Optional[list[str]],
    domain: Optional[str],
    features: dict[str, Any],
) -> TranscriptionConfig:
    """The job's transcription_config, with the options that belong inside it."""
    chosen = active(features)
    mode = chosen.get("diarization") or ("speaker" if diarization else None)
    speaker = {}
    if mode == "speaker":
        if "speaker_sensitivity" in chosen:
            speaker["speaker_sensitivity"] = float(chosen["speaker_sensitivity"])
        if chosen.get("prefer_current_speaker"):
            speaker["prefer_current_speaker"] = True
    entities = bool(chosen.get("entities"))
    redaction = chosen.get("redaction")
    punctuation = chosen.get("punctuation")
    return FullTranscriptionConfig(
        language=language,
        model=model,
        output_locale=chosen.get("output_locale"),
        diarization=mode if mode and mode != "none" else None,
        speaker_diarization_config=speaker or None,
        channel_diarization_labels=chosen.get("channel_labels") if mode == "channel" else None,
        language_hints=language_hints or None,
        domain=domain,
        additional_vocab=[_vocab(entry) for entry in chosen["vocab"]] if chosen.get("vocab") else None,
        punctuation_overrides={key: value for key, value in punctuation.items() if value is not None}
        if punctuation
        else None,
        audio_filtering_config=AudioFilteringConfig(volume_threshold=float(chosen["volume_threshold"]))
        if "volume_threshold" in chosen
        else None,
        # Entity Detection; enable_entities alone would give smart formatting entities instead
        enable_entities=True if entities else None,
        entities_config={"detect_advanced_entities": True} if entities else None,
        enable_redaction=True if redaction else None,
        redaction_config={"entity_classes": list(redaction)} if redaction else None,
    )


def job_extras(language: str, features: dict[str, Any]) -> dict[str, Any]:
    """The JobConfig fields the options add outside transcription_config."""
    chosen = active(features)
    extras: dict[str, Any] = {}
    if chosen.get("expected_languages") and language == "auto":
        extras["language_identification_config"] = LanguageIdentificationConfig(
            expected_languages=list(chosen["expected_languages"])
        )
    if chosen.get("translation"):
        extras["translation_config"] = TranslationConfig(target_languages=list(chosen["translation"]))
    if "srt" in chosen:
        extras["output_config"] = OutputConfig(srt_overrides=dict(chosen["srt"]))
    if "summary" in chosen:
        extras["summarization_config"] = SummarizationConfig(**chosen["summary"])
    if chosen.get("topics"):
        topics = chosen["topics"]
        extras["topic_detection_config"] = TopicDetectionConfig(topics=list(topics) if topics is not True else None)
    if chosen.get("chapters"):
        extras["auto_chapters_config"] = AutoChaptersConfig()
    if chosen.get("audio_events"):
        events = chosen["audio_events"]
        extras["audio_events_config"] = AudioEventsConfig(types=list(events) if events is not True else None)
    if chosen.get("sentiment"):
        extras["sentiment_analysis_config"] = SentimentAnalysisConfig()
    return extras


def needs_json(features: dict[str, Any]) -> bool:
    chosen = active(features)
    return any(key in chosen for key in JSON_ONLY)


PROPER_NAMES = ("entities", "redaction")  # Entity Detection and PII Redaction keep their capitals


def describe(features: dict[str, Any]) -> str:
    """The options in use, for the run banner and the batch page."""
    parts = []
    for key, value in active(features).items():
        if key in ("speaker_sensitivity", "prefer_current_speaker", "channel_labels") or value == "none":
            continue  # Diarization details are not repeated
        label = LABELS.get(key, key) if key in PROPER_NAMES else LABELS.get(key, key).lower()
        if key == "diarization":
            label = f"{value} diarization"
        elif isinstance(value, list) and key != "vocab":
            label += f" ({len(value)} classes and groups)" if len(value) > 4 else f" ({', '.join(value)})"
        elif key == "output_locale":
            label += f" {value}"
        parts.append(label)
    return ", ".join(parts)


# --- Extra output files ---------------------------------------------------------------


def extra_outputs(transcript: dict[str, Any], name: str, formats: list[str]) -> dict[str, str]:
    """Files for results TXT and SRT leave out (translations, summary, chapters, topics), by relative path."""
    files: dict[str, str] = {}
    for language, segments in (transcript.get("translations") or {}).items():
        files[f"translations/{language}/{name}.txt"] = _segments_text(segments)
        if "srt" in formats:
            files[f"translations/{language}/{name}.srt"] = _segments_srt(segments)
    summary = (transcript.get("summary") or {}).get("content")
    if summary:
        files[f"summary/{name}.txt"] = summary.strip() + "\n"
    chapters = transcript.get("chapters") or []
    if chapters:
        blocks = []
        for chapter in chapters:
            span = f"{_clock(chapter.get('start_time', 0))} - {_clock(chapter.get('end_time', 0))}"
            blocks.append(f"{span}  {chapter.get('title', '').strip()}\n{chapter.get('summary', '').strip()}".rstrip())
        files[f"chapters/{name}.txt"] = "\n\n".join(blocks) + "\n"
    overall = ((transcript.get("topics") or {}).get("summary") or {}).get("overall") or {}
    found = {topic: count for topic, count in overall.items() if count}  # The API also lists topics not found
    if found:
        ranked = sorted(found.items(), key=lambda pair: -pair[1])
        files[f"topics/{name}.txt"] = "".join(f"{topic}: {count}\n" for topic, count in ranked)
    return files


def feature_errors(transcript: dict[str, Any]) -> list[str]:
    """Options the API could not apply to this file, from metadata.*_errors."""
    errors = []
    for key, value in (transcript.get("metadata") or {}).items():
        if key.endswith("_errors") and value:
            feature = key.removesuffix("_errors").replace("_", " ")
            for error in value if isinstance(value, list) else [value]:
                message = error.get("message") or error.get("type") if isinstance(error, dict) else error
                errors.append(f"{feature}: {message}")
    return errors


def _segments_text(segments: list[dict[str, Any]]) -> str:
    lines = []
    for segment in segments:
        speaker = segment.get("speaker")
        content = segment.get("content", "").strip()
        lines.append(f"{speaker}: {content}" if speaker and speaker != "UU" else content)
    return "\n".join(lines) + "\n"


def _segments_srt(segments: list[dict[str, Any]]) -> str:
    cues = []
    for number, segment in enumerate(segments, start=1):
        start = _clock(segment.get("start_time", 0), srt=True)
        end = _clock(segment.get("end_time", 0), srt=True)
        cues.append(f"{number}\n{start} --> {end}\n{segment.get('content', '').strip()}\n")
    return "\n".join(cues)


def _clock(seconds: float, srt: bool = False) -> str:
    millis = round(float(seconds) * 1000)
    hours, rest = divmod(millis, 3_600_000)
    minutes, rest = divmod(rest, 60_000)
    secs, millis = divmod(rest, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}" if srt else f"{hours:02d}:{minutes:02d}:{secs:02d}"


def _vocab(entry: dict[str, Any]) -> dict[str, Any]:
    word = {"content": entry["content"].strip()}
    sounds = [sound.strip() for sound in entry.get("sounds_like") or [] if sound.strip()]
    if sounds:
        word["sounds_like"] = sounds
    return word


def _vocab_entry(entry: Any) -> bool:
    if not isinstance(entry, dict) or not isinstance(entry.get("content"), str) or not entry["content"].strip():
        return False
    sounds = entry.get("sounds_like")
    return sounds is None or _strings(sounds, allow_empty=True)


def _strings(value: Any, allow_empty: bool = False) -> bool:
    return isinstance(value, list) and (allow_empty or bool(value)) and all(isinstance(v, str) and v for v in value)


def _number_between(value: Any, low: float, high: float) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and low <= value <= high


def _whole_between(value: Any, low: int, high: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high
