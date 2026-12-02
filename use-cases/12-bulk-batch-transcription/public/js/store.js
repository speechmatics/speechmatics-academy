// App state: the batch being drafted, its settings, and the batches.
// Real batches come from the local Python server (polled while the page is open); demo mode swaps in
// simulated batches with a fake run loop, so the app can be explored without a key or audio files.

import { formatOf, jobId, outputName, rand } from "./format.js";
import { liveEta, totalHours } from "./estimate.js";
import { isDemo, loadDefaults, saveDefaults, setEnvKey } from "./prefs.js";
import { featurePayload } from "./features.js";
import { api } from "./api.js";
import { toast } from "./toast.js";

const defaultSettings = {
  language: "English",
  model: "melia-1",
  languageHints: [],
  outputs: { srt: true, txt: true, json: true },
  speakers: false,
  renameFrom: "VO",
  renameTo: "AS",
  parallel: 4,
  authHeaderName: "",
  authHeaderValue: "",
  measuredMBps: undefined,
};

const listeners = new Set();
export const subscribe = (fn) => listeners.add(fn);
let state = null;

let uid = 0;
export const nextId = () => `f${Date.now().toString(36)}${(uid++).toString(36)}`;

const prefixes = ["episode", "episode", "episode", "interview", "podcast", "lecture"];
function sampleName(i) {
  const p = prefixes[i % prefixes.length] ?? "episode";
  return `${p}-${String(i + 1).padStart(2, "0")}-EN-VO.wav`;
}

// ---------- seed data ----------
function makeSeedBatch(id, name, groupsCount, total, doneCount, status, ageMs, source) {
  const now = Date.now();
  const groups = Array.from({ length: groupsCount }, (_, i) => `Batch_${i + 1}`);
  const per = Math.ceil(total / groupsCount);
  const files = Array.from({ length: total }, (_, i) => {
    const group = groups[Math.min(groupsCount - 1, Math.floor(i / per))];
    const n = sampleName(i % per);
    const done = i < doneCount || status === "complete";
    return {
      id: `${id}-${i}`,
      name: n,
      outName: outputName(n, "VO", "AS"),
      sizeMB: Math.round(rand(780, 1020)),
      durationMin: rand(43, 58),
      source: source === "Link" ? "link" : source === "Upload" ? "upload" : i % 3 === 0 ? "link" : "upload",
      group,
      status: done ? "done" : "queued",
      progress: done ? 1 : 0,
      speed: 0,
      stageStart: 0,
      transcribeFor: rand(8000, 22000),
      ...(done ? { jobId: jobId(), doneAt: now - ageMs + (ageMs * i) / total } : {}),
    };
  });
  return {
    id, name, source, groups, files, status,
    startedAt: now - ageMs,
    ...(status === "complete" ? { finishedAt: now - ageMs / 6 } : {}),
    elapsedMs: status === "complete" ? (ageMs * 5) / 6 : ageMs,
    parallel: 4,
    outputs: ["SRT", "TXT", "JSON"],
    log: [],
    mode: "demo",
    model: "melia-1",
    cfg: { language: "en", languageName: "English", hints: [], speakers: false },
  };
}

