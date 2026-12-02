// Extra options per model, as the portal splits them. featurePayload() builds the JSON object
// python/features.py checks and sends.

import { LANGUAGES, isMultilingual, languageConfig } from "./languages.js";

const defaultFeatures = {
  diarization: "none", // none | speaker | channel
  speakerSensitivity: 0.5,
  preferCurrentSpeaker: false,
  channelLabels: "",
  outputLocale: "",
  entities: false,
  redaction: false,
  redactionClasses: ["pii"], // featuresOf() expands it to every PII class
  vocab: false,
  vocabText: "",
  translation: false,
  translationTargets: [],
  audioFiltering: false,
  volumeThreshold: 3.4,
  punctuation: false,
  punctuationMarks: [".", ",", "?", "!"],
  punctuationSensitivity: 0.5,
  subtitles: false,
  srtMaxLineLength: 37,
  srtMaxLines: 2,
  summary: false,
  summaryContentType: "auto",
  summaryLength: "brief",
  summaryType: "bullets",
  topics: false,
  topicsText: "",
  chapters: false,
  audioEvents: false,
  audioEventTypes: ["applause", "laughter", "music"],
  sentiment: false,
};

/** Saved settings may predate an option: fill the gaps from the defaults. */
export function featuresOf(settings) {
  const f = { ...defaultFeatures, ...(settings.features ?? {}) };
  // Older saved settings had a single "speaker labels" switch
  if (settings.speakers && !settings.features?.diarization) f.diarization = "speaker";
  f.redactionClasses = expandRedaction(f.redactionClasses ?? []);
  return f;
}

const OUTPUT_LOCALES = [
  { code: "en-GB", name: "British English", lang: "en" },
  { code: "en-US", name: "US English", lang: "en" },
  { code: "en-AU", name: "Australian English", lang: "en" },
  { code: "cmn-Hans", name: "Simplified Mandarin", lang: "cmn" },
  { code: "cmn-Hant", name: "Traditional Mandarin", lang: "cmn" },
];

// PII Redaction entity classes in the portal's three groups. [id, label, depth]: a class is the
// parent of the deeper ones after it, and redacting a parent redacts its subclasses.
const tree = (rows) => rows.map(([id, name, depth = 0]) => ({ id, name, depth }));
export const REDACTION_GROUPS = [
  {
    id: "pii", name: "Personal information (PII)", desc: "Names, contact details, addresses, dates, ID numbers",
    classes: tree([
      ["account_number", "Account number"], ["age", "Age"], ["date", "Date"], ["date_interval", "Date interval"], ["dob", "DOB"],
      ["driver_license", "Driver license"], ["duration", "Duration"], ["email_address", "Email address"], ["event", "Event"],
      ["filename", "File name"], ["gender", "Gender"], ["healthcare_number", "Healthcare number"], ["ip_address", "IP address"],
      ["language", "Language"], ["location", "Location"], ["location_address", "Address", 1], ["location_address_street", "Street address", 2],
      ["location_city", "City", 1], ["location_coordinate", "Coordinates", 1], ["location_country", "Country", 1],
      ["location_state", "State or region", 1], ["location_zip", "Postcode/ZIP", 1], ["marital_status", "Marital status"],
      ["money", "Money"], ["name", "Name"], ["name_family", "Family name", 1], ["name_given", "Given name", 1],
      ["name_medical_professional", "Medical professional name", 1], ["numerical_pii", "Numerical PII"], ["occupation", "Occupation"],
      ["organization", "Organization"], ["organization_id", "Organization ID"], ["organization_medical_facility", "Org medical facility"],
      ["origin", "Origin"], ["passport_number", "Passport number"], ["password", "Password"], ["phone_number", "Phone number"],
      ["physical_attribute", "Physical attribute"], ["political_affiliation", "Political affiliation"], ["religion", "Religion"],
      ["sexuality", "Sexuality"], ["ssn", "SSN"], ["ssn_in_aadhaar", "SSN in Aadhaar"], ["time", "Time"], ["url", "URL"],
      ["username", "Username"], ["vehicle_id", "Vehicle ID"], ["zodiac_sign", "Zodiac sign"],
    ]),
  },
  {
    id: "pci", name: "Payment card information (PCI)", desc: "Card numbers, expiry dates, CVV, bank details",
    classes: tree([["bank_account", "Bank account number"], ["credit_card", "Credit card number"], ["credit_card_expiration", "Card expiry date"],
      ["cvv", "CVV"], ["routing_number", "Routing number"]]),
  },
  {
    id: "health", name: "Health information", desc: "Conditions, medications, doses, injuries, procedures",
    classes: tree([["blood_type", "Blood type"], ["condition", "Medical condition"], ["dose", "Dose"], ["drug", "Drug"],
      ["injury", "Injury"], ["medical_process", "Medical process"], ["statistics", "Medical statistics"]]),
  },
];
export const ALL_REDACTION_CLASSES = REDACTION_GROUPS.flatMap((g) => g.classes.map((c) => c.id));

