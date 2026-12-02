// Run screen: live progress of one batch.
import { html, cx } from "../dom.js";
import { handlers, rerender } from "../events.js";
import { bar, batchPill, ic, progressRing, shimmer, stagePill } from "../components.js";
import { actions, batchStats, getState, toRunFile } from "../store.js";
import { fmtSpan, liveEta } from "../estimate.js";
import { failedCsv, fileStage, stageCounts } from "../upload-status.js";
import { fmtMoney, pricing, rateFor } from "../prefs.js";
import { fmtClock, fmtElapsed, fmtMB, fmtNum } from "../format.js";
import { orderGroupOf, sortByStatusGroup } from "../ordering.js";
import { modelName } from "../languages.js";
import { cuesFor, downloadFile, fmtTs, saveText } from "../transcript.js";
import { toast } from "../toast.js";
import { api } from "../api.js";

const st = { batchId: null, filter: "all", limit: 40, previewId: null, logOpen: false };

const IN_PROGRESS = ["uploading", "fetching", "transcribing", "retrying"];
const MATCH = {
  all: () => true,
  progress: (f) => IN_PROGRESS.includes(f.status),
  uploaded: (f) => ["fetching", "transcribing", "done"].includes(f.status) || (f.status === "attention" && !!f.rejected),
  uploading: (f) => f.status === "uploading",
  waiting: (f) => f.status === "queued",
  retrying: (f) => f.status === "retrying",
  failed: (f) => f.status === "attention",
  done: (f) => f.status === "done",
};
const TABS = [["all", "All"], ["progress", "In progress"], ["done", "Done"], ["failed", "Needs attention"]];
const EXTRA = { uploaded: "Uploaded", uploading: "Uploading", waiting: "Waiting", retrying: "Retrying" };
const BAR_TONE = { muted: "muted", info: "info", primary: "primary", warning: "warning", destructive: "destructive" };

const currentBatch = () => getState().batches.find((b) => b.id === st.batchId);

export function renderBatchRun(id) {
  if (st.batchId !== id) Object.assign(st, { batchId: id, filter: "all", limit: 40, previewId: null, logOpen: false });
  const batch = currentBatch();
  if (!batch) {
    return html`<div class="not-found"><h1>Batch not found</h1><a href="#/batches" class="link text-sm">Back to batches</a></div>`;
  }
  const complete = batch.status === "complete";
  const preview = st.previewId ? batch.files.find((f) => f.id === st.previewId) : null;
  return html`<div class="page page-6xl stack-6">
    ${complete ? completeHero(batch) : runHeader(batch)}
    ${statusStrip(batch)}
    ${!complete ? html`<div class="safe-banner">${ic("shieldCheck", "text-primary")}Safe to stop and resume - finished files are skipped and no file is ever submitted twice.</div>` : ""}
    ${batch.groups.length > 1 ? groupCards(batch) : ""}
    ${!complete ? liveLane(batch) : ""}
    ${fileList(batch)}
    ${activityLog(batch)}
    ${preview ? drawer(preview, batch) : ""}
  </div>`;
}

