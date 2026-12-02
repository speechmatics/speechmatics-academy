// Step 2 "Settings" (also used as "Transcription defaults" on the Settings page).
import { html, cx } from "../dom.js";
import { handlers, ui } from "../events.js";
import { ic, toggle } from "../components.js";
import { actions, getState } from "../store.js";
import { outputName } from "../format.js";
import { totalHours } from "../estimate.js";
import { fmtMoney, pricing, rateFor } from "../prefs.js";
import { AUTO, DEFAULT_LANGUAGE, LANGUAGES, MODELS, PACKS, isMultilingual, languageCode, languageValid, modelName } from "../languages.js";
import {
  ALL_MODEL_KEYS, ALL_REDACTION_CLASSES, AUDIO_EVENT_TYPES, ENHANCED_STANDARD_KEYS, FEATURE_INFO, MAX_TRANSLATIONS,
  PUNCTUATION_MARKS, REDACTION_GROUPS, SUMMARY_CHOICES, TRANSLATION_LANGUAGES, featurePayload, featureProblems, featuresOf,
  localesFor, needsJson, parentsOf, parseVocab, withSubclasses,
} from "../features.js";

const st = { langQuery: "", hintQuery: "", fallbackNote: "", advancedOpen: false, redactOpen: {} };

/** A square checkbox: on, off or partly on (some of a group). */
const box = (state) => html`<span class="${cx("cbox", state === true && "on", state === "some" && "some")}" aria-hidden="true">${state === true ? ic("check") : state === "some" ? html`<span class="cbox-dash"></span>` : ""}</span>`;

/** PII Redaction picker, as in the portal: three groups, each opening to its entity classes. */
function redactionPicker(f) {
  const chosen = new Set(f.redactionClasses);
  return html`<div class="redact">
    ${REDACTION_GROUPS.map((g) => {
      const n = g.classes.filter((c) => chosen.has(c.id)).length;
      const state = n === g.classes.length ? true : n ? "some" : false;
      const open = Boolean(st.redactOpen[g.id]);
      return html`<div class="redact-group">
        <div class="redact-head">
          <button type="button" class="redact-chevron" data-action="redact-open" data-g="${g.id}" aria-expanded="${open}" aria-label="Show ${g.name} types">${ic("chevronDown", cx("chevron-side", !open && "closed"))}</button>
          <button type="button" role="checkbox" aria-checked="${state === "some" ? "mixed" : state}" class="redact-pick" data-action="redact-group" data-g="${g.id}">
            ${box(state)}<span class="min-w-0"><span class="redact-name">${g.name}</span><span class="redact-desc">${g.desc}</span></span>
          </button>
          <span class="redact-count">${n} of ${g.classes.length}</span>
        </div>
        ${open ? html`<div class="redact-classes">
          ${g.classes.map((c) => html`<button type="button" role="checkbox" aria-checked="${chosen.has(c.id)}" class="redact-class" style="--depth:${c.depth}" data-action="redact-class" data-g="${g.id}" data-c="${c.id}">${box(chosen.has(c.id))}${c.name}</button>`)}
        </div>` : ""}
      </div>`;
    })}
    <div class="redact-foot">
      <span>Redacting ${chosen.size} of ${ALL_REDACTION_CLASSES.length} types.</span>
      ${chosen.size ? html`<button type="button" class="link-btn" data-action="redact-all" data-on="0">Clear all</button>` : html`<button type="button" class="link-btn" data-action="redact-all" data-on="1">Select all</button>`}
    </div>
  </div>`;
}

const slider = (key, value, min, max, step, label) => html`<div class="slider-row">
  <input type="range" class="slider" min="${min}" max="${max}" step="${step}" value="${value}" data-input="feat-num" data-f="${key}" aria-label="${label}" style="--pct:${((value - min) / (max - min)) * 100}%">
  <span class="slider-value">${value}</span>
</div>`;

const chipToggle = (key, value, label, on) => html`<button type="button" role="checkbox" aria-checked="${on}" class="${cx("out-chip sm", on && "on")}" data-action="toggle-in" data-f="${key}" data-v="${value}">
  <span class="out-check">${on ? ic("check") : ""}</span>${label}
</button>`;

const select = (key, value, options, label) => html`<select class="input select" data-change="feat-select" data-f="${key}" aria-label="${label}">
  ${options.map(([v, name]) => html`<option value="${v}" ${v === value ? "selected" : ""}>${name}</option>`)}
</select>`;

