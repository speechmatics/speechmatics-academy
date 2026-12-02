// Settings kept in this browser: theme, API key, demo mode, the user's own prices and transcription defaults.
// The API key is sent only to the local Python server (server.py), which passes it to Speechmatics
// and never writes it to disk. Without a key here, the server uses SPEECHMATICS_API_KEY from .env.

const K = { theme: "theme", key: "bt-key", demo: "bt-demo", pricing: "bt-pricing", defaults: "bt-defaults" };

const listeners = new Set();
export const onPrefs = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((l) => l());

function read(k, fallback) {
  try { const v = localStorage.getItem(k); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}
function write(k, v) {
  try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked */ }
  emit();
}

// ---------- theme ----------
export const isDark = () => { try { return localStorage.getItem(K.theme) === "dark"; } catch { return false; } };
export function setDark(d) {
  try { localStorage.setItem(K.theme, d ? "dark" : "light"); } catch { /* ignore */ }
  document.documentElement.classList.toggle("dark", d);
  emit();
}

// ---------- API key ----------
// "Remember on this device" off keeps the key in memory only, so it is gone when the tab closes.
let sessionKey = null;
let envKey = false; // the server has SPEECHMATICS_API_KEY in .env
export function setEnvKey(on) { envKey = !!on; emit(); }

/** The key to send with requests, or null to let the server use .env. */
export function keyValue() {
  return sessionKey ?? read(K.key, null);
}
export function apiKey() {
  const saved = read(K.key, null);
  if (saved) return { key: true, last4: saved.slice(-4), remembered: true, source: "browser" };
  if (sessionKey) return { key: true, last4: sessionKey.slice(-4), remembered: false, source: "browser" };
  if (envKey) return { key: true, last4: "", remembered: true, source: "env" };
  return { key: false, last4: "", remembered: false, source: null };
}
export function saveKey(value, remember) {
  const key = value.trim();
  sessionKey = remember ? null : key;
  write(K.key, remember ? key : null);
}
export function removeKey() { sessionKey = null; write(K.key, null); }

/** Demo mode shows simulated batches; off by default so the app works with real files. */
export const isDemo = () => read(K.demo, false) === true;
export const setDemo = (on) => write(K.demo, on);

// ---------- pricing (user-entered, nothing hardcoded) ----------
export const CURRENCIES = ["USD", "EUR", "GBP"];
export const PRICING_URL = "https://www.speechmatics.com/pricing";
export const pricing = () => ({ currency: "USD", rates: {}, ...read(K.pricing, {}) });
export const savePricing = (p) => write(K.pricing, p);
export function rateFor(p, model) {
  const r = p.rates[model];
  return typeof r === "number" && r > 0 ? r : null;
}
export const fmtMoney = (amount, currency) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: amount < 100 ? 2 : 0 }).format(amount);

// ---------- transcription defaults ----------
export const loadDefaults = () => read(K.defaults, null);
export const saveDefaults = (s) => {
  try { localStorage.setItem(K.defaults, JSON.stringify(s)); } catch { /* ignore */ }
};
