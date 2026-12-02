// Step 3 "Review & start": summary, cost and time estimates, pre-flight checks.
import { html } from "../dom.js";
import { handlers, rerender } from "../events.js";
import { ic, statCard } from "../components.js";
import { actions, getState } from "../store.js";
import { DEFAULT_SPEED_MBPS, estimateTime, fmtRange, fmtSpan, totalHours } from "../estimate.js";
import { PRICING_URL, fmtMoney, isDemo, pricing, rateFor } from "../prefs.js";
import { fmtHours, fmtMB, fmtNum } from "../format.js";
import { AUTO, isMultilingual, languageValid, modelName } from "../languages.js";
import { featureNames, featurePayload, featureProblems, needsJson } from "../features.js";
import { toast } from "../toast.js";
import { api } from "../api.js";

const st = { showNoSuffix: false, measuring: null };

function checks() {
  const { draft, settings } = getState();
  const seen = new Map();
  const dupeFiles = [];
  draft.forEach((f) => { const k = `${f.name}|${Math.round(f.sizeMB)}`; const n = (seen.get(k) ?? 0) + 1; seen.set(k, n); if (n > 1) dupeFiles.push(f); });
  const noSuffix = draft.filter((f) => settings.renameFrom && !f.name.replace(/\.[^.]+$/, "").endsWith(settings.renameFrom));
  const speed = settings.measuredMBps ?? DEFAULT_SPEED_MBPS;
  const groupNames = [...new Set(draft.map((f) => f.group))];
  return {
    dupes: dupeFiles.length, dupeHours: totalHours(dupeFiles).hours, noSuffix,
    largest: draft.reduce((a, f) => Math.max(a, f.sizeMB), 0),
    unreachable: draft.filter((f) => f.validation === "unreachable").length,
    hrs: totalHours(draft), totalMB: draft.reduce((a, f) => a + f.sizeMB, 0),
    groups: groupNames.length, speed, count: draft.length,
    time: estimateTime(draft, speed, settings.parallel),
    perGroup: groupNames.map((g) => {
      const fs = draft.filter((f) => f.group === g);
      return { group: g, hours: totalHours(fs), time: estimateTime(fs, speed, settings.parallel) };
    }),
  };
}

const check = (kind, text, action = "", extra = "") => {
  const iconName = kind === "ok" ? "checkCircle2" : kind === "warn" ? "alertTriangle" : "info";
  return html`<li class="check fade-up">
    <div class="check-row">${ic(iconName, `check-icon ${kind}`)}<div class="check-text">${text}${extra}</div>${action ? html`<div class="shrink-0">${action}</div>` : ""}</div>
  </li>`;
};