/** A class and every subclass under it. */
export function withSubclasses(group, id) {
  const i = group.classes.findIndex((c) => c.id === id);
  const out = [id];
  for (let j = i + 1; j < group.classes.length && group.classes[j].depth > group.classes[i].depth; j++) out.push(group.classes[j].id);
  return out;
}
/** The classes above a class. */
export function parentsOf(group, id) {
  const i = group.classes.findIndex((c) => c.id === id);
  const out = [];
  let depth = group.classes[i].depth;
  for (let j = i - 1; j >= 0 && depth > 0; j--) if (group.classes[j].depth < depth) { out.push(group.classes[j].id); depth = group.classes[j].depth; }
  return out;
}

/** A fully chosen group by its name, otherwise the chosen classes a chosen parent does not already cover. */
function redactionPayload(selected) {
  const chosen = new Set(selected);
  const out = [];
  for (const g of REDACTION_GROUPS) {
    if (g.classes.every((c) => chosen.has(c.id))) { out.push(g.id); continue; }
    for (const c of g.classes) if (chosen.has(c.id) && !parentsOf(g, c.id).some((p) => chosen.has(p))) out.push(c.id);
  }
  return out;
}

/** Group names (the default, and earlier saved settings) to their classes. */
const expandRedaction = (values) => [...new Set(values.flatMap((v) => REDACTION_GROUPS.find((g) => g.id === v)?.classes.map((c) => c.id) ?? [v]))]
  .filter((v) => ALL_REDACTION_CLASSES.includes(v));

