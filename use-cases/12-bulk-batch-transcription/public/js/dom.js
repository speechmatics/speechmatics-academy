// Tiny rendering helpers: an escaping html`` template tag and an in-place DOM morph.
// Views return markup strings; morph() patches the live DOM so focus, scroll and
// CSS transitions (progress bars, rings) survive the frequent re-renders.

class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

/** Marks a string as trusted markup (icons, nested templates). */
export const raw = (s) => new Raw(s);

function part(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(part).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(v);
}

/** Tagged template: interpolated values are escaped unless they are raw()/html`` results. */
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += part(vals[i]) + strings[i + 1];
  return new Raw(out);
}

/** Joins class names, skipping falsy entries: cx("a", on && "b"). */
export const cx = (...c) => c.filter(Boolean).join(" ");

// ---------- morph ----------
const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute("data-key") : null);

function syncAttrs(from, to) {
  for (const a of Array.from(from.attributes)) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
  for (const a of Array.from(to.attributes)) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
  // Form state lives in properties, not attributes. Never overwrite the field the user is typing in.
  const tag = from.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    if (from.type === "checkbox" || from.type === "radio") from.checked = to.hasAttribute("checked");
    else if (document.activeElement !== from) {
      const v = tag === "TEXTAREA" ? to.textContent : tag === "SELECT" ? selectedValue(to) : to.getAttribute("value") ?? "";
      if (from.value !== v) from.value = v;
    }
  }
}
function selectedValue(sel) {
  const o = sel.querySelector("option[selected]") ?? sel.querySelector("option");
  return o ? o.getAttribute("value") ?? o.textContent : "";
}

function morphNode(from, to) {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || keyOf(from) !== keyOf(to)) {
    from.replaceWith(to);
    return;
  }
  if (from.nodeType === 3 || from.nodeType === 8) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  syncAttrs(from, to);
  if (from.tagName === "TEXTAREA") return; // value handled above
  morphChildren(from, to);
}

/** Patches `from`'s children to match `to`'s. Children with data-key are matched by key. */
function morphChildren(from, to) {
  const keyed = new Map();
  for (const c of Array.from(from.childNodes)) { const k = keyOf(c); if (k) keyed.set(k, c); }
  let cur = from.firstChild;
  for (const next of Array.from(to.childNodes)) {
    const k = keyOf(next);
    let match = null;
    if (k) {
      match = keyed.get(k) ?? null;
      if (match) keyed.delete(k);
    } else if (cur && !keyOf(cur)) {
      match = cur;
    }
    if (match) {
      if (match !== cur) from.insertBefore(match, cur);
      cur = match.nextSibling;
      morphNode(match, next);
    } else {
      from.insertBefore(next, cur);
    }
  }
  while (cur) { const n = cur.nextSibling; cur.remove(); cur = n; }
  keyed.forEach((n) => n.isConnected && n.parentNode === from && n.remove());
}

/** Renders markup into `root`, reusing existing nodes where possible. */
export function morph(root, markup) {
  const tpl = document.createElement("template");
  tpl.innerHTML = String(markup);
  morphChildren(root, tpl.content);
}
