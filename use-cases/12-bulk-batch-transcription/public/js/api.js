// Calls to the local Python server (server.py). It reads folders from disk, runs the batches
// against the Speechmatics Batch API and writes the transcripts.
import { keyValue } from "./prefs.js";

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function call(path, { method = "GET", body } = {}) {
  const headers = { ...(body ? { "content-type": "application/json" } : {}) };
  const key = keyValue();
  if (key) headers["x-speechmatics-key"] = key;
  let res;
  try {
    res = await fetch(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch {
    throw new ApiError("The local server is not answering. Is `python server.py` still running?", 0);
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status}).`;
    try { const j = await res.json(); if (j.detail) msg = typeof j.detail === "string" ? j.detail : msg; } catch { /* not json */ }
    throw new ApiError(msg, res.status);
  }
  return res.json();
}

const enc = encodeURIComponent;

export const api = {
  config: () => call("/api/config"),
  /** Tests the given key, or the saved one (or .env) when none is given. */
  async testKey(candidate) {
    if (!candidate) return call("/api/key/test", { method: "POST" });
    const res = await fetch("/api/key/test", { method: "POST", headers: { "x-speechmatics-key": candidate } }).catch(() => null);
    if (!res) throw new ApiError("The local server is not answering.", 0);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(j.detail ?? `Request failed (${res.status}).`, res.status);
    return j;
  },
  /** Opens the folder picker on this computer (shown by the local server). */
  pickFolder: () => call("/api/folders/pick", { method: "POST" }),
  /** Opens the file picker on this computer; files come back grouped by their folder. */
  pickFiles: () => call("/api/files/pick", { method: "POST" }),
  scanFolder: (path, renameFrom, renameTo) => call("/api/folders/scan", { method: "POST", body: { path, renameFrom, renameTo } }),
  checkLink: (url, header) => call("/api/links/check", { method: "POST", body: { url, ...(header ? { header } : {}) } }),
  speed: () => call("/api/speed"),
  batches: () => call("/api/batches"),
  createBatch: (body) => call("/api/batches", { method: "POST", body }),
  pause: (id) => call(`/api/batches/${enc(id)}/pause`, { method: "POST" }),
  resume: (id) => call(`/api/batches/${enc(id)}/resume`, { method: "POST" }),
  stop: (id) => call(`/api/batches/${enc(id)}/stop`, { method: "POST" }),
  retry: (id, fileIds) => call(`/api/batches/${enc(id)}/retry`, { method: "POST", body: { fileIds } }),
  /** Opens the batch's transcripts folder on this computer. */
  openFolder: (id) => call(`/api/batches/${enc(id)}/open-folder`, { method: "POST" }),
  fileUrl: (id, fileId, fmt) => `/api/batches/${enc(id)}/files/${enc(fileId)}/${enc(fmt.toLowerCase())}`,
  zipUrl: (id) => `/api/batches/${enc(id)}/zip`,
};
