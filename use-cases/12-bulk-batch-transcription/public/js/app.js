// Entry point: app shell (sidebar + top bar), hash router and the render loop.
import { html, morph, cx } from "./dom.js";
import { bindEvents, handlers, rerender, setRenderer, ui } from "./events.js";
import { getState, startSimulation, startSync, subscribe } from "./store.js";
import { apiKey, isDark, isDemo, onPrefs, setDark } from "./prefs.js";
import { ic } from "./components.js";
import { renderNewBatch } from "./views/new-batch.js";
import { renderBatches } from "./views/batches.js";
import { renderBatchRun } from "./views/batch-run.js";
import { renderSettings } from "./views/settings.js";

const NAV = [
  { title: "New batch", href: "#/new", icon: "plus" },
  { title: "Batches", href: "#/batches", icon: "folderKanban" },
  { title: "Settings", href: "#/settings", icon: "settings" },
];

const shell = { collapsed: false, mobileOpen: false };

function route() {
  const h = location.hash.replace(/^#/, "") || "/new";
  const run = /^\/batches\/(.+)$/.exec(h);
  if (run) return { name: "run", id: decodeURIComponent(run[1]), title: "Batch progress" };
  if (h.startsWith("/batches")) return { name: "batches", title: "Batches" };
  if (h.startsWith("/settings")) return { name: "settings", title: "Settings" };
  return { name: "new", title: "New batch" };
}

function sidebar(r) {
  const demo = isDemo();
  const visible = getState().batches.filter((b) => demo || b.mode === "real");
  const running = visible.filter((b) => b.status === "running").length;
  const attention = visible.reduce((a, b) => a + b.files.filter((f) => f.status === "attention").length, 0);
  const active = (href) => (href === "#/new" ? r.name === "new" : href === "#/batches" ? r.name === "batches" || r.name === "run" : r.name === "settings");
  const dark = isDark();
  return html`<aside class="sidebar" aria-label="Main navigation">
    <div class="sidebar-header">
      <a href="#/new" class="brand" title="Speechmatics Bulk Transcribe">
        <svg viewBox="0 0 32 32" class="brand-mark" aria-hidden="true"><rect width="32" height="32" rx="8" class="mark-bg"/><g class="mark-fg"><rect x="7" y="13" width="3" height="6" rx="1.5"/><rect x="12" y="9" width="3" height="14" rx="1.5"/><rect x="17" y="6" width="3" height="20" rx="1.5"/><rect x="22" y="11" width="3" height="10" rx="1.5"/></g></svg>
        <div class="brand-full">
          <img src="assets/logo-speechmatics-black.svg" alt="Speechmatics" width="447" height="48" class="logo-light">
          <img src="assets/logo-speechmatics-white.svg" alt="Speechmatics" width="447" height="48" class="logo-dark">
          <div class="brand-sub">Bulk Transcribe</div>
        </div>
      </a>
    </div>
    <nav class="sidebar-content">
      <ul class="menu">
        ${NAV.map((it) => html`<li><a href="${it.href}" class="${cx("menu-btn", active(it.href) && "active")}" title="${it.title}" data-action="nav">
          ${ic(it.icon)}<span class="menu-label">${it.title}</span>
          ${it.href === "#/batches" && attention > 0 ? html`<span class="nav-badge danger" title="Needs attention" aria-label="${attention} need attention">${attention}</span>` : ""}
          ${it.href === "#/batches" && running > 0 ? html`<span class="${cx("nav-badge running", attention === 0 && "push")}"><span class="dot pulse"></span>${running}</span>` : ""}
        </a></li>`)}
      </ul>
    </nav>
    <div class="sidebar-footer">
      <button type="button" class="menu-btn" data-action="toggle-theme" title="Toggle theme">
        ${ic(dark ? "sun" : "moon")}<span class="menu-label">${dark ? "Light mode" : "Dark mode"}</span>
      </button>
    </div>
  </aside>`;
}

function headerBadge() {
  const k = apiKey();
  if (isDemo()) return html`<span class="header-badge warn">demo mode</span>`;
  if (getState().serverDown) return html`<span class="header-badge warn" title="Start it with: python server.py">local server not answering</span>`;
  if (k.source === "env") return html`<span class="header-badge"><span class="dot"></span>key from .env</span>`;
  if (k.key) return html`<span class="header-badge"><span class="dot"></span>key …${k.last4}</span>`;
  return html`<a href="#/settings" class="header-badge link">Add API key</a>`;
}

function view(r) {
  if (r.name === "batches") return renderBatches();
  if (r.name === "run") return renderBatchRun(r.id);
  if (r.name === "settings") return renderSettings();
  return renderNewBatch();
}

function render() {
  const r = route();
  document.title = `${r.title} - Speechmatics Bulk Transcribe`;
  morph(document.getElementById("app"), html`<div class="${cx("shell", shell.collapsed && "collapsed", shell.mobileOpen && "mobile-open")}">
    <div class="sidebar-gap"></div>
    ${sidebar(r)}
    <div class="sidebar-backdrop" data-action="close-nav"></div>
    <div class="main-col">
      <header class="topbar">
        <button type="button" class="btn btn-ghost btn-icon-sm" data-action="toggle-sidebar" aria-label="Toggle sidebar">${ic("panelLeft")}</button>
        <span class="topbar-title">Speechmatics Batch API</span>
        ${headerBadge()}
      </header>
      <main data-key="${r.name === "run" ? `run-${r.id}` : r.name}">${view(r)}</main>
    </div>
  </div>`);
}

handlers({
  click: {
    "toggle-theme": () => setDark(!isDark()),
    "toggle-sidebar": () => {
      if (window.matchMedia("(max-width: 767px)").matches) shell.mobileOpen = !shell.mobileOpen;
      else shell.collapsed = !shell.collapsed;
    },
    "close-nav": () => { shell.mobileOpen = false; },
    nav: () => { shell.mobileOpen = false; },
  },
});

// ---------- boot ----------
document.documentElement.classList.toggle("dark", isDark());
setRenderer(render);
bindEvents(document);
subscribe(rerender);
onPrefs(rerender);
window.addEventListener("hashchange", () => { ui.popover = null; shell.mobileOpen = false; window.scrollTo(0, 0); rerender(); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && ui.popover) { ui.popover = null; rerender(); }
  if (e.key === "b" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); shell.collapsed = !shell.collapsed; rerender(); }
});
startSimulation();
startSync();
render();
