"""Offline tests for the optional features: per-model rules, the config they send, and the files they write."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import features  # noqa: E402

from speechmatics.batch import JobConfig, JobType, Model  # noqa: E402


def job(model="enhanced", language="en", **chosen):
    """The job config dict the API would receive for these options."""
    config = JobConfig(
        type=JobType.TRANSCRIPTION,
        transcription_config=features.transcription_config(
            language=language, model=Model(model), diarization=False, language_hints=None, domain=None, features=chosen
        ),
        **features.job_extras(language, chosen),
    )
    return config.to_dict()


class RuleTests(unittest.TestCase):
    def test_melia_and_oak_take_the_common_options(self):
        chosen = {"output_locale": "en-US", "diarization": "speaker", "entities": True, "redaction": ["pii"]}
        for model in ("melia-1", "oak-1"):
            self.assertEqual(features.check(model, "multi", chosen), [])

    def test_melia_and_oak_refuse_enhanced_standard_options(self):
        problems = features.check("oak-1", "en", {"translation": ["es"], "chapters": True, "vocab": [{"content": "x"}]})
        self.assertEqual(problems, ["Custom dictionary, Translation, Chapters need the Enhanced or Standard model."])

    def test_options_that_are_off_are_ignored(self):
        self.assertEqual(
            features.check("melia-1", "multi", {"chapters": False, "translation": [], "summary": None}), []
        )

    def test_unknown_options_are_named(self):
        self.assertEqual(features.check("enhanced", "en", {"max_speakers": 3}), ["Unknown options: max_speakers."])

    def test_output_locale_must_fit_the_language(self):
        self.assertEqual(features.check("enhanced", "en", {"output_locale": "en-GB"}), [])
        self.assertIn("does not match", features.check("enhanced", "es", {"output_locale": "en-GB"})[0])
        self.assertIn("not auto-detect", features.check("enhanced", "auto", {"output_locale": "en-GB"})[0])
        self.assertIn("must be one of", features.check("enhanced", "en", {"output_locale": "en-CA"})[0])

    def test_diarization_details_need_the_matching_mode(self):
        self.assertTrue(features.check("enhanced", "en", {"speaker_sensitivity": 0.7}))
        self.assertTrue(features.check("enhanced", "en", {"diarization": "speaker", "channel_labels": ["A"]}))
        self.assertTrue(features.check("enhanced", "en", {"diarization": "speaker", "speaker_sensitivity": 1.5}))
        self.assertEqual(features.check("enhanced", "en", {"diarization": "channel", "channel_labels": ["A", "B"]}), [])

    def test_translation_limits(self):
        self.assertTrue(features.check("enhanced", "en", {"translation": ["es", "de", "fr", "it", "pt", "nl"]}))
        self.assertTrue(features.check("enhanced", "en", {"translation": ["xx"]}))
        self.assertTrue(features.check("enhanced", "en", {"translation": ["en"]}))
        self.assertEqual(features.check("enhanced", "es", {"translation": ["en"]}), [])

    def test_expected_languages_only_with_auto(self):
        self.assertEqual(features.check("enhanced", "auto", {"expected_languages": ["en", "es"]}), [])
        self.assertTrue(features.check("enhanced", "en", {"expected_languages": ["en", "es"]}))

    def test_redaction_takes_groups_and_the_60_entity_classes(self):
        self.assertEqual(len(features.ENTITY_CLASSES), 60)
        everything = list(features.REDACTION_GROUPS) + list(features.ENTITY_CLASSES)
        self.assertEqual(features.check("melia-1", "multi", {"redaction": everything}), [])
        self.assertEqual(features.check("enhanced", "en", {"redaction": ["pci", "name_given"]}), [])
        self.assertEqual(
            features.check("enhanced", "en", {"redaction": ["pii", "credit_card_number"]}),
            ["PII Redaction does not know credit_card_number."],
        )

    def test_value_ranges(self):
        bad = [
            {"volume_threshold": 101},
            {"punctuation": {"permitted_marks": [";"]}},
            {"punctuation": {"sensitivity": 2}},
            {"srt": {"max_line_length": 5}},
            {"summary": {"summary_length": "long"}},
            {"topics": ["t"] * 11},
            {"audio_events": ["cheering"]},
            {"vocab": [{"content": ""}]},
            {"redaction": "pii"},
        ]
        for chosen in bad:
            self.assertTrue(features.check("enhanced", "en", chosen), chosen)


class ConfigTests(unittest.TestCase):
    def test_every_enhanced_standard_option_lands_where_the_api_expects_it(self):
        config = job(
            diarization="speaker",
            speaker_sensitivity=0.7,
            prefer_current_speaker=True,
            output_locale="en-US",
            vocab=[{"content": "Speechmatics"}, {"content": "Gnocchi", "sounds_like": ["nyohki", " "]}],
            volume_threshold=3.4,
            punctuation={"permitted_marks": [".", "?"], "sensitivity": 0.4},
            translation=["es", "de"],
            srt={"max_line_length": 42, "max_lines": 1},
            summary={"summary_length": "brief", "summary_type": "bullets"},
            topics=["pricing"],
            chapters=True,
            audio_events=["music"],
            sentiment=True,
        )
        transcription = config["transcription_config"]
        self.assertEqual(transcription["diarization"], "speaker")
        self.assertEqual(
            transcription["speaker_diarization_config"], {"speaker_sensitivity": 0.7, "prefer_current_speaker": True}
        )
        self.assertEqual(transcription["output_locale"], "en-US")
        self.assertEqual(
            transcription["additional_vocab"],
            [{"content": "Speechmatics"}, {"content": "Gnocchi", "sounds_like": ["nyohki"]}],
        )
        self.assertEqual(transcription["audio_filtering_config"], {"volume_threshold": 3.4})
        self.assertEqual(transcription["punctuation_overrides"], {"permitted_marks": [".", "?"], "sensitivity": 0.4})
        self.assertEqual(config["translation_config"], {"target_languages": ["es", "de"]})
        self.assertEqual(config["output_config"], {"srt_overrides": {"max_line_length": 42, "max_lines": 1}})
        self.assertEqual(config["summarization_config"], {"summary_length": "brief", "summary_type": "bullets"})
        self.assertEqual(config["topic_detection_config"], {"topics": ["pricing"]})
        self.assertIn("auto_chapters_config", config)
        self.assertEqual(config["audio_events_config"], {"types": ["music"]})
        self.assertIn("sentiment_analysis_config", config)

    def test_nothing_extra_is_sent_without_options(self):
        config = job()
        self.assertEqual(set(config), {"type", "transcription_config"})
        self.assertEqual(set(config["transcription_config"]), {"language", "model"})

    def test_an_empty_summary_object_asks_for_the_default_summary(self):
        self.assertEqual(job(summary={})["summarization_config"], {})

    def test_all_topics_and_all_audio_events_send_no_list(self):
        config = job(topics=True, audio_events=True)
        self.assertEqual((config["topic_detection_config"], config["audio_events_config"]), ({}, {}))

    def test_entity_detection_always_uses_detect_advanced_entities(self):
        # enable_entities alone would return smart formatting entities, a different feature
        for model, language in (("oak-1", "multi"), ("enhanced", "en")):
            config = job(model, language, entities=True)["transcription_config"]
            self.assertEqual(
                (config["enable_entities"], config["entities_config"]), (True, {"detect_advanced_entities": True})
            )

    def test_pii_redaction_sends_its_classes(self):
        config = job(redaction=["pii", "pci"])["transcription_config"]
        self.assertEqual(config["enable_redaction"], True)
        self.assertEqual(config["redaction_config"], {"entity_classes": ["pii", "pci"]})
        self.assertNotIn("enable_entities", config)  # PII Redaction works without Entity Detection

    def test_expected_languages_go_to_language_identification(self):
        config = job(language="auto", expected_languages=["en", "es"])
        self.assertEqual(config["language_identification_config"], {"expected_languages": ["en", "es"]})

    def test_old_speaker_switch_still_turns_on_speaker_diarization(self):
        config = features.transcription_config(
            language="en", model=Model("enhanced"), diarization=True, language_hints=None, domain=None, features={}
        )
        self.assertEqual(config.to_dict()["diarization"], "speaker")


class ReadBackTests(unittest.TestCase):
    def test_job_status_with_redaction_can_still_be_read(self):
        # Without the patch the SDK cannot parse job status for jobs sent with these fields,
        # so wait_for_completion and the lost-response lookup fail for them.
        from speechmatics.batch._models import JobDetails

        sent = job("oak-1", "multi", entities=True, redaction=["pii"])
        details = JobDetails.from_dict(
            {"id": "j", "created_at": "2026-12-01T00:00:00Z", "data_name": "a.wav", "status": "running", "config": sent}
        )
        self.assertEqual(details.config.transcription_config.redaction_config, {"entity_classes": ["pii"]})


class OutputTests(unittest.TestCase):
    RAW = {
        "translations": {
            "es": [
                {"start_time": 0.78, "end_time": 2.58, "content": "Bienvenidos.", "speaker": "S1"},
                {"start_time": 3.0, "end_time": 3661.5, "content": "Hasta luego.", "speaker": "S2"},
            ]
        },
        "summary": {"content": "A short talk.\n"},
        "chapters": [{"title": "Intro", "summary": "Hello.", "start_time": 0, "end_time": 75.2}],
        "topics": {"summary": {"overall": {"support": 1, "pricing": 3, "travel": 0}}},
        "metadata": {"summarization_errors": [{"type": "unsupported_language", "message": "Too short"}]},
    }

    def test_translations_summary_chapters_and_topics_get_their_own_files(self):
        files = features.extra_outputs(self.RAW, "episode-01", ["srt", "txt"])
        self.assertEqual(files["translations/es/episode-01.txt"], "S1: Bienvenidos.\nS2: Hasta luego.\n")
        self.assertIn("2\n00:00:03,000 --> 01:01:01,500\nHasta luego.\n", files["translations/es/episode-01.srt"])
        self.assertEqual(files["summary/episode-01.txt"], "A short talk.\n")
        self.assertEqual(files["chapters/episode-01.txt"], "00:00:00 - 00:01:15  Intro\nHello.\n")
        self.assertEqual(files["topics/episode-01.txt"], "pricing: 3\nsupport: 1\n")

    def test_translated_subtitles_only_when_srt_is_chosen(self):
        files = features.extra_outputs(self.RAW, "x", ["txt"])
        self.assertIn("translations/es/x.txt", files)
        self.assertNotIn("translations/es/x.srt", files)

    def test_no_extra_files_for_a_plain_transcript(self):
        self.assertEqual(features.extra_outputs({"results": []}, "x", ["srt"]), {})

    def test_feature_errors_are_reported(self):
        self.assertEqual(features.feature_errors(self.RAW), ["summarization: Too short"])

    def test_json_is_needed_for_options_that_only_live_there(self):
        self.assertTrue(features.needs_json({"entities": True}))
        self.assertFalse(features.needs_json({"summary": {}, "chapters": True, "entities": False}))


if __name__ == "__main__":
    unittest.main()
