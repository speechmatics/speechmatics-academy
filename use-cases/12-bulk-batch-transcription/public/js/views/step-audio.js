// Step 1 "Add audio": folders on this computer (read from disk by the local server) or links.
import { html, cx } from "../dom.js";
import { handlers } from "../events.js";
import { ic } from "../components.js";
import { actions, getState, nextGroupName, nextId } from "../store.js";
import { fmtDur, fmtMB, fmtNum } from "../format.js";
import { toast } from "../toast.js";
import { isDemo } from "../prefs.js";
import { rerender } from "../events.js";
import { api } from "../api.js";

const st = {
  tab: "folders",
  folderPath: "",
  folderError: "",
  adding: false,
  pathOpen: false,
  url: "",
  manyOpen: false,
  many: "",
  linkGroup: "",
  privateOpen: false,
  closedGroups: new Set(),
};

export function renderStepAudio() {
  const { draft } = getState();
  const tabs = [
    ["folders", "Folders on this computer", "hardDrive", "Read straight from disk"],
    ["link", "From a link (fetch)", "link2", "S3, Azure Blob, GCS, HTTPS"],
  ];
  return html`<div class="stack-6">
    <div class="source-tabs" role="tablist">
      ${tabs.map(([k, label, iconName, sub]) => html`<button type="button" role="tab" aria-selected="${st.tab === k}" class="${cx("source-tab", st.tab === k && "active")}" data-action="audio-tab" data-tab="${k}">
        <span class="source-tab-icon">${ic(iconName)}</span>
        <span class="min-w-0"><span class="source-tab-label">${label}</span><span class="source-tab-sub">${sub}</span></span>
      </button>`)}
    </div>
    ${st.tab === "folders" ? folderPane() : linkPane()}
    ${draft.length > 0 ? draftGroups() : ""}
  </div>`;
}

function folderPane() {
  const busy = !!st.adding;
  return html`<div class="folder-pane">
    <div class="icon-tile">${ic("folderInput")}</div>
    <h3>Add audio files or whole folders</h3>
    <p class="pane-desc">Each folder becomes its own batch group. WAV, MP3, FLAC, M4A and more - each file under 1 GB.</p>
    <div class="pane-actions">
      <button type="button" class="btn btn-outline" data-action="browse-files" ${busy ? "disabled" : ""}>${ic("fileAudio")}Browse files</button>
      <button type="button" class="btn btn-outline" data-action="add-folder" ${busy ? "disabled" : ""}>${ic("folderOpen")}Browse folder</button>
      ${isDemo() ? html`<button type="button" class="btn btn-ghost text-primary" data-action="load-sample">${ic("sparkles")}Load sample archive</button>` : ""}
    </div>
    ${st.adding ? html`<p class="folder-note">${ic("loader2", "spin")}${st.adding}</p>` : ""}
    ${st.folderError ? html`<p class="folder-error">${ic("xCircle")}${st.folderError}</p>` : ""}
    ${st.pathOpen
      ? html`<div class="folder-row">
          <input class="input mono text-xs" placeholder="D:\\Archive\\Batch_1" value="${st.folderPath}" data-input="folder-path" data-keydown="folder-key" aria-label="Folder path" spellcheck="false" autocomplete="off">
          <button type="button" class="btn btn-primary" data-action="add-folder" ${busy || !st.folderPath.trim() ? "disabled" : ""}>${ic("folderPlus")}Add folder</button>
        </div>`
      : html`<button type="button" class="link-btn mt-2" data-action="path-open">or paste a folder path</button>`}
    <p class="folder-note">${ic("server")}The files are read straight from disk - nothing is copied or uploaded through the browser. Pick a parent folder (like an archive split into Batch_1, Batch_2…) to add each subfolder as its own batch.</p>
  </div>`;
}