export function renderStepReview() {
  const c = checks();
  const s = getState().settings;
  const p = pricing();
  const rate = rateFor(p, s.model);
  const money = (h) => (rate === null ? null : fmtMoney(h * rate, p.currency));
  const approx = c.hrs.approx > 0 ? "~" : "";
  const outs = Object.entries(s.outputs).filter(([, v]) => v).map(([k]) => k.toUpperCase()).join(", ");
  const payload = featurePayload(s);
  const names = featureNames(payload);
  const problems = featureProblems(s);
  const t = c.time;

  const costCard = html`<div class="card card-pad">
    <div class="card-title">${ic("coins", "text-primary")}Cost estimate</div>
    ${rate === null
      ? html`<div class="big-figure">${approx}${c.hrs.hours.toFixed(1)} h</div>
        <p class="text-sm text-muted mt-1"><a href="#/settings" class="link">Add your price per hour in Settings</a> to see the cost.</p>`
      : html`<div class="big-figure">~${money(c.hrs.hours)}</div>
        <p class="mono text-xs text-muted mt-1">${approx}${c.hrs.hours.toFixed(1)} h × ${money(1)}/h · ${modelName(s.model)} · estimate</p>`}
    ${c.hrs.approx > 0 || c.hrs.unknown > 0 ? html`<p class="hint mt-2">
      ${c.hrs.approx > 0 ? `~ ${c.hrs.approx} WAV link${c.hrs.approx > 1 ? "s" : ""} estimated from file size. ` : ""}
      ${c.hrs.unknown > 0 ? `${c.hrs.unknown} link${c.hrs.unknown > 1 ? "s" : ""}: duration known after fetch, not included.` : ""}
    </p>` : ""}
    ${c.perGroup.length > 1 ? html`<ul class="per-group">
      ${c.perGroup.map((g) => html`<li><span class="truncate">${g.group}</span><span class="text-muted">${g.hours.approx ? "~" : ""}${g.hours.hours.toFixed(1)} h${money(g.hours.hours) ? ` · ~${money(g.hours.hours)}` : ""}</span></li>`)}
    </ul>` : ""}
    <a href="${PRICING_URL}" target="_blank" rel="noreferrer" class="link text-xs mt-3 inline-flex">See pricing${ic("externalLink")}</a>
  </div>`;

  const timeCard = html`<div class="card card-pad">
    <div class="card-title">${ic("timer", "text-primary")}Processing time estimate</div>
    <div class="big-figure sm">${c.count ? fmtRange(t.lowMs, t.highMs) : "-"}</div>
    <dl class="kv">
      <div><dt>Upload</dt><dd>${t.linksOnly ? "Speechmatics fetches directly" : `~${fmtSpan(t.uploadMs)} at ${c.speed.toFixed(1)} MB/s`}</dd></div>
      <div><dt>Transcription</dt><dd>~${fmtSpan(t.transcribeMs)}</dd></div>
    </dl>
    <p class="hint mt-2">${s.measuredMBps ? `Using your measured speed of ${s.measuredMBps.toFixed(1)} MB/s.` : `Assuming ${DEFAULT_SPEED_MBPS} MB/s until you measure.`} Transcription assumed at about 1 min per hour of audio per file, in parallel.</p>
    ${c.perGroup.length > 1 ? html`<ul class="per-group tight">
      ${c.perGroup.map((g) => html`<li><span class="truncate">${g.group}</span><span class="text-muted">~${fmtSpan(g.time.highMs)} on its own</span></li>`)}
    </ul>` : ""}
    <button type="button" class="btn btn-outline btn-sm mt-4" data-action="measure" ${st.measuring !== null ? "disabled" : ""}>
      ${st.measuring !== null ? html`${ic("loader2", "spin")}Measuring… ${Math.round(st.measuring * 100)}%` : html`${ic("gauge")}Measure my connection`}
    </button>
  </div>`;

  return html`<div class="stack-6">
    <div class="stat-grid">
      ${statCard({ iconName: "fileAudio", label: "Files", value: fmtNum(c.count) })}
      ${statCard({ iconName: "clock", label: "Audio", value: `${approx}${fmtHours(c.hrs.hours * 60)}`, sub: c.hrs.unknown ? `${c.hrs.unknown} known after fetch` : "" })}
      ${statCard({ iconName: "hardDrive", label: "Total size", value: fmtMB(c.totalMB) })}
      ${statCard({ iconName: "folderOpen", label: "Batches", value: c.groups })}
      ${statCard({ iconName: "timer", label: "Est. time to finish", value: `~${fmtSpan(t.highMs)}`, sub: `${s.parallel} parallel` })}
    </div>
    <div class="grid-lg-2">${costCard}${timeCard}</div>
    <div class="card">
      <div class="card-head">Pre-flight checks</div>
      <ul class="divide">
        ${!languageValid(s.model, s.language) ? check("warn", `${modelName(s.model)} needs a specific language - go back to Settings and choose one`) : ""}
        ${check("ok", `Model ${modelName(s.model)} · language ${s.language}${(isMultilingual(s.model) || s.language === AUTO) && s.languageHints.length ? ` (expected: ${s.languageHints.join(", ")})` : ""} · ${outs}${needsJson(payload) && !s.outputs.json ? ", JSON" : ""}`)}
        ${names.length ? check("ok", `Options: ${names.join(" · ")}`) : ""}
        ${problems.map((p) => check("warn", `${p} Go back to Settings to fix it.`))}
        ${c.dupes > 0
          ? check("warn", `${c.dupes} file${c.dupes > 1 ? "s" : ""} appear${c.dupes > 1 ? "" : "s"} twice (same size and content) - removing ${c.dupes > 1 ? "them" : "it"} saves ${c.dupeHours.toFixed(1)} h${money(c.dupeHours) ? ` (~${money(c.dupeHours)})` : ""}`,
            html`<button type="button" class="btn btn-outline btn-sm" data-action="keep-one">${ic("copy")}Keep one</button>`)
          : check("ok", "No duplicate files")}
        ${c.noSuffix.length > 0
          ? check("warn", `${c.noSuffix.length} file name${c.noSuffix.length > 1 ? "s do" : " does"} not end in ${s.renameFrom} - they will keep their names`,
            html`<button type="button" class="btn btn-ghost btn-sm" data-action="toggle-nosuffix">${st.showNoSuffix ? "Hide" : "Show"} files</button>`,
            st.showNoSuffix ? html`<div class="name-chips">${c.noSuffix.map((f) => html`<span>${f.name}</span>`)}</div>` : "")
          : check("ok", `All file names end in ${s.renameFrom}`)}
        ${c.unreachable > 0 ? check("warn", `${c.unreachable} link${c.unreachable > 1 ? "s are" : " is"} unreachable - they will be skipped`) : ""}
        ${t.suggestedParallel !== null ? check("warn",
          `Large files may time out - use fewer parallel uploads. The largest file needs ~${Math.round(t.largestUploadMin)} min at ${t.perUploadMBps.toFixed(1)} MB/s per upload; ${t.suggestedParallel} parallel upload${t.suggestedParallel > 1 ? "s fit" : " fits"} within 10 minutes.`,
          html`<button type="button" class="btn btn-outline btn-sm" data-action="use-parallel" data-n="${t.suggestedParallel}">Use ${t.suggestedParallel}</button>`) : ""}
        ${check("info", `Largest file ${fmtMB(c.largest)}`)}
      </ul>
    </div>
  </div>`;
}