/** The body each option shows once it is switched on. */
function optionBody(key, f, s) {
  switch (key) {
    case "redaction":
      return redactionPicker(f);
    case "vocab": {
      const { words, bad } = parseVocab(f.vocabText);
      return html`<textarea class="textarea mono text-xs" rows="4" data-input="feat-text" data-f="vocabText" aria-label="Custom dictionary" placeholder="Speechmatics&#10;Gnocchi: nyohki, nokey">${f.vocabText}</textarea>
        <p class="${cx("note", bad.length && "warn")}">${ic("info")}${bad.length ? `Needs a word before the colon: ${bad.join(", ")}` : `${words.length} word${words.length === 1 ? "" : "s"}`}</p>`;
    }
    case "translation": {
      const spoken = languageCode(s.language);
      const choices = TRANSLATION_LANGUAGES.filter((l) => !f.translationTargets.includes(l.code) && l.name !== s.language);
      return html`<div class="chips gap-2">
          ${f.translationTargets.map((c) => html`<button type="button" class="chip-on" data-action="toggle-in" data-f="translationTargets" data-v="${c}" aria-label="Remove ${c}">${TRANSLATION_LANGUAGES.find((l) => l.code === c)?.name ?? c}<span aria-hidden="true">×</span></button>`)}
          ${f.translationTargets.length < MAX_TRANSLATIONS ? html`<select class="select-sm" data-change="add-target" aria-label="Add a translation language">
            <option value="">+ Add language</option>
            ${choices.map((l) => html`<option value="${l.code}">${l.name}</option>`)}
          </select>` : ""}
        </div>
        ${spoken !== "en" && s.language !== AUTO ? html`<p class="note">${ic("info")}Translation works to and from English, so English is the usual target here.</p>` : ""}`;
    }
    case "audioFiltering":
      return html`<div class="field-label">Volume threshold</div>${slider("volumeThreshold", f.volumeThreshold, 0, 100, 0.1, "Volume threshold")}`;
    case "punctuation":
      return html`<div class="field-label">Allowed marks</div>
        <div class="chips gap-2">${PUNCTUATION_MARKS.map((m) => chipToggle("punctuationMarks", m, m, f.punctuationMarks.includes(m)))}</div>
        <div class="field-label">Sensitivity</div>${slider("punctuationSensitivity", f.punctuationSensitivity, 0, 1, 0.05, "Punctuation sensitivity")}`;
    case "subtitles":
      return html`<div class="opt-fields">
          <label class="field"><span class="field-label">Characters per line</span><input class="input mono" type="number" min="10" max="200" value="${f.srtMaxLineLength}" data-input="feat-int" data-f="srtMaxLineLength"></label>
          <label class="field"><span class="field-label">Lines per subtitle</span><input class="input mono" type="number" min="1" max="10" value="${f.srtMaxLines}" data-input="feat-int" data-f="srtMaxLines"></label>
        </div>
        ${!s.outputs.srt ? html`<p class="note warn">${ic("info")}Turn on the SRT output to use this.</p>` : ""}`;
    case "summary":
      return html`<div class="opt-fields three">
        <label class="field"><span class="field-label">Content</span>${select("summaryContentType", f.summaryContentType, SUMMARY_CHOICES.summaryContentType, "Summary content type")}</label>
        <label class="field"><span class="field-label">Length</span>${select("summaryLength", f.summaryLength, SUMMARY_CHOICES.summaryLength, "Summary length")}</label>
        <label class="field"><span class="field-label">Style</span>${select("summaryType", f.summaryType, SUMMARY_CHOICES.summaryType, "Summary style")}</label>
      </div>`;
    case "topics":
      return html`<input class="input text-xs" value="${f.topicsText}" data-input="feat-text" data-f="topicsText" aria-label="Topics to look for" placeholder="Optional, up to 10: pricing, support, product">`;
    case "audioEvents":
      return html`<div class="chips gap-2">${AUDIO_EVENT_TYPES.map((t) => chipToggle("audioEventTypes", t, t[0].toUpperCase() + t.slice(1), f.audioEventTypes.includes(t)))}</div>`;
    default:
      return "";
  }
}

function optionCard(key, f, s) {
  const on = Boolean(f[key]);
  const info = FEATURE_INFO[key];
  const body = on ? optionBody(key, f, s) : "";
  return html`<div class="${cx("opt", on && "on")}" data-opt="${key}">
    <div class="opt-head">
      <div class="min-w-0"><div class="row-title">${info.name}</div><div class="row-desc">${info.desc}</div></div>
      ${toggle(on, "toggle-feat", info.name, `data-f="${key}"`)}
    </div>
    ${body ? html`<div class="opt-body">${body}</div>` : ""}
  </div>`;
}

