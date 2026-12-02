// New batch wizard: stepper, the three steps and the sticky footer.
import { html, cx } from "../dom.js";
import { handlers, rerender } from "../events.js";
import { ic, pageHeader } from "../components.js";
import { actions, getState } from "../store.js";
import { apiKey, isDemo } from "../prefs.js";
import { toast } from "../toast.js";
import { isMultilingual, languageCode, languageConfig, languageValid } from "../languages.js";
import { featureNames, featurePayload, featureProblems } from "../features.js";
import { renderStepAudio } from "./step-audio.js";
import { renderStepSettings } from "./step-settings.js";
import { renderStepReview } from "./step-review.js";

const STEPS = ["Add audio", "Settings", "Review & start"];
const wiz = { step: 0, name: "Archive batch", starting: false };

function canNext() {
  const { draft, settings } = getState();
  if (wiz.step === 0) return draft.length > 0;
  if (wiz.step === 1) {
    return Object.values(settings.outputs).some(Boolean) && languageValid(settings.model, settings.language) && !featureProblems(settings).length;
  }
  return true;
}

export function renderNewBatch() {
  const header = pageHeader("New batch", "Transcribe hundreds of long recordings in one go.");
  if (!apiKey().key && !isDemo()) {
    return html`<div class="page page-5xl">
      ${header}
      <div class="empty-gate">
        <div class="icon-tile">${ic("keyRound")}</div>
        <h2>Add your Speechmatics API key to start</h2>
        <p>Your key stays on this computer and is only used to talk to Speechmatics on your behalf. Or turn on demo mode to explore with sample data.</p>
        <a href="#/settings" class="btn btn-primary">Go to Settings</a>
      </div>
    </div>`;
  }
  const { draft, settings } = getState();
  const count = draft.length;
  const next = canNext();
  const langOk = languageValid(settings.model, settings.language) && !featureProblems(settings).length;
  const s = wiz.step;
  return html`<div class="page page-5xl">
    ${header}
    <ol class="stepper">
      ${STEPS.map((label, i) => html`<li>
        <button type="button" class="step-btn" data-action="wiz-goto" data-step="${i}" ${i > s && !next ? "disabled" : ""}>
          <span class="${cx("step-dot", i < s && "done", i === s && "current")}">${i < s ? ic("check") : i + 1}</span>
          <span class="${cx("step-label", i === s && "current")}">${label}</span>
        </button>
        ${i < STEPS.length - 1 ? html`<span class="step-line"><span class="${cx(i < s && "full")}"></span></span>` : ""}
      </li>`)}
    </ol>

    <div class="wiz-body fade-up" data-key="step-${s}">
      ${s === 0 ? renderStepAudio() : ""}
      ${s === 1 ? renderStepSettings() : ""}
      ${s === 2 ? html`<div class="stack-6">
        <label class="field max-w-sm">
          <span class="field-label">Batch name</span>
          <input class="input" value="${wiz.name}" data-input="wiz-name">
        </label>
        ${renderStepReview()}
      </div>` : ""}
    </div>

    <div class="wiz-footer">
      <button type="button" class="btn btn-ghost" data-action="wiz-back" ${s === 0 ? "disabled" : ""}>${ic("arrowLeft")}Back</button>
      <span class="wiz-count">${count} files selected</span>
      ${s < 2
        ? html`<button type="button" class="btn btn-primary" data-action="wiz-next" ${next ? "" : "disabled"}>Continue${ic("arrowRight")}</button>`
        : html`<button type="button" class="btn btn-primary btn-lg btn-gradient" data-action="wiz-start" ${count === 0 || !langOk || wiz.starting ? "disabled" : ""}>${wiz.starting ? ic("loader2", "spin") : ic("play")}${wiz.starting ? "Starting…" : "Start transcription"}</button>`}
    </div>
  </div>`;
}

handlers({
  click: {
    "wiz-goto": (el) => {
      const i = Number(el.dataset.step);
      if (i <= wiz.step || getState().draft.length > 0) wiz.step = i;
    },
    "wiz-back": () => { wiz.step = Math.max(0, wiz.step - 1); },
    "wiz-next": () => { if (canNext()) wiz.step = Math.min(2, wiz.step + 1); },
    "wiz-start": async () => {
      if (wiz.starting) return;
      const st = getState().settings;
      const cfg = {
        ...languageConfig(st.language, st.model), languageName: st.language,
        hints: isMultilingual(st.model) ? st.languageHints.map(languageCode) : [], speakers: st.speakers,
        options: featureNames(featurePayload(st)).join(", "),
      };
      let id;
      if (isDemo()) {
        id = actions.startBatch(wiz.name || "Archive batch", "demo", cfg);
      } else {
        wiz.starting = true;
        rerender();
        try {
          id = await actions.startRealBatch(wiz.name || "Archive batch", cfg);
        } catch (e) {
          toast.error("The batch did not start", { description: e.message });
          return;
        } finally {
          wiz.starting = false;
          rerender();
        }
      }
      wiz.step = 0;
      wiz.name = "Archive batch";
      location.hash = `#/batches/${encodeURIComponent(id)}`;
    },
  },
  input: {
    "wiz-name": (el) => { wiz.name = el.value; },
  },
});