function seed() {
  const running = makeSeedBatch("archive-2026-12", "Archive December", 3, 1000, 312, "running", 1000 * 60 * 60 * 5.4, "Mixed");
  // A varied per-folder picture: Batch_1 mostly done, Batch_2 started, Batch_3 still waiting.
  running.files.forEach((f, i) => {
    if (f.group === "Batch_1" && i < 330) { f.status = "done"; f.progress = 1; f.jobId ??= jobId(); }
    else if (f.group !== "Batch_1" && f.status === "done") { f.status = "queued"; f.progress = 0; delete f.jobId; }
  });
  const g2 = running.files.filter((f) => f.group === "Batch_2");
  g2.slice(0, 12).forEach((f) => { f.status = "done"; f.progress = 1; f.jobId = jobId(); });
  const a1 = g2[14];
  a1.status = "attention";
  a1.reason = "Connection dropped - we checked and no job was created, safe to retry.";
  a1.progress = 0.63; a1.failedPct = 0.63;
  a1.attempts = [1, 2, 3].map((n) => ({ ts: Date.now() - (4 - n) * 90_000, bytesMB: a1.sizeMB * (0.2 * n + 0.03), pct: 0.2 * n + 0.03, outcome: n < 3 ? "retrying" : "failed", reason: "Connection dropped." }));
  const a2 = g2[15];
  a2.status = "attention";
  a2.source = "link";
  a2.reason = "The link returned 403 Forbidden - the pre-signed URL may have expired. Refresh the link and retry.";
  a2.attempts = [{ ts: Date.now() - 120_000, bytesMB: 0, pct: 0, outcome: "failed", reason: a2.reason }];
  running.log = [{ ts: Date.now() - 4000, text: "[ 330/1000] resumed - 330 finished files skipped" }];

  const saved = loadDefaults();
  return {
    draft: [],
    folders: {}, // group name -> folder path on disk
    settings: { ...defaultSettings, ...(saved ?? {}), authHeaderValue: "", measuredMBps: undefined },
    demoBatches: [
      running,
      makeSeedBatch("pilot-11", "Pilot interviews", 1, 40, 40, "complete", 1000 * 60 * 60 * 30, "Upload"),
      makeSeedBatch("meetings-q3", "Meetings Q3", 2, 120, 120, "complete", 1000 * 60 * 60 * 72, "Link"),
    ],
    realBatches: [], // from the server
    serverDown: false,
  };
}

function raw() {
  if (!state) state = seed();
  return state;
}
/** The state the views read; `batches` is the demo list in demo mode, otherwise the server's. */
export function getState() {
  const s = raw();
  return { ...s, batches: isDemo() ? s.demoBatches : s.realBatches };
}
function set(fn) {
  state = fn(raw());
  listeners.forEach((l) => l());
}
function updateBatch(id, fn) {
  set((s) => ({ ...s, demoBatches: s.demoBatches.map((b) => (b.id === id ? fn(b) : b)) }));
}
/** Puts a batch snapshot from the server into the list (newest first). */
function mergeReal(snap) {
  set((s) => ({ ...s, realBatches: [snap, ...s.realBatches.filter((b) => b.id !== snap.id)].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)) }));
  return snap;
}
const linkHeader = (s) => (s.authHeaderName && s.authHeaderValue ? `${s.authHeaderName}: ${s.authHeaderValue}` : null);
function persistDefaults(s) {
  const { authHeaderValue: _v, measuredMBps: _m, ...keep } = s;
  saveDefaults(keep);
}

/** Next free "Batch_N" name for a new link group. */
export function nextGroupName() {
  const groups = new Set(getState().draft.map((f) => f.group));
  let n = 1;
  while (groups.has(`Batch_${n}`)) n++;
  return `Batch_${n}`;
}

