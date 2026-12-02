// Fixed status-group ordering for batches and batch folders:
// running/uploading first, then waiting, then paused/stopped, finished last.

const RANK = { active: 0, waiting: 1, paused: 2, done: 3 };
const IN_FLIGHT = ["uploading", "retrying", "fetching", "transcribing"];

export function orderGroupOf(status, files) {
  if (status === "complete" || (files.length > 0 && files.every((f) => f.status === "done"))) return "done";
  if (status === "paused" || status === "stopped") return "paused";
  return files.some((f) => IN_FLIGHT.includes(f.status)) ? "active" : "waiting";
}

/** Group order first, then most recently started first; ties keep input order. */
export function sortByStatusGroup(items, group, time = () => 0) {
  return items
    .map((t, i) => ({ t, i, g: RANK[group(t)], ts: time(t) }))
    .sort((a, b) => a.g - b.g || b.ts - a.ts || a.i - b.i)
    .map((x) => x.t);
}

export const sortBatches = (batches) =>
  sortByStatusGroup(batches, (b) => orderGroupOf(b.status, b.files), (b) => b.startedAt ?? 0);