function linkPane() {
  const { draft, settings } = getState();
  const groups = [...new Set(draft.map((f) => f.group))];
  const manyCount = st.many.split(/\s+/).filter(Boolean).length;
  return html`<div class="card link-pane stack-4">
    <div class="callout">${ic("cloudDownload")}<p>Speechmatics fetches the audio directly from your storage - nothing is uploaded from this computer, which is much faster for large archives.</p></div>
    <div class="link-row">
      <input class="input mono text-xs" value="${st.url}" data-input="link-url" data-keydown="link-key" placeholder="https://storage.example.com/archive/episode-01-EN-VO.wav?X-Amz-Signature=..." aria-label="Audio URL">
      <button type="button" class="btn btn-primary" data-action="link-add" ${st.url ? "" : "disabled"}>Add</button>
    </div>
    <div class="link-tools">
      <button type="button" class="btn btn-outline btn-sm" data-action="link-many">${ic("listPlus")}Paste many</button>
      <label class="btn btn-outline btn-sm">${ic("fileSpreadsheet")}Import CSV<input type="file" accept=".csv,text/csv" hidden data-change="link-csv"></label>
      <span class="hint">CSV columns: <span class="mono">url</span>, optional <span class="mono">output name</span></span>
      <label class="add-to">Add to
        <select class="select-sm" data-change="link-group">
          <option value="" ${st.linkGroup === "" ? "selected" : ""}>New group</option>
          ${groups.map((g) => html`<option value="${g}" ${st.linkGroup === g ? "selected" : ""}>${g}</option>`)}
        </select>
      </label>
    </div>
    ${st.manyOpen ? html`<div class="fade-up stack-2">
      <textarea class="textarea mono text-xs" rows="5" data-input="link-many-text" placeholder="One URL per line&#10;https://.../episode-01-EN-VO.wav&#10;https://.../episode-02-EN-VO.wav">${st.many}</textarea>
      <div class="row-end">
        <button type="button" class="btn btn-ghost btn-sm" data-action="link-many">Cancel</button>
        <button type="button" class="btn btn-primary btn-sm" data-action="link-many-add">Add ${manyCount || ""} links</button>
      </div>
    </div>` : ""}
    <div>
      <button type="button" class="collapsible-trigger" data-action="link-private" aria-expanded="${st.privateOpen}">
        ${ic("lock", "text-muted")}Private storage <span class="hint">(optional)</span>${ic("chevronDown", cx("ml-auto chevron", st.privateOpen && "open"))}
      </button>
      ${st.privateOpen ? html`<div class="stack-3 pt-3">
        <p class="hint">Pre-signed links (S3, Azure Blob, Google Cloud Storage) usually need no header.</p>
        <div class="grid-2">
          <input class="input mono text-xs" placeholder="Header name, e.g. Authorization" value="${settings.authHeaderName}" data-input="auth-name">
          <input class="input mono text-xs" type="password" placeholder="Header value" value="${settings.authHeaderValue}" data-input="auth-value" autocomplete="off">
        </div>
      </div>` : ""}
    </div>
  </div>`;
}