/**
 * Upload speed. Real batches use the median speed of recent uploads to Speechmatics measured by the
 * local server; demo mode simulates a measurement.
 */
async function measure() {
  if (!isDemo()) {
    st.measuring = 1;
    rerender();
    try {
      const r = await api.speed();
      if (r.mbps) {
        actions.setSettings({ measuredMBps: r.mbps });
        toast.success(`About ${r.mbps.toFixed(1)} MB/s to Speechmatics`, { description: `Measured from the last ${r.samples} uploads` });
      } else {
        toast("No uploads measured yet", { description: `The estimate assumes ${DEFAULT_SPEED_MBPS} MB/s until a batch has uploaded a few files.` });
      }
    } catch (e) {
      toast.error("Could not read the speed", { description: e.message });
    }
    st.measuring = null;
    rerender();
    return;
  }
  st.measuring = 0;
  for (let i = 1; i <= 20; i++) {
    await new Promise((r) => setTimeout(r, 90));
    st.measuring = i / 20;
    rerender();
  }
  const mbps = 8 + Math.random() * 10;
  st.measuring = null;
  actions.setSettings({ measuredMBps: mbps });
  toast.success(`Measured ${mbps.toFixed(1)} MB/s`, { description: "Demo mode - simulated" });
}

handlers({
  click: {
    "keep-one": () => actions.keepOne(),
    "toggle-nosuffix": () => { st.showNoSuffix = !st.showNoSuffix; },
    "use-parallel": (el) => actions.setSettings({ parallel: Number(el.dataset.n) }),
    measure: () => { if (st.measuring === null) void measure(); },
  },
});