const PREVIEWS = {
  srt: "1\n00:00:01,200 --> 00:00:04,800\nHello, and welcome to the program.\n\n2\n00:00:05,100 --> 00:00:08,350\nToday we're looking at an important…",
  txt: "Hello, and welcome to the program. Today we're looking at an important topic…",
  json: '{\n  "results": [\n    { "type": "word",\n      "start_time": 1.2,\n      "end_time": 1.68,\n      "alternatives": [{ "content": "Hello", "confidence": 0.98 }] }',
};

const row = (title, desc, body) => html`<div class="settings-row">
  <div><div class="row-title">${title}</div>${desc ? html`<div class="row-desc">${desc}</div>` : ""}</div>
  <div class="min-w-0">${body}</div>
</div>`;

const match = (name, q) => name.toLowerCase().includes(q.trim().toLowerCase());

export function renderStepSettings() {
  const { settings: s, draft } = getState();
  const multilingual = isMultilingual(s.model);
  const f = featuresOf(s);
  const valid = languageValid(s.model, s.language);
  const p = pricing();
  const hrs = totalHours(draft);
  const rate = rateFor(p, s.model);
  const exOut = outputName("episode-01-EN-VO.wav", s.renameFrom, s.renameTo, "srt");

  const modelRow = html`<div role="radiogroup" aria-label="Model" class="model-grid">
      ${MODELS.map((m) => {
        const on = s.model === m.id;
        const r = rateFor(p, m.id);
        return html`<button type="button" role="radio" aria-checked="${on}" class="${cx("model-card", on && "on")}" data-action="set-model" data-model="${m.id}">
          <div class="model-head">
            <span class="radio-dot">${on ? html`<span></span>` : ""}</span>
            <span class="text-sm medium">${m.name}</span>
            ${m.id === "melia-1" ? html`<span class="tag">Default</span>` : ""}
          </div>
          <p class="model-desc">${m.desc}</p>
          ${draft.length > 0 && r !== null ? html`<p class="model-est">~${fmtMoney(hrs.hours * r, p.currency)} estimate</p>` : ""}
        </button>`;
      })}
    </div>
    ${draft.length > 0 ? html`<p class="hint mt-2">Cost estimate for this batch: <span class="mono text-fg">${hrs.approx ? "~" : ""}${hrs.hours.toFixed(1)} h</span>
      ${rate !== null ? html` × ${fmtMoney(rate, p.currency)}/h = <span class="mono text-fg">~${fmtMoney(hrs.hours * rate, p.currency)}</span>` : " - add your price per hour in Settings to see the cost."}</p>` : ""}`;

  const langItems = (pick) => html`
    ${match(AUTO, st.langQuery) ? html`<div class="cmd-group">
      <button type="button" class="cmd-item" data-action="${pick}" data-lang="${AUTO}">${ic("sparkles", "text-primary")}${AUTO}${s.language === AUTO ? ic("check", "ml-auto") : ""}</button>
    </div><div class="cmd-sep"></div>` : ""}
    <div class="cmd-group"><div class="cmd-heading">Languages</div>
      ${LANGUAGES.filter((l) => match(l.name, st.langQuery)).map((l) => html`<button type="button" class="cmd-item" data-action="${pick}" data-lang="${l.name}">${l.name}${s.language === l.name ? ic("check", "ml-auto") : ""}</button>`)}
    </div>
    ${!multilingual ? html`<div class="cmd-sep"></div><div class="cmd-group"><div class="cmd-heading">Bilingual packs</div>
      ${PACKS.filter((l) => match(l.name, st.langQuery)).map((l) => html`<button type="button" class="cmd-item" data-action="${pick}" data-lang="${l.name}">${l.name}${s.language === l.name ? ic("check", "ml-auto") : ""}</button>`)}
    </div>` : ""}`;
  const anyLang = [AUTO, ...LANGUAGES.map((l) => l.name), ...(multilingual ? [] : PACKS.map((l) => l.name))].some((n) => match(n, st.langQuery));
  // Language hints on Melia 1 and Oak 1; expected languages for auto-detect on Enhanced and Standard
  const showHints = multilingual || s.language === AUTO;

  const hintChoices = LANGUAGES.map((l) => l.name).filter((l) => !s.languageHints.includes(l) && match(l, st.hintQuery));

  const languageRow = html`
    <div class="popover-root max-w-sm" data-popover="lang">
      <button type="button" class="select-trigger" data-action="open-lang" aria-expanded="${ui.popover === "lang"}">
        ${s.language === AUTO ? ic("sparkles", "text-primary") : ic("languages", "text-muted")}
        ${valid ? s.language : html`<span class="text-muted">Choose a language</span>`}
        ${ic("chevronsUpDown", "ml-auto text-muted")}
      </button>
      ${ui.popover === "lang" ? html`<div class="popover popover-full">
        <div class="cmd-input">${ic("search")}<input placeholder="Search languages…" value="${st.langQuery}" data-input="lang-query" data-keydown="lang-key" autofocus></div>
        <div class="cmd-list">${anyLang ? langItems("pick-lang") : html`<div class="cmd-empty">No language found.</div>`}</div>
      </div>` : ""}
    </div>
    ${st.fallbackNote ? html`<p class="note warn">${ic("info")}${st.fallbackNote}</p>` : ""}
    ${!valid
      ? html`<p class="note warn">${ic("info")}${MODELS.find((m) => m.id === s.model)?.name} needs a specific language - choose one above.</p>`
      : html`<p class="${cx("note", s.language === AUTO && "warn")}">${ic("info")}Choosing the language is more reliable for single-language archives.</p>`}
    ${showHints ? html`<div class="mt-4">
      <div class="hint">${multilingual ? "Language hints" : "Expected languages"} <span class="dim">(optional${multilingual ? ", only these are transcribed" : ", helps detection choose"})</span></div>
      <div class="chips">
        ${s.languageHints.map((h) => html`<button type="button" class="chip-on" data-action="remove-hint" data-lang="${h}" aria-label="Remove ${h}">${h}<span aria-hidden="true">×</span></button>`)}
        <div class="popover-root" data-popover="hint">
          <button type="button" class="chip-add" data-action="open-hint">+ Add</button>
          ${ui.popover === "hint" ? html`<div class="popover w-56">
            <div class="cmd-input">${ic("search")}<input placeholder="Search…" value="${st.hintQuery}" data-input="hint-query" autofocus></div>
            <div class="cmd-list">${hintChoices.length ? html`<div class="cmd-group">${hintChoices.map((l) => html`<button type="button" class="cmd-item" data-action="add-hint" data-lang="${l}">${l}</button>`)}</div>` : html`<div class="cmd-empty">No language found.</div>`}</div>
          </div>` : ""}
        </div>
      </div>
    </div>` : ""}`;

  const outputsRow = html`<div class="chips gap-2">
    ${["srt", "txt", "json"].map((k) => {
      const on = s.outputs[k];
      return html`<div class="hovercard-root">
        <button type="button" role="checkbox" aria-checked="${on}" class="${cx("out-chip", on && "on")}" data-action="toggle-output" data-fmt="${k}">
          <span class="out-check">${on ? ic("check") : ""}</span>${k.toUpperCase()}
        </button>
        <div class="hovercard" role="tooltip">
          <div class="hovercard-head">episode-01-EN-AS.${k}</div>
          <pre>${PREVIEWS[k]}</pre>
        </div>
      </div>`;
    })}
  </div>`;

  const payload = featurePayload(s);
  const jsonAdded = needsJson(payload) && !s.outputs.json;

  const diarizationRow = html`<div class="segmented">
      ${[["none", "Off"], ["speaker", "Speaker"], ["channel", "Channel"]].map(([v, label]) => html`<button type="button" class="${cx(f.diarization === v && "on")}" data-action="set-diarization" data-v="${v}">${label}</button>`)}
    </div>
    ${f.diarization === "speaker" ? html`<div class="opt-body">
      <div class="field-label">Speaker sensitivity <span class="dim">(higher finds more speakers)</span></div>
      ${slider("speakerSensitivity", f.speakerSensitivity, 0, 1, 0.05, "Speaker sensitivity")}
      <label class="switch-label">${toggle(f.preferCurrentSpeaker, "toggle-feat", "Prefer current speaker", 'data-f="preferCurrentSpeaker"')}Prefer the current speaker <span class="dim">(fewer switches between similar voices)</span></label>
    </div>` : ""}
    ${f.diarization === "channel" ? html`<div class="opt-body">
      <div class="field-label">Channel labels <span class="dim">(optional, one per channel)</span></div>
      <input class="input text-xs max-w-md" value="${f.channelLabels}" data-input="feat-text" data-f="channelLabels" placeholder="Agent, Customer" aria-label="Channel labels">
    </div>` : ""}`;

  const locales = localesFor(s);
  const localeRow = html`<select class="input select max-w-sm" data-change="feat-select" data-f="outputLocale" aria-label="Output locale">
      <option value="" ${f.outputLocale ? "" : "selected"}>Default spelling</option>
      ${locales.map((l) => html`<option value="${l.code}" ${f.outputLocale === l.code ? "selected" : ""}>${l.name} (${l.code})</option>`)}
    </select>`;

  const problems = featureProblems(s);
  const optionsRow = html`<div class="opt-list">
      ${ALL_MODEL_KEYS.map((k) => optionCard(k, f, s))}
      ${multilingual
        ? html`<div class="opt-more">
            ${ic("info", "text-muted")}<span>${ENHANCED_STANDARD_KEYS.map((k) => FEATURE_INFO[k].name).join(", ")} need Enhanced or Standard.</span>
            <button type="button" class="btn btn-outline btn-sm" data-action="set-model" data-model="enhanced">Use Enhanced</button>
          </div>`
        : ENHANCED_STANDARD_KEYS.map((k) => optionCard(k, f, s))}
    </div>
    ${problems.map((p) => html`<p class="note warn">${ic("alertTriangle")}${p}</p>`)}
    ${jsonAdded ? html`<p class="note">${ic("info")}JSON is saved too: Entity Detection, audio events and sentiment analysis results only appear there.</p>` : ""}`;

  const renameRow = html`<div class="rename-row">
      <input class="input mono w-24" value="${s.renameFrom}" data-input="rename-from" aria-label="Replace from">
      ${ic("arrowRight", "text-muted")}
      <input class="input mono w-24" value="${s.renameTo}" data-input="rename-to" aria-label="Replace to">
    </div>
    <div class="rename-example">
      <span class="text-muted">episode-01-EN-VO.wav</span>${ic("arrowRight", "text-primary")}<span class="medium text-primary">${exOut}</span>
    </div>`;

  return html`<div class="card card-pad-lg">
    ${row("Model", "", modelRow)}
    ${row("Language", "Spoken language of the archive.", languageRow)}
    ${locales.length ? row("Output locale", "Spelling variant of the transcript.", localeRow) : ""}
    ${row("Outputs", "Hover a format to preview it.", outputsRow)}
    ${row("Diarization", "Speaker: label each voice (S1, S2, …). Channel: label each stereo channel.", diarizationRow)}
    ${row("Options", multilingual ? `What ${modelName(s.model)} offers on top of the transcript.` : `Everything ${modelName(s.model)} offers on top of the transcript.`, optionsRow)}
    ${row("File naming rule", "Replace end of name.", renameRow)}
    <div class="advanced">
      <button type="button" class="collapsible-trigger inline" data-action="toggle-advanced" aria-expanded="${st.advancedOpen}">
        ${ic("chevronDown", cx("chevron-side", !st.advancedOpen && "closed"))}Advanced
      </button>
      ${st.advancedOpen ? html`<div class="pt-4">
        ${row("Parallel uploads", "Each upload must finish within about 10 minutes. On slower connections use fewer parallel uploads.", html`<div class="slider-row">
          <input type="range" class="slider" min="1" max="8" step="1" value="${s.parallel}" data-input="parallel" aria-label="Parallel uploads" style="--pct:${((s.parallel - 1) / 7) * 100}%">
          <span class="slider-value">${s.parallel}</span>
        </div>`)}
      </div>` : ""}
    </div>
  </div>`;
}