function draftGroups() {
  const { draft, folders } = getState();
  const groups = new Map();
  draft.forEach((f) => groups.set(f.group, [...(groups.get(f.group) ?? []), f]));
  return html`<div class="stack-3">
    <div class="row-between">
      <h3 class="text-sm semibold">${groups.size} batch group${groups.size > 1 ? "s" : ""} · <span class="mono normal">${fmtNum(draft.length)}</span> files</h3>
      <button type="button" class="btn btn-ghost btn-sm" data-action="clear-draft">${ic("trash2")}Clear all</button>
    </div>
    ${[...groups.entries()].map(([g, files]) => {
      const open = !st.closedGroups.has(g);
      return html`<div class="group-card fade-up" data-key="g-${g}">
        <div class="group-head">
          <button type="button" class="group-toggle" data-action="toggle-group" data-group="${g}" aria-expanded="${open}">
            ${ic("chevronDown", cx("chevron-side", !open && "closed"))}
            ${ic(files[0].source === "link" ? "link2" : "folderOpen", "text-primary")}
            <span class="group-name">${g}</span>
            ${folders[g] ? html`<span class="group-path" title="${folders[g]}">${folders[g]}</span>` : ""}
            <span class="group-meta"><span class="mono">${files.length}</span> files · <span class="mono">${fmtMB(files.reduce((a, f) => a + f.sizeMB, 0))}</span></span>
          </button>
          <button type="button" class="btn btn-ghost btn-icon-sm" aria-label="Remove ${g}" data-action="remove-group" data-group="${g}">${ic("x")}</button>
        </div>
        ${open ? html`<div class="table-wrap">
          <table class="file-table">
            <thead><tr><th>Name</th><th>Size</th><th>Duration</th><th>Format</th><th class="w-10"></th></tr></thead>
            <tbody>
              ${files.map((f) => html`<tr data-key="${f.id}">
                <td class="name-cell"><div class="name-inner">
                  ${f.source === "link" ? ic("link2", "text-info") : ic("fileAudio", "text-muted")}
                  <span class="truncate mono text-xs">${f.name}</span>
                  ${f.validation ? validation(f.validation) : ""}
                </div></td>
                <td class="mono text-xs nowrap">${f.sizeMB ? fmtMB(f.sizeMB) : "-"}</td>
                <td class="mono text-xs nowrap">${f.durationMin ? fmtDur(f.durationMin) : html`<span class="text-muted">${f.validation === "unreachable" ? "-" : "reading…"}</span>`}</td>
                <td class="mono text-xs text-muted">${f.format}</td>
                <td class="px-2"><button type="button" class="btn btn-ghost btn-icon-sm" aria-label="Remove ${f.name}" data-action="remove-file" data-id="${f.id}">${ic("x")}</button></td>
              </tr>`)}
            </tbody>
          </table>
        </div>` : ""}
      </div>`;
    })}
  </div>`;
}

function validation(v) {
  if (v === "checking") return html`<span class="validation">${ic("loader2", "spin")}checking</span>`;
  if (v === "reachable") return html`<span class="validation text-primary">${ic("checkCircle2")}reachable</span>`;
  return html`<span class="validation text-destructive">${ic("xCircle")}unreachable</span>`;
}

