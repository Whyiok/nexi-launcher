/* Tauri shell bridge.
   The web interface was written for pywebview and talks to Python through
   window.pywebview.api. When the page is opened by the Tauri shell this file
   recreates that object: regular calls go to the Python backend through the
   Rust sidecar bridge, and window controls (minimize / maximize / close /
   resize / drag / activate) are executed by Rust directly. In a pywebview
   window __TAURI__ is absent and this file does nothing. */
"use strict";
(function () {
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return;
  const invoke = (command, payload) => tauri.core.invoke(command, payload);

  const WINDOW_METHODS = new Set([
    "window_minimize", "window_toggle_maximize", "window_state",
    "window_close", "window_resize", "window_activate",
  ]);

  function plainArgs(args) {
    try {
      return JSON.parse(JSON.stringify(args));
    } catch (_) {
      return [];
    }
  }

  function bridgeCall(method, args) {
    const clean = plainArgs(args);
    const command = WINDOW_METHODS.has(method) ? "window_command" : "bridge_call";
    return invoke(command, { method, args: clean }).catch((err) => {
      const message = String((err && err.message) || err || "Bridge error");
      return command === "window_command"
        ? { ok: false, error: message }
        : { error: message };
    });
  }

  const api = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "then") return undefined; // keep the proxy non-thenable
      return (...args) => bridgeCall(prop, args);
    },
    has() { return true; },
  });

  window.pywebview = { api };
  window.__TAURI_BRIDGE__ = true;

  /* The launcher has its own menus; suppress the browser's default WebView
     context menu (Back / Reload / Save as / Print / Inspect). Custom
     contextmenu handlers in the UI still run — they call preventDefault
     themselves and stopPropagation is not affected. */
  document.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });

  /* The title bar moves the frameless window only from its drag strips. */
  function isInteractive(target) {
    return !!(target && target.closest && target.closest(
      "button, a, input, select, textarea, label, [contenteditable], [data-no-drag]"));
  }
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.detail > 1) return;
    const target = event.target;
    const region = target && target.closest
      ? target.closest(".pywebview-drag-region") : null;
    if (!region || isInteractive(target)) return;
    invoke("window_drag").catch(() => {});
  }, true);

  const ready = () => window.dispatchEvent(new Event("pywebviewready"));
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => window.setTimeout(ready, 0));
  } else {
    window.setTimeout(ready, 0);
  }

  /* Dev convenience: the page is served from webui/ on disk, so reloading
     picks up HTML/CSS/JS edits without rebuilding the shell. */
  document.addEventListener("keydown", (event) => {
    const key = String(event.key || "").toLowerCase();
    const reload = key === "f5" || ((event.ctrlKey || event.metaKey) && key === "r");
    if (!reload) return;
    event.preventDefault();
    const hard = event.ctrlKey || event.metaKey || event.shiftKey;
    if (hard && window.caches) {
      window.caches.keys().then((keys) =>
        Promise.all(keys.map((name) => window.caches.delete(name)))).catch(() => {});
    }
    window.location.reload();
  });
})();