function hash(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

// ---------- actions ----------
export const actions = {
  /**
   * Adds a folder on this computer as one batch group. The local Python server lists the folder and
   * reads each file's length from its header; demo mode invents a plausible set of WAV files instead.
   * Resolves to { group, count } or { error }.
   */
  async addFolder(rawPath, include = null) {
    const path = rawPath.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "");
    if (!/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(path)) return { error: "Enter a full folder path, for example D:\\Archive\\Batch_1" };
    const s = getState();
    if (Object.values(s.folders).some((p) => p.toLowerCase() === path.toLowerCase())) return { error: "That folder is already in this batch." };
    if (!isDemo()) {
      let scan;
      try {
        scan = await api.scanFolder(path, s.settings.renameFrom, s.settings.renameTo);
      } catch (e) {
        return { error: e.message };
      }
      if (include) scan.files = scan.files.filter((f) => include.includes(f.key)); // Browse files: only the chosen ones
      if (!scan.files.length) return { error: `No audio files found in ${path}` };
      const leaf = scan.group || "Folder";
      let group = leaf, n = 2;
      while (getState().draft.some((f) => f.group === group)) group = `${leaf}_${n++}`;
      const files = scan.files.map((f) => ({
        id: nextId(), key: f.key, name: f.name, sizeMB: f.sizeMB, durationMin: f.durationMin,
        format: f.format || formatOf(f.name), source: "upload", group,
        ...(f.supported ? {} : { unsupported: true }), ...(f.overLimit ? { overLimit: true } : {}),
      }));
      set((st) => ({ ...st, draft: [...st.draft, ...files], folders: { ...st.folders, [group]: scan.path } }));
      return { group, count: files.length };
    }
    if (/missing|notfound/i.test(path)) return { error: `Folder not found: ${path}` };
    const leaf = path.split(/[\\/]/).pop() || "Folder";
    let group = leaf, n = 2;
    while (s.draft.some((f) => f.group === group)) group = `${leaf}_${n++}`;
    const count = 6 + (hash(path) % 9);
    const files = Array.from({ length: count }, (_, i) => ({
      id: nextId(), name: sampleName(i), sizeMB: Math.round(rand(780, 1020)), durationMin: null,
      format: "WAV", source: "upload", group,
    }));
    set((st) => ({ ...st, draft: [...st.draft, ...files], folders: { ...st.folders, [group]: path } }));
    // Durations arrive a moment later, like reading WAV headers.
    files.forEach((f) => setTimeout(() => actions.patchDraft(f.id, { durationMin: rand(43, 58) }), rand(300, 1400)));
    return { group, count };
  },
  addDraft(files) {
    set((s) => ({ ...s, draft: [...s.draft, ...files] }));
    if (!isDemo()) {
      const header = linkHeader(raw().settings);
      files.filter((f) => f.source === "link").forEach((f) => {
        api.checkLink(f.url, header)
          .then((r) => actions.patchDraft(f.id, { validation: r.reachable ? "reachable" : "unreachable", ...(r.sizeBytes ? { sizeMB: r.sizeBytes / 1_000_000 } : {}) }))
          .catch(() => actions.patchDraft(f.id, { validation: "unreachable" }));
      });
      return;
    }
    files.filter((f) => f.source === "link").forEach((f) => {
      setTimeout(() => {
        const ok = !/unreachable|expired|404/.test(f.url ?? "") && Math.random() > 0.08;
        actions.patchDraft(f.id, {
          validation: ok ? "reachable" : "unreachable",
          ...(ok ? { sizeMB: Math.round(rand(780, 1020)), durationMin: rand(43, 58) } : {}),
        });
      }, rand(700, 2200));
    });
  },
  patchDraft(id, patch) {
    set((s) => ({ ...s, draft: s.draft.map((f) => (f.id === id ? { ...f, ...patch } : f)) }));
  },
  removeDraft(id) {
    set((s) => {
      const draft = s.draft.filter((f) => f.id !== id);
      return { ...s, draft, folders: pruneFolders(s.folders, draft) };
    });
  },
  removeGroup(group) {
    set((s) => {
      const draft = s.draft.filter((f) => f.group !== group);
      return { ...s, draft, folders: pruneFolders(s.folders, draft) };
    });
  },
  clearDraft() {
    set((s) => ({ ...s, draft: [], folders: {} }));
  },
  setSettings(patch) {
    set((s) => ({ ...s, settings: { ...s.settings, ...patch } }));
    persistDefaults(getState().settings);
  },
  /** Fills three mock folders, with two duplicates and three names that do not end in VO. */
  loadSample() {
    const files = [];
    [["Batch_1", 14], ["Batch_2", 10], ["Batch_3", 8]].forEach(([g, n]) => {
      for (let i = 0; i < n; i++) {
        files.push({ id: nextId(), name: sampleName(i), sizeMB: Math.round(rand(780, 1020)), durationMin: rand(43, 58), format: "WAV", source: "upload", group: g });
      }
    });
    files.push({ ...files[2], id: nextId(), group: "Batch_2" });
    files.push({ ...files[5], id: nextId(), group: "Batch_3" });
    ["interview-03-EN.wav", "episode-11-EN-final.wav", "podcast-04-EN-VO2.wav"].forEach((name, i) =>
      files.push({ id: nextId(), name, sizeMB: i === 0 ? 1020 : Math.round(rand(780, 990)), durationMin: rand(43, 58), format: "WAV", source: "upload", group: "Batch_3" }));
    files[0].sizeMB = 1018;
    set((s) => ({
      ...s,
      draft: [...s.draft.filter((f) => f.source === "link"), ...files],
      folders: { Batch_1: "D:\\Archive\\Batch_1", Batch_2: "D:\\Archive\\Batch_2", Batch_3: "D:\\Archive\\Batch_3" },
    }));
  },
  /** Sends the drafted folders and links to the server, which starts transcribing. Resolves to the batch id. */
  async startRealBatch(name, cfg) {
    const s = raw();
    const draft = s.draft.filter((f) => f.validation !== "unreachable");
    const groups = Array.from(new Set(draft.map((f) => f.group))).map((g) => {
      const files = draft.filter((f) => f.group === g);
      return s.folders[g]
        ? { name: g, path: s.folders[g], include: files.map((f) => f.key) }
        : { name: g, urls: files.map((f) => f.url) };
    });
    const snap = await api.createBatch({
      name,
      groups,
      settings: {
        model: s.settings.model, language: cfg.language, languageName: cfg.languageName, domain: cfg.domain ?? null,
        hints: cfg.hints, speakers: cfg.speakers,
        formats: Object.entries(s.settings.outputs).filter(([, v]) => v).map(([k]) => k),
        renameFrom: s.settings.renameFrom, renameTo: s.settings.renameTo, parallel: s.settings.parallel,
        linkAuthHeader: linkHeader(s.settings),
        features: featurePayload(s.settings),
      },
    });
    mergeReal(snap);
    set((st) => ({ ...st, draft: [], folders: {} }));
    return snap.id;
  },
  startBatch(name, mode, cfg) {
    const s = getState();
    const id = `b-${Date.now().toString(36)}`;
    const groups = Array.from(new Set(s.draft.map((f) => f.group)));
    const hasUp = s.draft.some((f) => f.source === "upload");
    const hasLink = s.draft.some((f) => f.source === "link");
    const files = s.draft
      .filter((f) => f.validation !== "unreachable")
      .map((f) => ({
        id: f.id, name: f.name,
        outName: f.outName ?? outputName(f.name, s.settings.renameFrom, s.settings.renameTo),
        sizeMB: f.sizeMB || Math.round(rand(780, 1020)),
        durationMin: f.durationMin ?? rand(43, 58),
        ...(f.url ? { url: f.url } : {}),
        source: f.source, group: f.group, status: "queued", progress: 0, speed: 0, stageStart: 0,
        transcribeFor: rand(9000, 24000),
      }));
    const batch = {
      id, name, source: hasUp && hasLink ? "Mixed" : hasLink ? "Link" : "Upload",
      groups, files, status: "running", startedAt: Date.now(), elapsedMs: 0,
      parallel: s.settings.parallel, mode, model: s.settings.model, cfg,
      outputs: Object.entries(s.settings.outputs).filter(([, v]) => v).map(([k]) => k.toUpperCase()),
      log: [{ ts: Date.now(), text: `batch created - ${files.length} files in ${groups.length} group(s), language ${s.settings.language}, model ${s.settings.model}${mode === "real" ? "" : " (demo)"}` }],
    };
    set((st) => ({ ...st, demoBatches: [batch, ...st.demoBatches], draft: [], folders: {} }));
    return id;
  },
  setBatchStatus(id, status) {
    if (!isDemo()) {
      const call = status === "paused" ? api.pause : status === "stopped" ? api.stop : api.resume;
      return call(id).then(mergeReal).catch((e) => toast.error("Could not change the batch", { description: e.message }));
    }
    updateBatch(id, (b) => {
      const text = status === "running" ? "resumed - finished files are skipped" : status === "paused" ? "paused - in-flight jobs will finish" : "stopped - you can resume any time";
      const files = status === "stopped"
        ? b.files.map((f) => (f.status === "uploading" || f.status === "fetching" ? { ...f, status: "queued", progress: 0 } : f))
        : b.files;
      return { ...b, status, files, log: [...b.log, { ts: Date.now(), text }] };
    });
  },
  retry(batchId, fileId) {
    if (!isDemo()) {
      return api.retry(batchId, [fileId]).then(mergeReal).catch((e) => toast.error("Could not retry", { description: e.message }));
    }
    updateBatch(batchId, (b) => ({
      ...b,
      status: b.status === "complete" ? "running" : b.status,
      files: b.files.map((f) => {
        if (f.id !== fileId) return f;
        const { reason: _r, jobId: _j, failedPct: _p, rejected: _x, retryAttempt: _a, retryAt: _t, ...rest } = f;
        return { ...rest, status: "queued", progress: 0 };
      }),
      log: [...b.log, { ts: Date.now(), text: `${b.files.find((f) => f.id === fileId)?.outName ?? ""}: queued for retry` }],
    }));
  },
  retryAll(batchId) {
    const b = getState().batches.find((x) => x.id === batchId);
    if (!isDemo()) {
      const ids = b?.files.filter((f) => f.status === "attention").map((f) => f.id) ?? [];
      return api.retry(batchId, ids).then(mergeReal).catch((e) => toast.error("Could not retry", { description: e.message }));
    }
    b?.files.filter((f) => f.status === "attention").forEach((f) => actions.retry(batchId, f.id));
  },
  keepOne() {
    set((s) => {
      const seen = new Set();
      return { ...s, draft: s.draft.filter((f) => { const k = `${f.name}|${f.sizeMB}`; if (seen.has(k)) return false; seen.add(k); return true; }) };
    });
  },
};