function runHeader(batch) {
  const s = batchStats(batch);
  const p = pricing();
  const rate = rateFor(p, batch.model);
  const eta = batch.status === "running" ? `~${fmtSpan(s.etaMs)}` : "-";
  const etaNote = batch.status === "running" ? (s.etaCalibrated ? `based on the last ${s.etaSample} file${s.etaSample > 1 ? "s" : ""}` : "assumption") : "";
  const stats = [
    ["Files", `${fmtNum(s.done)} / ${fmtNum(s.total)}`],
    ["Audio", `${(s.doneMin / 60).toFixed(1)} / ${(s.totalMin / 60).toFixed(1)} h`],
    ["ETA", eta, etaNote],
    ["Elapsed", fmtElapsed(batch.elapsedMs)],
    ["Spent so far (est.)", rate === null ? "Set price in Settings" : `~${fmtMoney((s.doneMin / 60) * rate, p.currency)}`],
    ["Estimated total", rate === null ? `${(s.totalMin / 60).toFixed(1)} h` : `~${fmtMoney((s.totalMin / 60) * rate, p.currency)}`],
  ];
  return html`<div class="hero">
    <div class="hero-top">
      <div class="min-w-0">
        <div class="hero-meta">${batchPill(batch.status)}<span>${batch.source} · ${modelName(batch.model)} · ${batch.cfg.languageName} · ${batch.parallel} parallel${batch.mode === "demo" ? " · demo" : ""}</span></div>
        <h1 class="hero-title">${batch.name}</h1>
        ${batch.cfg.options ? html`<p class="hero-options">Options: ${batch.cfg.options}</p>` : ""}
      </div>
      <div class="hero-buttons">
        ${batch.pausing
          ? html`<button type="button" class="btn btn-outline" disabled title="Files already sent are finishing">${ic("loader2", "spin")}Pausing…</button>`
          : batch.status === "running"
            ? html`<button type="button" class="btn btn-outline" data-action="run-pause" title="Finish the files already sent, start no new ones">${ic("pause")}Pause</button>`
            : html`<button type="button" class="btn btn-primary" data-action="run-resume">${ic("play")}Resume</button>`}
        <button type="button" class="btn btn-outline" data-action="run-stop" title="Stop now; uploads in progress are cut off and checked on Resume" ${batch.status === "stopped" ? "disabled" : ""}>${ic("square")}Stop</button>
      </div>
    </div>
    <div class="hero-pct">${(s.pct * 100).toFixed(1)}<span>%</span></div>
    ${bar(s.pct, { cls: "bar-lg mt-3" })}
    <dl class="hero-stats">
      ${stats.map(([k, v, note]) => html`<div><dt>${k}</dt><dd>${v}</dd>${note ? html`<dd class="dd-note">${note}</dd>` : ""}</div>`)}
    </dl>
  </div>`;
}

function completeHero(batch) {
  const s = batchStats(batch);
  const attention = batch.files.filter((f) => f.status === "attention").length;
  return html`<div class="hero">
    <div class="hero-glow"></div>
    <div class="complete-top">
      <div class="complete-title">
        <div class="party fade-up">${ic("partyPopper")}</div>
        <div class="min-w-0">
          <div class="text-xs medium text-primary">All done</div>
          <h1 class="hero-title tight">${batch.name}</h1>
          <p class="text-sm text-muted mt-1"><span class="mono">${fmtNum(s.done)}</span> files · <span class="mono">${(s.doneMin / 60).toFixed(1)} h</span> of audio transcribed in <span class="mono">${fmtElapsed(batch.elapsedMs)}</span>
            ${attention > 0 ? html` · <span class="text-destructive">${attention} need attention</span>` : ""}</p>
        </div>
      </div>
      <div class="complete-actions">
        <button type="button" class="btn btn-primary btn-lg btn-gradient" data-action="zip" data-id="${batch.id}">${ic("download")}Download all (ZIP)</button>
        ${batch.mode === "real"
          ? html`<button type="button" class="btn btn-outline" data-action="open-folder" data-id="${batch.id}">${ic("folderOpen")}Open folder</button>`
          : html`<div class="row gap-1-5">${batch.outputs.map((f) => html`<button type="button" class="btn btn-outline btn-sm mono text-xs" data-action="zip" data-id="${batch.id}">${f} only</button>`)}</div>`}
      </div>
    </div>
    <div class="folder-chips">${batch.groups.map((g) => html`<span>${ic("folderOpen", "text-primary")}${g}/</span>`)}</div>
    ${batch.mode === "real" ? html`<p class="saved-path">Saved on this computer in <span class="mono" title="${batch.outputDir}">${batch.outputDir}</span></p>` : ""}
  </div>`;
}