// ---------- links ----------
function linkDraft(url, group, outName) {
  const clean = url.trim();
  let name = clean.split("?")[0].split("/").pop() || "audio.wav";
  try { name = decodeURIComponent(name); } catch { /* keep as is */ }
  return {
    id: nextId(), name, sizeMB: 0, durationMin: null, format: (name.split(".").pop() ?? "WAV").toUpperCase(),
    source: "link", group, url: clean, validation: "checking", ...(outName ? { outName } : {}),
  };
}
function addLinks(urls) {
  const g = st.linkGroup || nextGroupName();
  if (!st.linkGroup) st.linkGroup = g;
  const ok = urls.filter((u) => /^(https?|s3|gs):\/\//i.test(u.url.trim()));
  if (ok.length < urls.length) toast(`${urls.length - ok.length} line${urls.length - ok.length > 1 ? "s" : ""} skipped - not a link`);
  actions.addDraft(ok.map((u) => linkDraft(u.url, g, u.out)));
}

/** Adds the typed path, or - with the box empty - opens the folder picker on this computer. */
async function addFolder() {
  if (st.adding) return false;
  st.folderError = "";
  let paths = [st.folderPath.trim()].filter(Boolean);
  if (!paths.length) {
    if (isDemo()) {
      paths = [nextDemoFolder()];
    } else {
      st.adding = "Choose a folder…";
      rerender();
      try {
        const picked = await api.pickFolder();
        paths = picked.folders;
      } catch (e) {
        st.adding = false;
        st.folderError = e.message;
        if (e.status === 501) st.pathOpen = true; // no picker on this machine: offer the path box
        rerender();
        return false;
      }
      if (!paths.length) { st.adding = false; rerender(); return false; } // canceled
    }
  }
  st.adding = "Reading folder…";
  rerender();
  const added = [];
  for (const path of paths) {
    const r = await actions.addFolder(path);
    if (r.error) { st.folderError = r.error; continue; }
    added.push(r);
  }
  st.adding = false;
  if (added.length) {
    st.folderPath = "";
    const files = added.reduce((a, r) => a + r.count, 0);
    toast.success(added.length === 1 ? `Added ${added[0].group}` : `Added ${added.length} folders`, {
      description: added.length === 1 ? `${files} audio files found` : `${added.map((r) => r.group).join(", ")} - ${files} audio files`,
    });
  }
  rerender();
  return added.length > 0;
}

/** The file picker: chosen files are grouped by the folder they are in. */
async function browseFiles() {
  if (st.adding) return;
  st.folderError = "";
  if (isDemo()) { void addFolder(); return; }
  st.adding = "Choose files…";
  rerender();
  let picked;
  try {
    picked = await api.pickFiles();
  } catch (e) {
    st.adding = false;
    st.folderError = e.message;
    if (e.status === 501) st.pathOpen = true;
    rerender();
    return;
  }
  if (!picked.groups.length) { st.adding = false; rerender(); return; }
  st.adding = "Reading files…";
  rerender();
  let files = 0;
  for (const g of picked.groups) {
    const r = await actions.addFolder(g.path, g.keys);
    if (r.error) st.folderError = r.error;
    else files += r.count;
  }
  st.adding = false;
  if (files) toast.success(`Added ${files} file${files > 1 ? "s" : ""}`);
  rerender();
}

/** Demo mode has no real disk to browse: the next made-up archive folder. */
function nextDemoFolder() {
  const used = new Set(Object.values(getState().folders));
  let n = 1;
  while (used.has(`D:\\Archive\\Batch_${n}`)) n++;
  return `D:\\Archive\\Batch_${n}`;
}

handlers({
  click: {
    "audio-tab": (el) => { st.tab = el.dataset.tab; },
    "add-folder": () => { void addFolder(); },
    "browse-files": () => { void browseFiles(); },
    "path-open": () => { st.pathOpen = true; },
    "load-sample": () => { actions.loadSample(); st.folderError = ""; },
    "link-add": () => { if (st.url) { addLinks([{ url: st.url }]); st.url = ""; } },
    "link-many": () => { st.manyOpen = !st.manyOpen; },
    "link-many-add": () => { addLinks(st.many.split(/\s+/).filter(Boolean).map((u) => ({ url: u }))); st.many = ""; st.manyOpen = false; },
    "link-private": () => { st.privateOpen = !st.privateOpen; },
    "clear-draft": () => { actions.clearDraft(); st.linkGroup = ""; },
    "toggle-group": (el) => {
      const g = el.dataset.group;
      st.closedGroups.has(g) ? st.closedGroups.delete(g) : st.closedGroups.add(g);
    },
    "remove-group": (el) => { actions.removeGroup(el.dataset.group); if (st.linkGroup === el.dataset.group) st.linkGroup = ""; },
    "remove-file": (el) => actions.removeDraft(el.dataset.id),
  },
  input: {
    "folder-path": (el) => { st.folderPath = el.value; st.folderError = ""; },
    "link-url": (el) => { st.url = el.value; },
    "link-many-text": (el) => { st.many = el.value; },
    "auth-name": (el) => actions.setSettings({ authHeaderName: el.value }),
    "auth-value": (el) => actions.setSettings({ authHeaderValue: el.value }),
  },
  change: {
    "link-group": (el) => { st.linkGroup = el.value; },
    "link-csv": (el) => {
      const file = el.files?.[0];
      el.value = "";
      if (!file) return;
      file.text().then((text) => {
        const rows = text.split(/\r?\n/).map((l) => l.split(",").map((c) => c.trim().replace(/^"|"$/g, "")));
        addLinks(rows.filter((r) => r[0] && r[0].toLowerCase() !== "url").map((r) => ({ url: r[0], ...(r[1] ? { out: r[1] } : {}) })));
      });
    },
  },
  keydown: {
    "folder-key": (el, e) => { if (e.key === "Enter" && st.folderPath.trim()) void addFolder().then((ok) => { if (ok) el.value = ""; }); },
    "link-key": (el, e) => { if (e.key === "Enter" && st.url) { addLinks([{ url: st.url }]); st.url = ""; el.value = ""; } },
  },
});