// Translate to and from English
const TRANSLATION_CODES = ["bg", "ca", "cmn", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "gl", "hi", "hr", "hu", "id",
  "it", "ja", "ko", "lt", "lv", "ms", "nl", "no", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi"];
export const TRANSLATION_LANGUAGES = LANGUAGES.filter((l) => TRANSLATION_CODES.includes(l.code));
export const MAX_TRANSLATIONS = 5;
const MAX_TOPICS = 10;
export const PUNCTUATION_MARKS = [".", ",", "?", "!"];
export const AUDIO_EVENT_TYPES = ["applause", "laughter", "music"];
export const SUMMARY_CHOICES = {
  summaryContentType: [["auto", "Auto"], ["informative", "Informative"], ["conversational", "Conversational"]],
  summaryLength: [["brief", "Brief"], ["detailed", "Detailed"]],
  summaryType: [["bullets", "Bullets"], ["paragraphs", "Paragraphs"]],
};

/** Options every model takes, then the ones only Enhanced and Standard take. */
export const ALL_MODEL_KEYS = ["entities", "redaction"];
export const ENHANCED_STANDARD_KEYS = ["vocab", "translation", "audioFiltering", "punctuation", "subtitles", "summary", "topics", "chapters", "audioEvents", "sentiment"];

export const FEATURE_INFO = {
  entities: { name: "Entity Detection", desc: "Labels sensitive data, such as names, dates of birth and card numbers, with its entity class in the JSON output." },
  redaction: { name: "PII Redaction", desc: "Replaces sensitive data with its entity class, e.g. [name_given]." },
  vocab: { name: "Custom dictionary", desc: "Names and terms the model should know. One per line; add sounds-like spellings after a colon." },
  translation: { name: "Translation", desc: "Up to 5 languages, to and from English. Saved as TXT (and SRT) per language." },
  audioFiltering: { name: "Audio filtering", desc: "Skip quiet background speech below a volume level (0-100). Too high a level can drop all speech from a quiet recording, so try one file first." },
  punctuation: { name: "Punctuation", desc: "Choose which marks may appear and how readily they are added." },
  subtitles: { name: "Subtitle format", desc: "Line length and lines per caption in the SRT output." },
  summary: { name: "Summary", desc: "A summary of each recording, saved as TXT." },
  topics: { name: "Topics", desc: "Topics discussed, saved as TXT. Optionally list the topics to look for." },
  chapters: { name: "Chapters", desc: "Titled chapters with timestamps and summaries, saved as TXT." },
  audioEvents: { name: "Audio events", desc: "Marks applause, laughter and music in the JSON output." },
  sentiment: { name: "Sentiment analysis", desc: "Positive, neutral or negative per sentence, in the JSON output." },
};

/** Spoken language code for the chosen language name ("" while detecting). */
const spokenCode = (settings) => {
  const { language } = languageConfig(settings.language, settings.model);
  return language === "multi" || language === "auto" ? "" : language;
};

/** Locales that fit the spoken language (all of them while Melia 1 or Oak 1 detect it). */
export function localesFor(settings) {
  const { language } = languageConfig(settings.language, settings.model);
  if (language === "auto") return [];
  if (language === "multi") return OUTPUT_LOCALES;
  return OUTPUT_LOCALES.filter((l) => l.lang === language);
}

/** "Name: sound one, sound two" per line -> [{content, sounds_like}] plus the lines that could not be read. */
export function parseVocab(text) {
  const words = [];
  const bad = [];
  for (const line of (text ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [content, sounds = ""] = line.split(/:(.*)/s, 2);
    if (!content.trim()) { bad.push(line); continue; }
    const soundsLike = sounds.split(",").map((x) => x.trim()).filter(Boolean);
    words.push(soundsLike.length ? { content: content.trim(), sounds_like: soundsLike } : { content: content.trim() });
  }
  return { words, bad };
}

const list = (text) => (text ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** The options to send for this model, in the shape python/features.py expects. */
export function featurePayload(settings) {
  const f = featuresOf(settings);
  const out = {};
  const multilingual = isMultilingual(settings.model);
  const spoken = spokenCode(settings);
  const { language } = languageConfig(settings.language, settings.model);

  if (f.diarization !== "none") out.diarization = f.diarization;
  if (f.diarization === "speaker") {
    if (Number(f.speakerSensitivity) !== 0.5) out.speaker_sensitivity = Number(f.speakerSensitivity);
    if (f.preferCurrentSpeaker) out.prefer_current_speaker = true;
  }
  if (f.diarization === "channel" && list(f.channelLabels).length) out.channel_labels = list(f.channelLabels);
  if (f.outputLocale && localesFor(settings).some((l) => l.code === f.outputLocale)) out.output_locale = f.outputLocale;
  if (f.entities) out.entities = true;
  if (f.redaction && f.redactionClasses.length) out.redaction = redactionPayload(f.redactionClasses);
  if (multilingual) return out;

  if (language === "auto" && settings.languageHints?.length) {
    out.expected_languages = settings.languageHints.map((n) => LANGUAGES.find((l) => l.name === n)?.code).filter(Boolean);
  }
  if (f.vocab) {
    const { words } = parseVocab(f.vocabText);
    if (words.length) out.vocab = words;
  }
  if (f.translation) {
    const targets = f.translationTargets.filter((c) => c !== spoken).slice(0, MAX_TRANSLATIONS);
    if (targets.length) out.translation = targets;
  }
  if (f.audioFiltering) out.volume_threshold = Number(f.volumeThreshold);
  if (f.punctuation) out.punctuation = { permitted_marks: [...f.punctuationMarks], sensitivity: Number(f.punctuationSensitivity) };
  if (f.subtitles) out.srt = { max_line_length: Number(f.srtMaxLineLength), max_lines: Number(f.srtMaxLines) };
  if (f.summary) out.summary = { content_type: f.summaryContentType, summary_length: f.summaryLength, summary_type: f.summaryType };
  if (f.topics) out.topics = list(f.topicsText).length ? list(f.topicsText).slice(0, MAX_TOPICS) : true;
  if (f.chapters) out.chapters = true;
  if (f.audioEvents && f.audioEventTypes.length) {
    out.audio_events = f.audioEventTypes.length === AUDIO_EVENT_TYPES.length ? true : [...f.audioEventTypes];
  }
  if (f.sentiment) out.sentiment = true;
  return out;
}

/** Problems to fix before starting, as sentences. */
export function featureProblems(settings) {
  const f = featuresOf(settings);
  const problems = [];
  if (isMultilingual(settings.model)) return problems;
  if (f.vocab) {
    const { words, bad } = parseVocab(f.vocabText);
    if (!words.length) problems.push("Custom dictionary is on but has no words.");
    if (bad.length) problems.push(`Custom dictionary lines need a word before the colon: ${bad.join(", ")}`);
  }
  if (f.translation && !f.translationTargets.filter((c) => c !== spokenCode(settings)).length) {
    problems.push("Translation is on but has no target language.");
  }
  if (f.redaction && !f.redactionClasses.length) problems.push("PII Redaction is on but nothing is chosen to redact.");
  if (f.topics && list(f.topicsText).length > MAX_TOPICS) problems.push(`Topics takes up to ${MAX_TOPICS} topics.`);
  if (f.audioEvents && !f.audioEventTypes.length) problems.push("Audio events is on but no event type is chosen.");
  return problems;
}

/** Short names of the options in use, for the review step and the batch header. */
export function featureNames(payload) {
  const names = [];
  if (payload.diarization) names.push(payload.diarization === "channel" ? "Channel diarization" : "Speaker diarization");
  if (payload.output_locale) names.push(`Output locale ${payload.output_locale}`);
  if (payload.expected_languages) names.push(`Expected languages (${payload.expected_languages.join(", ")})`);
  if (payload.entities) names.push("Entity Detection");
  if (payload.redaction) {
    const groups = payload.redaction.filter((v) => REDACTION_GROUPS.some((g) => g.id === v));
    const what = groups.length === payload.redaction.length ? groups.map((g) => g.toUpperCase()).join(", ") : `${redactedCount(payload.redaction)} of ${ALL_REDACTION_CLASSES.length} types`;
    names.push(`PII Redaction (${what})`);
  }
  if (payload.vocab) names.push(`Custom dictionary (${payload.vocab.length})`);
  if (payload.translation) names.push(`Translation (${payload.translation.join(", ")})`);
  if (payload.volume_threshold !== undefined) names.push(`Audio filtering ${payload.volume_threshold}`);
  if (payload.punctuation) names.push("Punctuation");
  if (payload.srt) names.push(`Subtitle format ${payload.srt.max_line_length}×${payload.srt.max_lines}`);
  if (payload.summary) names.push("Summary");
  if (payload.topics) names.push("Topics");
  if (payload.chapters) names.push("Chapters");
  if (payload.audio_events) names.push("Audio events");
  if (payload.sentiment) names.push("Sentiment analysis");
  return names;
}

/** Options whose results live only in the JSON transcript, so JSON is saved with them. */
export const needsJson = (payload) => Boolean(payload.entities || payload.audio_events || payload.sentiment);

/** How many of the 60 entity classes a redaction list covers. */
function redactedCount(values) {
  const covered = new Set();
  for (const v of values) {
    const group = REDACTION_GROUPS.find((g) => g.id === v);
    if (group) { group.classes.forEach((c) => covered.add(c.id)); continue; }
    const owner = REDACTION_GROUPS.find((g) => g.classes.some((c) => c.id === v));
    if (owner) withSubclasses(owner, v).forEach((id) => covered.add(id));
  }
  return covered.size;
}
