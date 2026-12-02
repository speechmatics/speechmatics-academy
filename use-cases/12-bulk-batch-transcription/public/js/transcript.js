// Transcripts for the preview drawer and per-file downloads: real batches read the files the local
// server wrote; demo batches use generated sample text.
import { api } from "./api.js";

// Demo-only sample lines (made up, generic English).
const LINES = [
  "Hello, and welcome to the program.",
  "Today we're looking at an important topic.",
  "First of all, thank you to our guest for joining us.",
  "This has been on our agenda for quite a while.",
  "So, where should we start?",
  "I think the key point is getting the planning right.",
  "Could you say a little more about that?",
  "Of course, let me give you a few examples.",
  "We saw this clearly in the work we did last year.",
  "The results were much better than we expected.",
  "We're going to take a short break now.",
  "Welcome back, let's carry on where we left off.",
  "Let's take a few questions from our listeners.",
  "That's a great question, thank you.",
  "Is there anything you'd like to add before we finish?",
  "Thanks for listening, and see you next time.",
];

export function cues(n = 16) {
  let t = 1.2;
  return Array.from({ length: n }, (_, i) => {
    const start = t;
    const end = start + 2.4 + ((i * 7) % 5) * 0.6;
    t = end + 0.4 + (i % 3) * 0.3;
    return { start, end, text: LINES[i % LINES.length] };
  });
}

/** 00:00:01,200 */
export function fmtTs(s, sep = ",") {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60), ms = Math.round((s % 1) * 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}${sep}${String(ms).padStart(3, "0")}`;
}

function render(fmt, f) {
  const c = cues();
  if (fmt === "SRT") return c.map((q, i) => `${i + 1}\n${fmtTs(q.start)} --> ${fmtTs(q.end)}\n${q.text}\n`).join("\n");
  if (fmt === "TXT") return c.map((q) => q.text).join(" ");
  return JSON.stringify({
    job: { id: f.jobId, data_name: f.name, duration: Math.round(f.durationMin * 60) },
    metadata: { transcription_config: { language: "en" } },
    results: c.map((q) => ({ type: "sentence", start_time: q.start, end_time: q.end, content: q.text })),
  }, null, 2);
}

/** Saves a generated text file in the browser. */
export function saveText(text, name, type = "text/plain;charset=utf-8") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

const downloadOne = (fmt, f) => saveText(render(fmt, f), `${f.outName}.${fmt.toLowerCase()}`);

/** Downloads one transcript: the real file for a real batch, sample text in demo mode. */
export function downloadFile(batch, f, fmt) {
  if (batch.mode !== "real") return downloadOne(fmt, f);
  const a = document.createElement("a");
  a.href = api.fileUrl(batch.id, f.id, fmt);
  a.download = `${f.outName}.${fmt.toLowerCase()}`;
  a.click();
}

/** Parses SRT text into cues. */
function parseSrt(srt) {
  return srt.split(/\r?\n\r?\n/).map((block) => {
    const lines = block.trim().split(/\r?\n/);
    const m = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/.exec(lines[1] ?? "");
    if (!m) return null;
    const t = (i) => Number(m[i]) * 3600 + Number(m[i + 1]) * 60 + Number(m[i + 2]) + Number(m[i + 3]) / 1000;
    return { start: t(1), end: t(5), text: lines.slice(2).join(" ") };
  }).filter(Boolean);
}

const cueCache = new Map(); // file id -> cues, or null while loading

/** Cues for the preview drawer. Real batches load the SRT once and call onReady; null means "still loading". */
export function cuesFor(batch, f, onReady) {
  if (batch.mode !== "real") return cues();
  if (cueCache.has(f.id)) return cueCache.get(f.id);
  cueCache.set(f.id, null);
  fetch(api.fileUrl(batch.id, f.id, "srt"))
    .then((r) => (r.ok ? r.text() : ""))
    .then((text) => { cueCache.set(f.id, parseSrt(text)); onReady(); })
    .catch(() => { cueCache.set(f.id, []); onReady(); });
  return null;
}