/** Saves option changes; "speakers" mirrors diarization for the batch header. */
function setFeatures(patch) {
  const features = { ...featuresOf(getState().settings), ...patch };
  actions.setSettings({ features, speakers: features.diarization !== "none" });
}

function pickLanguage(name) {
  actions.setSettings({ language: name });
  st.fallbackNote = "";
  st.langQuery = "";
  ui.popover = null;
}

handlers({
  click: {
    "set-model": (el) => {
      const s = getState().settings;
      const m = MODELS.find((x) => x.id === el.dataset.model);
      if (languageValid(m.id, s.language)) { actions.setSettings({ model: m.id }); st.fallbackNote = ""; return; }
      st.fallbackNote = `${s.language} is not available with ${m.name} - switched to ${DEFAULT_LANGUAGE}.`;
      actions.setSettings({ model: m.id, language: DEFAULT_LANGUAGE });
    },
    "open-lang": () => { ui.popover = ui.popover === "lang" ? null : "lang"; st.langQuery = ""; focusSoon('[data-input="lang-query"]'); },
    "pick-lang": (el) => pickLanguage(el.dataset.lang),
    "open-hint": () => { ui.popover = ui.popover === "hint" ? null : "hint"; st.hintQuery = ""; focusSoon('[data-input="hint-query"]'); },
    "add-hint": (el) => {
      const s = getState().settings;
      actions.setSettings({ languageHints: [...s.languageHints, el.dataset.lang] });
      ui.popover = null;
    },
    "remove-hint": (el) => {
      const s = getState().settings;
      actions.setSettings({ languageHints: s.languageHints.filter((x) => x !== el.dataset.lang) });
    },
    "toggle-output": (el) => {
      const s = getState().settings;
      const k = el.dataset.fmt;
      actions.setSettings({ outputs: { ...s.outputs, [k]: !s.outputs[k] } });
    },
    "set-diarization": (el) => setFeatures({ diarization: el.dataset.v }),
    "toggle-feat": (el) => { const k = el.dataset.f; setFeatures({ [k]: !featuresOf(getState().settings)[k] }); },
    "redact-open": (el) => { st.redactOpen[el.dataset.g] = !st.redactOpen[el.dataset.g]; },
    "redact-group": (el) => {
      const g = REDACTION_GROUPS.find((x) => x.id === el.dataset.g);
      const chosen = new Set(featuresOf(getState().settings).redactionClasses);
      const all = g.classes.every((c) => chosen.has(c.id));
      g.classes.forEach((c) => (all ? chosen.delete(c.id) : chosen.add(c.id)));
      setFeatures({ redactionClasses: [...chosen] });
    },
    "redact-class": (el) => {
      const g = REDACTION_GROUPS.find((x) => x.id === el.dataset.g);
      const chosen = new Set(featuresOf(getState().settings).redactionClasses);
      const id = el.dataset.c;
      if (chosen.has(id)) {
        // A parent covers its subclasses: turning one off turns off what is under it and the parents above it
        [...withSubclasses(g, id), ...parentsOf(g, id)].forEach((x) => chosen.delete(x));
      } else {
        withSubclasses(g, id).forEach((x) => chosen.add(x));
      }
      setFeatures({ redactionClasses: [...chosen] });
    },
    "redact-all": (el) => setFeatures({ redactionClasses: el.dataset.on === "1" ? [...ALL_REDACTION_CLASSES] : [] }),
    "toggle-in": (el) => {
      const k = el.dataset.f;
      const values = featuresOf(getState().settings)[k];
      const v = el.dataset.v;
      setFeatures({ [k]: values.includes(v) ? values.filter((x) => x !== v) : [...values, v] });
    },
    "toggle-advanced": () => { st.advancedOpen = !st.advancedOpen; },
  },
  input: {
    "lang-query": (el) => { st.langQuery = el.value; },
    "hint-query": (el) => { st.hintQuery = el.value; },
    "rename-from": (el) => actions.setSettings({ renameFrom: el.value }),
    "rename-to": (el) => actions.setSettings({ renameTo: el.value }),
    parallel: (el) => actions.setSettings({ parallel: Number(el.value) }),
    "feat-num": (el) => setFeatures({ [el.dataset.f]: Number(el.value) }),
    "feat-int": (el) => setFeatures({ [el.dataset.f]: Math.round(Number(el.value)) }),
    "feat-text": (el) => setFeatures({ [el.dataset.f]: el.value }),
  },
  change: {
    "feat-select": (el) => setFeatures({ [el.dataset.f]: el.value }),
    "add-target": (el) => {
      const targets = featuresOf(getState().settings).translationTargets;
      if (el.value && !targets.includes(el.value) && targets.length < MAX_TRANSLATIONS) setFeatures({ translationTargets: [...targets, el.value] });
      el.value = "";
    },
  },
  keydown: {
    // Enter picks the first match.
    "lang-key": (el, e) => {
      if (e.key !== "Enter") return;
      const first = el.closest(".popover")?.querySelector(".cmd-item");
      if (first) pickLanguage(first.dataset.lang);
    },
  },
});

function focusSoon(sel) {
  requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector(sel)?.focus()));
}
