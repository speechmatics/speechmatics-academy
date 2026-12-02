// Shared UI pieces: status pills, progress ring and bars, stat cards, page header, switch.
import { html, raw, cx } from "./dom.js";
import { icon } from "./icons.js";

const ic = (name, cls) => raw(icon(name, cls));

const BATCH_PILL = {
  running: { label: "Running", tone: "primary", icon: "loader2" },
  paused: { label: "Paused", tone: "warning", icon: "pause" },
  stopped: { label: "Stopped", tone: "muted", icon: "square" },
  complete: { label: "Complete", tone: "primary", icon: "checkCircle2" },
  queued: { label: "Queued", tone: "muted", icon: "clock" },
};
export function batchPill(status, label) {
  const p = BATCH_PILL[status];
  return html`<span class="pill tone-${p.tone}">${ic(p.icon, status === "running" ? "spin" : "")}${label ?? p.label}</span>`;
}

const STAGE_ICON = {
  waiting: "clock", paused: "pause", cancelled: "square", uploading: "upload", uploaded: "checkCircle2", retrying: "rotateCw",
  failed: "alertTriangle", submitted: "send", fetching: "cloudDownload", transcribing: "loader2", done: "checkCircle2", rejected: "xCircle",
};
export function stagePill(st) {
  const spin = st.key === "transcribing" || st.key === "retrying";
  return html`<span class="pill tone-${st.tone}">${ic(STAGE_ICON[st.key], spin ? "spin" : "")}${st.label}</span>`;
}

export function progressRing(value, { size = 44, stroke = 4, label = "" } = {}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const off = c * (1 - Math.min(1, Math.max(0, value)));
  return html`<div class="ring" style="width:${size}px;height:${size}px">
    <svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}" class="ring-track"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}" stroke-linecap="round" class="ring-value" stroke-dasharray="${c}" stroke-dashoffset="${off}"/></svg>
    <div class="ring-label">${label}</div>
  </div>`;
}

/** Thin progress bar; tone = primary (gradient) | info | warning | destructive | muted. */
export function bar(value, { tone = "primary", cls = "" } = {}) {
  return html`<div class="bar ${cls}"><div class="bar-fill fill-${tone}" style="width:${Math.min(100, value * 100)}%"></div></div>`;
}
export const shimmer = () => html`<div class="shimmer"><div></div></div>`;

/** Mini stacked bar: done / in progress / waiting / failed. */
export function stackBar(parts, cls = "") {
  const total = parts.reduce((a, p) => a + p.n, 0) || 1;
  return html`<div class="stackbar ${cls}" role="img" aria-label="${parts.map((p) => `${p.label} ${p.n}`).join(", ")}">
    ${parts.map((p) => (p.n > 0 ? html`<div class="${p.cls}" style="width:${(p.n / total) * 100}%"></div>` : ""))}
  </div>`;
}

export function statCard({ label, value, sub, iconName }) {
  return html`<div class="stat-card">
    <div class="stat-label">${iconName ? ic(iconName) : ""}${label}</div>
    <div class="stat-value">${value}</div>
    ${sub ? html`<div class="stat-sub">${sub}</div>` : ""}
  </div>`;
}

export function pageHeader(title, desc, right = "") {
  return html`<div class="page-header">
    <div class="min-w-0"><h1>${title}</h1>${desc ? html`<p>${desc}</p>` : ""}</div>${right}
  </div>`;
}

/** Toggle switch. Clicking dispatches data-action with the given data attributes. */
export function toggle(on, action, label, extra = "") {
  return html`<button type="button" role="switch" aria-checked="${on ? "true" : "false"}" aria-label="${label}" class="${cx("switch", on && "on")}" data-action="${action}" ${raw(extra)}><span></span></button>`;
}

export { ic };