function pruneFolders(folders, draft) {
  const live = new Set(draft.map((f) => f.group));
  return Object.fromEntries(Object.entries(folders).filter(([g]) => live.has(g)));
}

// ---------- simulation ----------
const SPEEDUP = 25; // progress runs faster than the shown speed so the demo moves
let ticking = false;

export function startSimulation() {
  if (ticking) return;
  ticking = true;
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const dt = now - last;
    last = now;
    if (!raw().demoBatches.some((b) => b.status === "running")) return;
    set((st) => ({ ...st, demoBatches: st.demoBatches.map((b) => (b.status === "running" ? tickBatch(b, dt, now) : b)) }));
  }, 400);
}

// ---------- server sync ----------
let syncing = false;

/** Keeps real batches up to date: every second while one runs, otherwise every few seconds. */
export function startSync() {
  if (syncing) return;
  syncing = true;
  api.config().then((c) => setEnvKey(c.envKey)).catch(() => undefined);
  const tick = async () => {
    if (!isDemo()) {
      try {
        const list = await api.batches();
        set((st) => ({ ...st, serverDown: false, realBatches: list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)) }));
      } catch {
        if (!raw().serverDown) set((st) => ({ ...st, serverDown: true }));
      }
    }
    const busy = raw().realBatches.some((b) => b.status === "running");
    setTimeout(tick, busy ? 1000 : 4000);
  };
  void tick();
}