function statusStrip(batch) {
  const c = stageCounts(batch);
  const pct = (n) => (c.total ? Math.round((n / c.total) * 100) : 0);
  const items = [
    ["uploaded", "Uploaded", c.uploaded, "text-primary"],
    ["uploading", "Uploading", c.uploading, "text-info"],
    ["waiting", "Waiting", c.waiting, "text-muted"],
    ["retrying", "Retrying", c.retrying, "text-warning"],
    ["failed", "Failed", c.failed, "text-destructive"],
    ["done", "Done", c.done, "text-primary"],
  ];
  return html`<section class="card card-pad-sm">
    <div class="grid-sm-2">
      <div>
        <div class="bar-head"><span class="text-muted">Upload progress</span><span class="mono medium">${Math.round(c.uploadPct * 100)}%</span></div>
        ${bar(c.uploadPct, { tone: "info", cls: "bar-md mt-1-5" })}
      </div>
      <div>
        <div class="bar-head"><span class="text-muted">Transcribed</span><span class="mono medium">${Math.round(c.donePct * 100)}%</span></div>
        ${bar(c.donePct, { cls: "bar-md mt-1-5" })}
      </div>
    </div>
    <div class="counters">
      ${items.map(([k, label, n, cls]) => html`<button type="button" class="${cx("counter", st.filter === k && "on", k === "failed" && n > 0 && "danger")}" data-action="run-counter" data-filter="${k}" aria-pressed="${st.filter === k}">
        <div class="counter-label">${label}</div>
        <div class="counter-value"><span class="${cx(n > 0 && cls)}">${fmtNum(n)}</span><span class="counter-pct">${pct(n)}%</span></div>
      </button>`)}
    </div>
  </section>`;
}

function groupCards(batch) {
  const groups = sortByStatusGroup(batch.groups, (g) => orderGroupOf(batch.status, batch.files.filter((f) => f.group === g)));
  return html`<div class="group-cards">
    ${groups.map((g) => {
      const fs = batch.files.filter((f) => f.group === g);
      const done = fs.filter((f) => f.status === "done").length;
      const active = fs.some((f) => IN_PROGRESS.includes(f.status));
      const eta = liveEta(fs.map(toRunFile), batch.parallel);
      const failed = fs.filter((f) => f.status === "attention").length;
      const status = done === fs.length ? "complete" : active && batch.status === "running" ? "running" : batch.status === "running" ? "queued" : batch.status;
      const v = fs.length ? done / fs.length : 0;
      return html`<div class="${cx("group-stat", active && "active")}" data-key="gc-${g}">
        ${progressRing(v, { size: 52, label: `${Math.round(v * 100)}%` })}
        <div class="min-w-0">
          <div class="truncate mono text-sm medium">${g}</div>
          <div class="mono text-xs text-muted">${done} / ${fs.length} · ${modelName(batch.model)}${failed > 0 ? html`<span class="text-destructive"> · ${failed} failed</span>` : ""}</div>
          <div class="row-wrap mt-1">${batchPill(status)}${status === "running" && eta.etaMs > 0 ? html`<span class="mono text-11 text-muted">ETA ~${fmtSpan(eta.etaMs)}</span>` : ""}</div>
        </div>
      </div>`;
    })}
  </div>`;
}

function liveLane(batch) {
  const moving = batch.files.filter((f) => ["uploading", "retrying", "fetching"].includes(f.status));
  const trans = batch.files.filter((f) => f.status === "transcribing");
  return html`<section class="card">
    <div class="section-head">
      <span class="live-dot">${batch.status === "running" ? html`<span class="ping"></span>` : ""}<span></span></span>
      <h2>Happening now</h2>
      <span class="ml-auto mono text-xs text-muted">${moving.length} sending · ${trans.length} transcribing</span>
    </div>
    <div class="divide">
      ${moving.length === 0 && trans.length === 0 ? html`<div class="empty-row">${batch.status === "running" ? "Starting next files…" : "Paused - nothing is moving right now."}</div>` : ""}
      ${[...moving, ...trans.slice(0, 8)].map((f) => fileRow(f, batch, 0, "lane"))}
      ${trans.length > 8 ? html`<div class="more-row">+ ${trans.length - 8} more transcribing</div>` : ""}
    </div>
  </section>`;
}

