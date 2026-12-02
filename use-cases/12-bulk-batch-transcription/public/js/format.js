// Number, size, time and file-name formatting.

export const fmtMB = (mb) => (mb >= 1000 ? `${(mb / 1000).toFixed(2)} GB` : `${Math.round(mb)} MB`);
export const fmtHours = (min) => `${(min / 60).toFixed(1)} h`;
export const fmtNum = (n) => n.toLocaleString("en-US");

/** Minutes as m:ss. */
export const fmtDur = (min) => {
  const m = Math.floor(min);
  const s = Math.round((min - m) * 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

export const fmtElapsed = (ms) => {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (h > 0) return m ? `${h} h ${m} min` : `${h} h`;
  return m > 0 ? `${m} min` : `${s} s`;
};

export const fmtClock = (ts) => new Date(ts).toLocaleTimeString("en-GB", { hour12: false });
export const fmtDate = (ts) =>
  new Date(ts).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
export const fmtDay = (ts) => new Date(ts).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });

/** Applies the "replace end of name" rule (VO -> AS) and optionally swaps the extension. */
export function outputName(name, from, to, ext) {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const renamed = from && base.endsWith(from) ? base.slice(0, base.length - from.length) + to : base;
  return ext ? `${renamed}.${ext}` : renamed;
}

export const formatOf = (name) => (name.split(".").pop() ?? "").toUpperCase();

export const rand = (min, max) => min + Math.random() * (max - min);
export const jobId = () => Math.random().toString(36).slice(2, 12).padEnd(10, "x");
