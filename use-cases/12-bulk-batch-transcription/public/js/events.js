// Delegated event handling. Views register handlers by name and mark elements with
// data-action (click), data-input (input), data-change (change) or data-keydown (keydown).

const registry = { click: {}, input: {}, change: {}, keydown: {} };
let renderFn = () => {};
let queued = false;

/** Registers named handlers: handlers({ click: { "add-folder": (el, e) => ... } }). */
export function handlers(map) {
  for (const type of Object.keys(map)) Object.assign(registry[type], map[type]);
}

/** Schedules one re-render on the next animation frame. */
export function rerender() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; renderFn(); });
}
export const setRenderer = (fn) => { renderFn = fn; };

/** The one open popover (dropdown) on the page, by name. Clicking outside closes it. */
export const ui = { popover: null };

const ATTR = { click: "data-action", input: "data-input", change: "data-change", keydown: "data-keydown" };

export function bindEvents(root) {
  for (const type of Object.keys(ATTR)) {
    root.addEventListener(type, (e) => {
      const el = e.target.closest(`[${ATTR[type]}]`);
      if (type === "click" && ui.popover && !e.target.closest(`[data-popover="${ui.popover}"]`)) {
        ui.popover = null;
        rerender();
      }
      if (!el || el.disabled) return;
      const fn = registry[type][el.getAttribute(ATTR[type])];
      if (!fn) return;
      fn(el, e);
      rerender();
    });
  }
}