function fileRow(f, batch, queuePos, scope) {
  const s = fileStage(f, batch.status, queuePos, Date.now());
  return html`<div class="file-row" data-key="${scope}-${f.id}">
    <div class="file-grid">
      <button type="button" class="file-name" data-action="run-preview" data-id="${f.id}">
        <div class="file-title">${f.status === "done" ? f.outName : f.name}</div>
        <div class="file-sub">${f.group} · ${fmtMB(f.sizeMB)}${f.durationMin ? ` · ${Math.round(f.durationMin)} min` : ""}${f.jobId ? ` · ${f.jobId}` : ""}</div>
      </button>
      <div class="file-pill">${stagePill(s)}</div>
      <div class="file-progress">
        ${s.key !== "done" ? (s.key === "fetching" ? shimmer() : html`<div class="bar-line">${bar(s.pct / 100, { tone: BAR_TONE[s.tone], cls: "flex-1" })}<span class="bar-pct">${s.pct}%</span></div>`) : ""}
        ${!["done", "failed", "rejected"].includes(s.key) ? html`<div class="file-detail">${s.detail}</div>` : ""}
      </div>
      <div class="file-actions">
        ${f.status === "done" ? html`
          ${batch.outputs.map((fmt) => html`<button type="button" class="btn btn-ghost btn-xs mono" data-action="run-dl" data-id="${f.id}" data-fmt="${fmt}">${ic("download")}${fmt}</button>`)}
          <button type="button" class="btn btn-outline btn-xs" data-action="run-preview" data-id="${f.id}">${ic("fileText")}Preview</button>` : ""}
        ${f.status === "attention" ? html`<button type="button" class="btn btn-outline btn-xs" data-action="run-retry" data-id="${f.id}">${ic("rotateCw")}Retry</button>` : ""}
      </div>
    </div>
    ${f.status === "attention" && f.reason ? html`<p class="fail-reason">${f.reason}</p>` : ""}
  </div>`;
}

function fileList(batch) {
  const failed = batch.files.filter((f) => f.status === "attention").length;
  const queuePos = new Map();
  let q = 0;
  batch.files.forEach((f) => { if (f.status === "queued") queuePos.set(f.id, ++q); });
  const list = batch.files.filter(MATCH[st.filter]);
  const tabs = EXTRA[st.filter] ? [...TABS, [st.filter, EXTRA[st.filter]]] : TABS;
  return html`<section id="file-list" class="card scroll-mt">
    <div class="tabs-bar">
      <div class="tabs">
        ${tabs.map(([k, label]) => html`<button type="button" class="${cx("tab", st.filter === k && "on")}" data-action="run-tab" data-filter="${k}">
          ${label}<span class="${cx("tab-count", k === "failed" && failed && "danger")}">${fmtNum(batch.files.filter(MATCH[k]).length)}</span>
        </button>`)}
      </div>
      ${failed > 0 ? html`<div class="tabs-actions">
        <button type="button" class="btn btn-outline btn-xs" data-action="run-retry-all">${ic("rotateCw")}Retry all failed</button>
        <button type="button" class="btn btn-ghost btn-xs" data-action="run-csv">${ic("fileDown")}Download failed list (CSV)</button>
      </div>` : ""}
    </div>
    <div class="divide">
      ${list.length === 0 ? html`<div class="empty-row tall">Nothing here.</div>` : ""}
      ${list.slice(0, st.limit).map((f) => fileRow(f, batch, queuePos.get(f.id) ?? 0, "list"))}
    </div>
    ${list.length > st.limit ? html`<div class="more-btn"><button type="button" class="btn btn-ghost btn-sm" data-action="run-more">Show more (${fmtNum(list.length - st.limit)} left)</button></div>` : ""}
  </section>`;
}

function activityLog(batch) {
  return html`<div class="card">
    <button type="button" class="log-trigger" data-action="run-log" aria-expanded="${st.logOpen}">
      ${ic("activity", "text-muted")}Activity log<span class="mono text-xs normal text-muted">${batch.log.length} lines</span>${ic("chevronDown", cx("ml-auto chevron", st.logOpen && "open"))}
    </button>
    ${st.logOpen ? html`<div class="log">${[...batch.log].reverse().map((l) => html`<div><span class="text-muted">${fmtClock(l.ts)}</span> ${l.text}</div>`)}</div>` : ""}
  </div>`;
}

