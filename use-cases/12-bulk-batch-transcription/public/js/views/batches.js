// Batches page: every batch with progress, ordered by status group.
import { html } from "../dom.js";
import { handlers } from "../events.js";
import { batchPill, ic, pageHeader, progressRing, stackBar } from "../components.js";
import { batchStats, getState } from "../store.js";
import { fmtDate, fmtDay, fmtNum } from "../format.js";
import { modelName } from "../languages.js";
import { sortBatches } from "../ordering.js";
import { fmtMoney, isDemo, pricing, rateFor } from "../prefs.js";
import { toast } from "../toast.js";
import { api } from "../api.js";

const failedChip = (n) => html`<span class="pill tone-destructive">${ic("alertCircle")}${n} failed</span>`;

function dateCell(ts) {
  if (!ts) return html`<span class="col-lg date-cell">-</span>`;
  return html`<span class="col-lg date-cell" title="${fmtDate(ts)}"><span class="date-short">${fmtDay(ts)}</span><span class="date-long">${fmtDate(ts)}</span></span>`;
}

export function renderBatches() {
  const demo = isDemo();
  const p = pricing();
  const batches = sortBatches(getState().batches.filter((b) => demo || b.mode === "real"));
  return html`<div class="page page-6xl">
    ${pageHeader("Batches", "Running and past transcription batches.", html`<a href="#/new" class="btn btn-primary">${ic("plus")}New batch</a>`)}
    <div class="card table-card mt-8">
      <div class="table-scroll"><div class="batch-table">
        <div class="batch-row batch-head">
          <span>Name</span><span>Source</span><span>Model</span><span>Files</span><span>Hours</span><span>Est. cost</span><span>Status</span><span>Started</span><span>Finished</span><span></span>
        </div>
        <div class="divide">
          ${batches.length === 0 ? html`<div class="empty-row">No batches yet. Start one from New batch.</div>` : ""}
          ${batches.map((b) => {
            const s = batchStats(b);
            const n = (fn) => b.files.filter(fn).length;
            const failed = n((f) => f.status === "attention");
            const parts = [
              { label: "Done", n: s.done, cls: "seg-done" },
              { label: "Uploading", n: n((f) => ["uploading", "retrying", "fetching", "transcribing"].includes(f.status)), cls: "seg-active" },
              { label: "Waiting", n: n((f) => f.status === "queued"), cls: "seg-wait" },
              { label: "Failed", n: failed, cls: "seg-failed" },
            ];
            const rate = rateFor(p, b.model);
            const hours = s.totalMin / 60;
            const pills = html`${batchPill(b.status)}${failed > 0 ? failedChip(failed) : ""}`;
            return html`<div class="batch-row" data-key="${b.id}">
              <div class="batch-name">
                ${progressRing(s.pct, { size: 38, stroke: 3.5, label: Math.round(s.pct * 100) })}
                <div class="min-w-0">
                  <a href="#/batches/${encodeURIComponent(b.id)}" class="batch-link">${b.name}</a>
                  <div class="batch-sub">${b.source} · ${modelName(b.model)} · ${fmtNum(s.total)} files · ${hours.toFixed(1)} h · ${fmtDate(b.startedAt)}</div>
                </div>
              </div>
              <span class="col-lg text-sm">${b.source}</span>
              <span class="col-lg text-sm">${modelName(b.model)}</span>
              <span class="col-lg mono text-sm">${fmtNum(s.total)}</span>
              <span class="col-lg mono text-sm">${hours.toFixed(1)}</span>
              <span class="col-lg mono text-sm" title="Estimate">${rate === null ? "-" : `~${fmtMoney(hours * rate, p.currency)}`}</span>
              <span class="col-lg status-cell">
                <span class="pill-row">${pills}</span>
                <span class="mini-progress">${stackBar(parts, "w-12")}<span>${Math.round(s.pct * 100)}%</span></span>
              </span>
              ${dateCell(b.startedAt)}
              ${dateCell(b.finishedAt)}
              <div class="batch-actions">
                <span class="pill-row mobile-only">${pills}</span>
                <a href="#/batches/${encodeURIComponent(b.id)}" class="btn btn-outline btn-sm push-lg">Open</a>
                <button type="button" class="btn btn-ghost btn-sm" title="Download all finished transcripts (ZIP)" aria-label="Download ZIP" data-action="zip" data-id="${b.id}" ${s.done === 0 ? "disabled" : ""}>${ic("download")}ZIP</button>
              </div>
            </div>`;
          })}
        </div>
      </div></div>
    </div>
  </div>`;
}

handlers({
  click: {
    // Shared by the Batches table and the run screen's completion card
    zip: (el) => {
      if (isDemo()) return toast("Preparing ZIP…", { description: "Demo mode - real batches download every finished transcript." });
      const a = document.createElement("a");
      a.href = api.zipUrl(el.dataset.id);
      a.click();
      toast("Preparing ZIP…", { description: "One folder per batch folder, with srt, txt and json inside." });
    },
  },
});
