// Estimate rules for audio hours and processing time. Everything here is an estimate.

/** Typical byte rate of archive WAVs (48 kHz, 24-bit, stereo). Used only when the real duration is unknown. */
const WAV_BYTES_PER_SEC = 288_000;
export const DEFAULT_SPEED_MBPS = 10;
/** Assumption: about 1 minute of processing per hour of audio, per file. */
const TRANSCRIBE_MIN_PER_AUDIO_HOUR = 1;
const UPLOAD_TIMEOUT_MIN = 10;

/** Audio hours for one file: real duration when known, "~" from size for WAV links, otherwise unknown. */
function fileHours(f) {
  if (f.durationMin && f.durationMin > 0) return { hours: f.durationMin / 60, kind: "known" };
  if ((f.format ?? "").toUpperCase() === "WAV" && f.sizeMB > 0) return { hours: (f.sizeMB * 1_000_000) / WAV_BYTES_PER_SEC / 3600, kind: "approx" };
  return { hours: 0, kind: "unknown" };
}

export function totalHours(files) {
  let hours = 0, approx = 0, unknown = 0;
  for (const f of files) {
    const h = fileHours(f);
    hours += h.hours;
    if (h.kind === "approx") approx++;
    if (h.kind === "unknown") unknown++;
  }
  return { hours, approx, unknown };
}

/**
 * Total = getting audio to Speechmatics + transcription.
 * Uploads share the connection (per-upload speed = connection / parallel). Transcription overlaps
 * with uploads, so only the last file's processing adds to the total; links are processed `parallel` at a time.
 */
export function estimateTime(files, speedMBps, parallel, minPerAudioHour = TRANSCRIBE_MIN_PER_AUDIO_HOUR) {
  const p = Math.max(1, parallel);
  const ups = files.filter((f) => f.source === "upload");
  const links = files.filter((f) => f.source === "link");
  const upMB = ups.reduce((a, f) => a + f.sizeMB, 0);
  const uploadMs = speedMBps > 0 ? (upMB / speedMBps) * 1000 : 0;
  const perUploadMBps = speedMBps / p;
  const largest = ups.reduce((a, f) => Math.max(a, f.sizeMB), 0);
  const largestUploadMin = perUploadMBps > 0 ? largest / perUploadMBps / 60 : 0;
  let suggestedParallel = null;
  if (largestUploadMin > UPLOAD_TIMEOUT_MIN && largest > 0) {
    suggestedParallel = Math.max(1, Math.floor((speedMBps * UPLOAD_TIMEOUT_MIN * 60) / largest));
  }
  const tMs = (f) => fileHours(f).hours * minPerAudioHour * 60_000;
  const lastUploadT = ups.reduce((a, f) => Math.max(a, tMs(f)), 0);
  const linkT = links.reduce((a, f) => a + tMs(f), 0) / p;
  const transcribeMs = Math.max(lastUploadT, linkT);
  const total = uploadMs + transcribeMs;
  return {
    uploadMs, transcribeMs, lowMs: total, highMs: total * 1.3,
    perUploadMBps, largestUploadMin, suggestedParallel, linksOnly: ups.length === 0 && links.length > 0,
  };
}

/** "54 min", "1 h 12 min", "2 h". */
export function fmtSpan(ms) {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
export const fmtRange = (lo, hi) => `About ${fmtSpan(lo)} - ${fmtSpan(hi)}`;

/** Live ETA recalibrated from the last 20 finished files (upload speed and submit-to-done time). */
export function liveEta(files, parallel, fallbackSpeedMBps = DEFAULT_SPEED_MBPS) {
  const done = files.filter((f) => f.status === "done" && f.doneAt).sort((a, b) => b.doneAt - a.doneAt).slice(0, 20);
  const speeds = done.map((f) => f.uploadMBps ?? 0).filter((s) => s > 0);
  const turn = done.filter((f) => f.submittedAt && f.doneAt).map((f) => (f.doneAt - f.submittedAt) / Math.max(0.05, fileHours(f).hours));
  const perUpload = speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null;
  const conn = perUpload !== null ? perUpload * Math.max(1, parallel) : fallbackSpeedMBps;
  const minPerHour = turn.length ? turn.reduce((a, b) => a + b, 0) / turn.length / 60_000 : TRANSCRIBE_MIN_PER_AUDIO_HOUR;
  const left = files.filter((f) => f.status !== "done" && f.status !== "attention");
  const remaining = left.map((f) => ({ ...f, sizeMB: f.source === "upload" && f.status !== "queued" ? f.sizeMB * (1 - f.progress) : f.sizeMB }));
  const est = estimateTime(remaining, conn, parallel, minPerHour);
  return { etaMs: left.length ? est.uploadMs + est.transcribeMs : 0, sample: done.length, calibrated: done.length > 0 && (speeds.length > 0 || turn.length > 0) };
}
