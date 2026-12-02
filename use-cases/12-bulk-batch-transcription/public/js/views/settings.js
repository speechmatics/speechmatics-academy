// Settings page: API key, demo mode, the user's own prices, transcription defaults.
import { html, cx } from "../dom.js";
import { handlers, rerender } from "../events.js";
import { ic, pageHeader, toggle } from "../components.js";
import { MODELS } from "../languages.js";
import { CURRENCIES, PRICING_URL, apiKey, isDemo, pricing, removeKey, saveKey, savePricing, setDemo } from "../prefs.js";
import { api } from "../api.js";
import { toast } from "../toast.js";
import { renderStepSettings } from "./step-settings.js";

const st = { value: "", show: false, remember: null, test: { state: "idle", msg: "" }, rateDraft: {} };

function apiKeyCard() {
  const k = apiKey();
  const remember = st.remember ?? (k.remembered || !k.key);
  const candidate = st.value.trim() || k.key;
  return html`<div class="stack-6">
    <div class="card card-pad-lg">
      <div class="card-title-row">
        ${ic("keyRound", "text-primary")}<h2>API key</h2>
        <a href="https://portal.speechmatics.com/" target="_blank" rel="noreferrer" class="link text-sm ml-auto">Get an API key${ic("externalLink")}</a>
      </div>
      <p class="hint mt-1">Kept in this browser only. The local server passes it to Speechmatics and never writes it to disk. Leave it empty to use SPEECHMATICS_API_KEY from the .env file.</p>
      ${k.source === "env" ? html`<div class="saved-key">${ic("checkCircle2", "text-primary")}Using the key from the server's .env file</div>` : ""}
      ${k.source === "browser" ? html`<div class="saved-key">${ic("checkCircle2", "text-primary")}${k.remembered ? "Saved on this device" : "Saved for this tab only"} - ends in <span class="mono">…${k.last4}</span></div>` : ""}
      <div class="key-input">
        <input class="input mono text-xs" type="${st.show ? "text" : "password"}" value="${st.value}" data-input="key-value"
          placeholder="${k.key ? "Paste a new key to replace it" : "Paste your Speechmatics API key"}" autocomplete="off" spellcheck="false" aria-label="API key">
        <button type="button" class="eye" data-action="key-show" aria-label="${st.show ? "Hide key" : "Show key"}">${ic(st.show ? "eyeOff" : "eye")}</button>
      </div>
      <label class="switch-label mt-3">${toggle(remember, "key-remember", "Remember on this device")}Remember on this device<span class="hint">${remember ? "" : "(forgotten when this tab closes)"}</span></label>
      <div class="btn-row mt-5">
        <button type="button" class="btn btn-outline" data-action="key-test" ${!candidate || st.test.state === "busy" ? "disabled" : ""}>${st.test.state === "busy" ? ic("loader2", "spin") : ""}Test connection</button>
        <button type="button" class="btn btn-primary" data-action="key-save" ${st.value.trim() ? "" : "disabled"}>Save</button>
        ${k.source === "browser" ? html`<button type="button" class="btn btn-ghost text-destructive" data-action="key-remove">${ic("trash2")}Remove</button>` : ""}
      </div>
      ${st.test.state === "ok" ? html`<p class="test-msg text-primary">${ic("checkCircle2")}${st.test.msg}</p>` : ""}
      ${st.test.state === "fail" ? html`<p class="test-msg text-destructive">${ic("xCircle")}${st.test.msg}</p>` : ""}
    </div>
    <div class="card card-pad-lg demo-card">
      ${ic("flaskConical", "text-warning")}
      <div class="min-w-0 flex-1">
        <div class="text-sm medium">Demo mode</div>
        <p class="hint mt-0-5">Explore the app with simulated batches and progress. Nothing is sent to Speechmatics.</p>
      </div>
      ${toggle(isDemo(), "demo-toggle", "Demo mode")}
    </div>
  </div>`;
}

function pricingCard() {
  const p = pricing();
  return html`<div class="card card-pad-lg">
    <div class="card-title-row">
      ${ic("tag", "text-primary")}<h2>Pricing</h2>
      <a href="${PRICING_URL}" target="_blank" rel="noreferrer" class="link text-sm ml-auto">See pricing${ic("externalLink")}</a>
    </div>
    <p class="hint mt-1">Copy the rate from your own plan or contract. Used only for estimates, saved in this browser.</p>
    <div class="segmented mt-5">
      ${CURRENCIES.map((c) => html`<button type="button" class="${cx(p.currency === c && "on")}" data-action="currency" data-c="${c}">${c}</button>`)}
    </div>
    <div class="rate-grid">
      ${MODELS.map((m) => html`<label class="rate-card">
        <span class="text-sm medium">${m.name}</span>
        <span class="hint block">Price per audio hour</span>
        <div class="rate-input"><span class="mono text-sm text-muted">${p.currency}</span>
          <input class="input mono" inputmode="decimal" placeholder="Not set" aria-label="${m.name} price per audio hour"
            value="${st.rateDraft[m.id] ?? (p.rates[m.id] ? String(p.rates[m.id]) : "")}" data-input="rate" data-change="rate-commit" data-model="${m.id}">
        </div>
      </label>`)}
    </div>
  </div>`;
}

export function renderSettings() {
  return html`<div class="page page-5xl stack-8">
    ${pageHeader("Settings", "Defaults used for every new batch.")}
    ${apiKeyCard()}
    ${pricingCard()}
    <h2 class="section-title">Transcription defaults</h2>
    ${renderStepSettings()}
  </div>`;
}

handlers({
  click: {
    "key-show": () => { st.show = !st.show; },
    "key-remember": () => { const k = apiKey(); st.remember = !(st.remember ?? (k.remembered || !k.key)); },
    "key-test": async () => {
      st.test = { state: "busy", msg: "" };
      rerender();
      const candidate = st.value.trim();
      if (isDemo()) {
        await new Promise((r) => setTimeout(r, 900));
        st.test = !candidate || candidate.length >= 16
          ? { state: "ok", msg: "Connected - the key was accepted (demo mode, nothing was sent)." }
          : { state: "fail", msg: "Speechmatics rejected this key - check that you copied all of it (demo mode)." };
      } else {
        try {
          const r = await api.testKey(candidate || null); // empty: the saved key, or the server's .env key
          st.test = { state: "ok", msg: r.message };
        } catch (e) {
          st.test = { state: "fail", msg: e.message };
        }
      }
      rerender();
    },
    "key-save": () => {
      const k = apiKey();
      saveKey(st.value, st.remember ?? (k.remembered || !k.key));
      st.value = "";
      st.show = false;
      toast.success("API key saved");
    },
    "key-remove": () => { removeKey(); st.test = { state: "idle", msg: "" }; toast("API key removed"); },
    "demo-toggle": () => setDemo(!isDemo()),
    currency: (el) => savePricing({ ...pricing(), currency: el.dataset.c }),
  },
  input: {
    "key-value": (el) => { st.value = el.value; st.test = { state: "idle", msg: "" }; },
    rate: (el) => { st.rateDraft[el.dataset.model] = el.value; },
  },
  change: {
    // Commit on blur or Enter, so a half-typed rate is never used.
    "rate-commit": (el) => {
      const id = el.dataset.model;
      const n = parseFloat(el.value.replace(",", "."));
      const p = pricing();
      const rates = { ...p.rates };
      if (Number.isFinite(n) && n > 0) rates[id] = n; else delete rates[id];
      delete st.rateDraft[id];
      savePricing({ ...p, rates });
    },
  },
});
