// Minimal toast notifications (bottom-right).
import { esc } from "./dom.js";
import { icon } from "./icons.js";

let box = null;

export function toast(title, opts = {}) {
  if (!box) {
    box = document.createElement("div");
    box.className = "toasts";
    box.setAttribute("aria-live", "polite");
    document.body.append(box);
  }
  const el = document.createElement("div");
  el.className = `toast ${opts.type ?? ""}`;
  const ic = opts.type === "success" ? icon("checkCircle2") : opts.type === "error" ? icon("xCircle") : "";
  el.innerHTML = `${ic}<div><div class="toast-title">${esc(title)}</div>${opts.description ? `<div class="toast-desc">${esc(opts.description)}</div>` : ""}</div>`;
  box.append(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 250); }, opts.duration ?? 3200);
}
toast.success = (t, o) => toast(t, { ...o, type: "success" });
toast.error = (t, o) => toast(t, { ...o, type: "error" });
