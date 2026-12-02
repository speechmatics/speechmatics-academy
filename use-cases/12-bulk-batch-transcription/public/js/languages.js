// Languages and models offered in the settings step.

export const LANGUAGES = [
  ["Arabic", "ar"], ["Bashkir", "ba"], ["Basque", "eu"], ["Belarusian", "be"], ["Bengali", "bn"], ["Bulgarian", "bg"],
  ["Cantonese", "yue"], ["Catalan", "ca"], ["Croatian", "hr"], ["Czech", "cs"], ["Danish", "da"], ["Dutch", "nl"],
  ["English", "en"], ["Esperanto", "eo"], ["Estonian", "et"], ["Finnish", "fi"], ["French", "fr"], ["Galician", "gl"],
  ["German", "de"], ["Greek", "el"], ["Hebrew", "he"], ["Hindi", "hi"], ["Hungarian", "hu"], ["Indonesian", "id"],
  ["Interlingua", "ia"], ["Irish", "ga"], ["Italian", "it"], ["Japanese", "ja"], ["Korean", "ko"], ["Latvian", "lv"],
  ["Lithuanian", "lt"], ["Malay", "ms"], ["Maltese", "mt"], ["Mandarin", "cmn"], ["Marathi", "mr"], ["Mongolian", "mn"],
  ["Norwegian", "no"], ["Persian", "fa"], ["Polish", "pl"], ["Portuguese", "pt"], ["Romanian", "ro"], ["Russian", "ru"],
  ["Slovakian", "sk"], ["Slovenian", "sl"], ["Spanish", "es"], ["Swahili", "sw"], ["Swedish", "sv"], ["Tamil", "ta"],
  ["Thai", "th"], ["Turkish", "tr"], ["Ukrainian", "uk"], ["Urdu", "ur"], ["Uyghur", "ug"], ["Vietnamese", "vi"], ["Welsh", "cy"],
].map(([name, code]) => ({ name, code })).sort((a, b) => a.name.localeCompare(b.name));

/** Bilingual packs: Enhanced and Standard only (Melia 1 and Oak 1 do not accept pack codes). */
export const PACKS = [
  { name: "Arabic & English", code: "ar_en" },
  { name: "Malay & English", code: "en_ms" },
  { name: "Mandarin & English", code: "cmn_en" },
  { name: "Mandarin, Malay, Tamil & English", code: "cmn_en_ms_ta" },
  { name: "Spanish & English", code: "es", domain: "bilingual-en" },
  { name: "Tamil & English", code: "en_ta" },
  { name: "Tagalog (Filipino) & English", code: "tl" },
];

export const AUTO = "Detect automatically";
export const DEFAULT_LANGUAGE = "English";

export const MODELS = [
  { id: "melia-1", name: "Melia 1", multilingual: true, desc: "Multilingual: transcribes every language in the audio." },
  { id: "oak-1", name: "Oak 1", multilingual: true, desc: "Multilingual, tuned for healthcare audio. The same options as Melia 1." },
  { id: "enhanced", name: "Enhanced", desc: "Highest accuracy for one language, with every extra option." },
  { id: "standard", name: "Standard", desc: "Faster turnaround and lower cost, with every extra option." },
];
export const modelName = (id) => MODELS.find((m) => m.id === id)?.name ?? id;
/** Melia 1 and Oak 1: language "multi", language hints, no bilingual packs, fewer extra options. */
export const isMultilingual = (id) => Boolean(MODELS.find((m) => m.id === id)?.multilingual);

const find = (name) => LANGUAGES.find((l) => l.name === name) ?? PACKS.find((l) => l.name === name);

/** transcription_config language: "multi" on Melia 1 and Oak 1, "auto" on Enhanced and Standard when detecting. */
export function languageConfig(name, model) {
  if (name === AUTO) return { language: isMultilingual(model) ? "multi" : "auto" };
  const e = find(name);
  if (!e) return { language: "en" };
  return e.domain ? { language: e.code, domain: e.domain } : { language: e.code };
}
export const languageCode = (name) => LANGUAGES.find((l) => l.name === name)?.code ?? "en";

export function languageValid(model, language) {
  if (language === AUTO) return true;
  if (LANGUAGES.some((l) => l.name === language)) return true;
  return !isMultilingual(model) && PACKS.some((p) => p.name === language);
}