function drawer(f, batch) {
  const s = fileStage(f, batch.status, 0, Date.now());
  const attempts = f.attempts ?? [];
  return html`<div class="sheet-overlay" data-action="run-close"></div>
  <aside class="sheet" role="dialog" aria-modal="true" aria-label="File details">
    <button type="button" class="sheet-close" data-action="run-close" aria-label="Close">${ic("x")}</button>
    <div class="sheet-header">
      <h2 class="sheet-title">${f.status === "done" ? `${f.outName}.srt` : f.name}</h2>
      <p class="sheet-desc">${f.group} · ${fmtMB(f.sizeMB)}${f.jobId ? ` · job ${f.jobId}` : ""}</p>
    </div>
    <div class="sheet-body stack-4">
      <div class="row-wrap">${stagePill(s)}<span class="mono text-xs text-muted">${s.detail}</span></div>
      ${f.status === "attention" ? html`<button type="button" class="btn btn-primary btn-sm self-start" data-action="run-retry" data-id="${f.id}">${ic("rotateCw")}Retry</button>` : ""}
      <div>
        <h3 class="text-sm semibold">Attempt history</h3>
        ${attempts.length === 0 ? html`<p class="hint mt-1">No upload attempts yet.</p>` : html`<ol class="attempts">
          ${attempts.map((a, i) => html`<li>
            <span class="mono text-muted">#${i + 1} ${fmtClock(a.ts)}</span>
            <span class="min-w-0"><span class="${cx("medium", a.outcome === "uploaded" ? "text-primary" : a.outcome === "retrying" ? "text-warning" : "text-destructive")}">${a.outcome === "uploaded" ? "Uploaded" : a.outcome === "retrying" ? "Retried" : a.outcome === "rejected" ? "Rejected" : "Failed"}</span>${a.reason ? html`<span class="text-muted"> · ${a.reason}</span>` : ""}</span>
            <span class="mono">${Math.round(a.bytesMB)} MB · ${Math.round(a.pct * 100)}%</span>
          </li>`)}
        </ol>`}
      </div>
    </div>
    ${f.status === "done" ? html`
      <div class="sheet-dl">${batch.outputs.map((fmt) => html`<button type="button" class="btn btn-outline btn-sm" data-action="run-dl" data-id="${f.id}" data-fmt="${fmt}">${ic("download")}${fmt}</button>`)}</div>
      ${previewCues(batch, f)}` : ""}
  </aside>`;
}

const fileById = (id) => currentBatch()?.files.find((f) => f.id === id);

function previewCues(batch, f) {
  if (batch.mode === "real" && !batch.outputs.includes("SRT")) return html`<p class="hint mt-4">Preview needs the SRT output.</p>`;
  const list = cuesFor(batch, f, rerender);
  if (list === null) return html`<p class="hint mt-4">${ic("loader2", "spin")} Loading transcript…</p>`;
  if (list.length === 0) return html`<p class="hint mt-4">This transcript has no subtitle lines.</p>`;
  return html`<ol class="cues">${list.map((c) => html`<li><span class="cue-ts">${fmtTs(c.start).slice(3, 8)}</span><span class="cue-text">${c.text}</span></li>`)}</ol>`;
}

handlers({
  click: {
    "run-pause": () => actions.setBatchStatus(st.batchId, "paused"),
    "open-folder": (el) => { api.openFolder(el.dataset.id).catch((e) => toast.error("Could not open the folder", { description: e.message })); },
    "run-resume": () => actions.setBatchStatus(st.batchId, "running"),
    "run-stop": () => { actions.setBatchStatus(st.batchId, "stopped"); toast("Batch stopped", { description: "Finished files are kept. Resume any time." }); },
    "run-counter": (el) => {
      const k = el.dataset.filter;
      st.filter = st.filter === k ? "all" : k;
      st.limit = 40;
      document.getElementById("file-list")?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    "run-tab": (el) => { st.filter = el.dataset.filter; st.limit = 40; },
    "run-more": () => { st.limit += 100; },
    "run-preview": (el) => { st.previewId = el.dataset.id; },
    "run-close": () => { st.previewId = null; },
    "run-retry": (el) => actions.retry(st.batchId, el.dataset.id),
    "run-retry-all": () => {
      const n = currentBatch()?.files.filter((f) => f.status === "attention").length ?? 0;
      actions.retryAll(st.batchId);
      toast(`${n} file${n > 1 ? "s" : ""} queued for retry`);
    },
    "run-csv": () => { const b = currentBatch(); if (b) saveText(failedCsv(b), `${b.name}-failed.csv`, "text/csv"); },
    "run-dl": (el) => { const b = currentBatch(); const f = fileById(el.dataset.id); if (b && f) downloadFile(b, f, el.dataset.fmt); },
    "run-log": () => { st.logOpen = !st.logOpen; },
  },
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && st.previewId) { st.previewId = null; rerender(); }
});