function tickBatch(b, dt, now) {
  const log = [...b.log];
  const total = b.files.length;
  let doneCount = b.files.filter((f) => f.status === "done").length;
  const tag = () => `[${String(doneCount + 1).padStart(String(total).length)}/${total}]`;
  const files = b.files.map((f) => ({ ...f }));
  for (const f of files) {
    if (f.status === "uploading" || f.status === "retrying") {
      f.speed = Math.max(0.8, Math.min(4.2, f.speed + rand(-0.25, 0.25)));
      f.progress = Math.min(1, f.progress + (f.speed * SPEEDUP * dt) / 1000 / f.sizeMB);
      if (f.status === "uploading" && f.progress < 0.9 && Math.random() < 0.0009) {
        f.status = "retrying"; f.retryAttempt = 2; f.retryAt = now + 5000; f.reason = "Connection dropped.";
        f.attempts = [...(f.attempts ?? []), { ts: now, bytesMB: f.progress * f.sizeMB, pct: f.progress, outcome: "retrying", reason: "Connection dropped." }];
        log.push({ ts: now, text: `${tag()} ${f.outName}: upload interrupted - retrying automatically` });
      } else if (f.status === "retrying" && now >= (f.retryAt ?? 0)) {
        f.status = "uploading"; delete f.reason;
      }
      if (f.progress >= 1) {
        f.attempts = [...(f.attempts ?? []), { ts: now, bytesMB: f.sizeMB, pct: 1, outcome: "uploaded" }];
        f.uploadMBps = f.speed * SPEEDUP; f.submittedAt = now;
        f.status = "transcribing"; f.stageStart = now; f.jobId = jobId();
        log.push({ ts: now, text: `${tag()} ${f.outName}: submitted as job ${f.jobId}` });
      }
    } else if (f.status === "fetching") {
      if (now - f.stageStart > 5000) {
        f.submittedAt = f.stageStart;
        f.status = "transcribing"; f.stageStart = now; f.jobId = jobId();
        log.push({ ts: now, text: `${tag()} ${f.outName}: fetched by Speechmatics, job ${f.jobId}` });
      }
    } else if (f.status === "transcribing") {
      if (now - f.stageStart > f.transcribeFor) {
        f.status = "done"; f.doneAt = now; doneCount++;
        log.push({ ts: now, text: `${tag()} ${f.outName}: transcript ready (${b.outputs.join(", ")})` });
      }
    }
  }
  const inFlight = files.filter((f) => ["uploading", "fetching", "retrying"].includes(f.status)).length;
  const transcribing = files.filter((f) => f.status === "transcribing").length;
  let slots = Math.max(0, b.parallel - inFlight);
  if (transcribing < b.parallel * 2) {
    for (const f of files) {
      if (slots <= 0) break;
      if (f.status !== "queued") continue;
      slots--;
      f.stageStart = now;
      if (f.source === "link") {
        f.status = "fetching";
        log.push({ ts: now, text: `${tag()} ${f.outName}: fetch URL submitted` });
      } else {
        f.status = "uploading"; f.progress = 0; f.speed = rand(2.2, 3.4);
        log.push({ ts: now, text: `${tag()} ${f.outName}: upload started (${Math.round(f.sizeMB)} MB)` });
      }
    }
  }
  const remaining = files.some((f) => !["done", "attention"].includes(f.status));
  return {
    ...b, files, log: log.slice(-400), elapsedMs: b.elapsedMs + dt,
    ...(remaining ? {} : { status: "complete", finishedAt: now }),
  };
}

// ---------- derived ----------
export const toRunFile = (f) => ({ ...f, format: formatOf(f.name), durationMin: f.durationMin || null });

export function batchStats(b) {
  const all = b.files.map(toRunFile);
  const done = all.filter((f) => f.status === "done");
  const totalMin = totalHours(all).hours * 60;
  const doneMin = totalHours(done).hours * 60;
  const pct = b.files.length ? done.length / b.files.length : 0;
  const eta = liveEta(all, b.parallel);
  return { done: done.length, total: b.files.length, totalMin, doneMin, pct, etaMs: eta.etaMs, etaSample: eta.sample, etaCalibrated: eta.calibrated, sizeMB: b.files.reduce((a, f) => a + f.sizeMB, 0) };
}
