// Per-file stage shown on the run screen (label, detail line, percentage, color tone).

const MAX_UPLOAD_ATTEMPTS = 3;

const ord = (n) => { const s = ["th", "st", "nd", "rd"]; const v = n % 100; return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`; };
const mins = (ms) => { const m = Math.max(1, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

export function fileStage(f, batchStatus, queuePos, now) {
  const pct = Math.round(f.progress * 100);
  switch (f.status) {
    case "queued":
      if (batchStatus === "paused") return { key: "paused", label: "Paused", detail: "Paused", pct: 0, tone: "muted" };
      if (batchStatus === "stopped") return { key: "cancelled", label: "Canceled", detail: "Canceled - resume the batch to continue", pct: 0, tone: "muted" };
      return { key: "waiting", label: "Waiting", detail: `Waiting - ${ord(queuePos)} in line`, pct: 0, tone: "muted" };
    case "uploading": {
      if (f.progress >= 1) return { key: "uploaded", label: "Uploaded", detail: "Uploaded - creating the job...", pct: 100, tone: "primary" };
      const left = f.speed > 0 ? (((1 - f.progress) * f.sizeMB) / f.speed) * 1000 : 0;
      return { key: "uploading", label: "Uploading", detail: `${pct}%  ${Math.round(f.progress * f.sizeMB)} / ${Math.round(f.sizeMB)} MB  ${f.speed.toFixed(1)} MB/s${left ? `  ~${mins(left)} left` : ""}`, pct, tone: "info" };
    }
    case "retrying": {
      const n = f.retryAttempt ?? 2;
      const wait = f.retryAt ? Math.max(0, Math.ceil((f.retryAt - now) / 1000)) : 0;
      return { key: "retrying", label: "Retrying", detail: `Retrying - attempt ${n} of ${MAX_UPLOAD_ATTEMPTS}${wait ? ` in ${wait} s` : ""}${f.reason ? ` · ${f.reason}` : ""}`, pct, tone: "warning" };
    }
    case "attention":
      if (f.rejected) return { key: "rejected", label: "Rejected", detail: f.reason ?? "Speechmatics rejected this job.", pct: 100, tone: "destructive" };
      return { key: "failed", label: `Failed at ${Math.round((f.failedPct ?? f.progress) * 100)}%`, detail: f.reason ?? "Failed.", pct: Math.round((f.failedPct ?? f.progress) * 100), tone: "destructive" };
    case "fetching":
      return f.source === "link"
        ? { key: "fetching", label: "Fetching", detail: "Speechmatics is fetching", pct: 100, tone: "info" }
        : { key: "submitted", label: "Submitted", detail: `Submitted · job ${f.jobId ?? "-"}`, pct: 100, tone: "primary" };
    case "transcribing":
      return { key: "transcribing", label: "Transcribing", detail: `Transcribing · ${mins(now - f.stageStart)}`, pct: 100, tone: "primary" };
    default:
      return { key: "done", label: "Done", detail: "Done", pct: 100, tone: "primary" };
  }
}

/** Counters for the status strip. "Uploaded" = audio has reached Speechmatics (submitted, transcribing or done). */
export function stageCounts(b) {
  const c = { uploaded: 0, uploading: 0, waiting: 0, retrying: 0, failed: 0, done: 0 };
  let upMB = 0, totMB = 0;
  for (const f of b.files) {
    totMB += f.sizeMB;
    const reached = ["fetching", "transcribing", "done"].includes(f.status) || (f.status === "attention" && !!f.rejected);
    if (reached) { c.uploaded++; upMB += f.sizeMB; }
    else if (f.status === "uploading" || f.status === "retrying") upMB += f.sizeMB * f.progress;
    if (f.status === "uploading") c.uploading++;
    if (f.status === "queued") c.waiting++;
    if (f.status === "retrying") c.retrying++;
    if (f.status === "attention") c.failed++;
    if (f.status === "done") c.done++;
  }
  return { ...c, total: b.files.length, uploadPct: totMB ? upMB / totMB : 0, donePct: b.files.length ? c.done / b.files.length : 0 };
}

export function failedCsv(b) {
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const rows = b.files.filter((f) => f.status === "attention").map((f) =>
    [f.group, f.name, f.url ?? "", Math.round(f.sizeMB), Math.round((f.failedPct ?? f.progress) * 100), f.reason ?? ""].map(q).join(","));
  return ["folder,file,url,size_mb,reached_pct,reason", ...rows].join("\n");
}
