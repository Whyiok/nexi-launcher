"use strict";

/* ------------------------------------------------------------------ logs */

/* At most this many lines are kept in a viewer's DOM; older lines are dropped. */
const LOG_BUFFER_LIMIT = 2000;

function canvasText(text) {
  return elem("span", "log-line", text + "\n");
}

function lineClass(line) {
  if (/\b(ERROR|FATAL)\b/.test(line) || /^(Error:|Exception)/.test(line)) return "line-error";
  if (/\bWARN(?:ING)?\b/.test(line) || /^WARNING/.test(line)) return "line-warn";
  return "";
}

function appendText(text, cls, state = logs) {
  if (!text) return;
  state.pending += text;
  if (!state.pending.includes("\n")) return;
  const parts = state.pending.split("\n");
  state.pending = parts.pop();
  appendLines(parts, cls, state);
}

function appendLines(lines, cls, state = logs) {
  if (!lines.length) return;
  const consoleEl = $(state.el);
  if (!consoleEl) return;
  // Cap a single burst (for example opening a large log) so the page never
  // builds thousands of nodes only to drop them again right away.
  const limit = LOG_BUFFER_LIMIT;
  const incoming = lines.length > limit ? lines.slice(lines.length - limit) : lines;
  const follow = state.stick && state.visible();
  const previousTop = consoleEl.scrollTop;
  const fragment = document.createDocumentFragment();
  for (const line of incoming) {
    const clean = line.replace(/\r$/, "");
    const span = elem("span", "log-line " + (cls !== undefined ? cls : lineClass(clean)), clean + "\n");
    state.buffer.push(span);
    fragment.appendChild(span);
  }
  consoleEl.appendChild(fragment);
  const removed = trimBuffer(state, consoleEl);
  if (follow) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  } else if (removed > 0) {
    // Removing old lines above the viewport would pull the text up; put that
    // height back so the visible lines stay exactly where they were.
    consoleEl.scrollTop = Math.max(0, previousTop - removed);
  }
}

function trimBuffer(state, consoleEl) {
  const excess = state.buffer.length - LOG_BUFFER_LIMIT;
  if (excess <= 0) return 0;
  let removed = 0;
  // Measure the outgoing lines while they are still laid out. Reading
  // offsetHeight after every removeChild would force one full layout per line
  // and freeze the window when opening a big log.
  if (consoleEl) {
    for (let i = 0; i < excess; i += 1) {
      const node = state.buffer[i];
      if (node && node.parentNode === consoleEl) removed += node.offsetHeight;
    }
  }
  for (let i = 0; i < excess; i += 1) {
    const old = state.buffer[i];
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }
  state.buffer.splice(0, excess);
  return removed;
}

function clearLogsView(state = logs) {
  state.pending = "";
  state.buffer.length = 0;
  const consoleEl = $(state.el);
  if (consoleEl) consoleEl.replaceChildren();
}

/* Severity filters for the log viewers: All / Warnings / Errors. The lines
   stay in the DOM and are hidden with CSS, so switching the filter is instant
   and does not interrupt tailing or the reader's scroll position. */
function applyLogFilter(target, level) {
  const consoleEl = $(target);
  if (!consoleEl) return;
  const value = level === "warn" || level === "error" ? level : "all";
  if (value === "all") delete consoleEl.dataset.logFilter;
  else consoleEl.dataset.logFilter = value;
  document.querySelectorAll(`[data-log-filter][data-log-target="${target}"]`)
    .forEach((button) => {
      const on = button.dataset.logFilter === value;
      button.classList.toggle("on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-log-filter]");
  if (!button) return;
  applyLogFilter(button.dataset.logTarget || "", button.dataset.logFilter || "all");
});

async function shareLogOnMclogs(kind, button, slug) {
  if (!button || button.dataset.shareBusy === "1") return;
  button.dataset.shareBusy = "1";
  const label = button.querySelector("[data-share-label]") || button;
  const original = label.textContent;
  label.textContent = "Uploading…";
  setStatus("Uploading log to mclo.gs…");
  let result = null;
  try {
    result = kind === "game"
      ? await call("share_game_log", slug || "")
      : await call("share_launcher_log");
  } catch (_) {
    result = null;
  }
  delete button.dataset.shareBusy;
  label.textContent = original;
  if (result && result.ok && result.url) {
    await copyStatusText(result.url);
    setStatus(`Log shared: ${result.url} — link copied to clipboard.`);
    if (typeof showNotice === "function") {
      showNotice(`mclo.gs link copied: ${result.url}`, { title: "Log shared" });
    }
  } else {
    setStatus((result && result.error) || "Could not share the log.", true);
  }
}

async function openLogs() {
  stopLogsTimer();
  clearLogsView(logs);
  // A freshly opened log follows the tail until the reader scrolls up.
  logs.stick = true;
  const result = await call("logs_open");
  const sub = $("#logs-sub");
  sub.dataset.path = result.path || "";
  sub.textContent = result.path || "logs\\launcher.log";
  sub.title = result.path || "";
  if (!result.exists) {
    appendLines(["The launcher log is empty for now."], "line-dim", logs);
  } else {
    appendText(result.text, undefined, logs);
  }
  const consoleEl = $(logs.el);
  if (consoleEl) consoleEl.scrollTop = consoleEl.scrollHeight;
  if (logs.visible()) startLogsTimer();
}

function startLogsTimer() {
  stopLogsTimer();
  logs.timer = setInterval(pollLogs, 700);
}

function stopLogsTimer() {
  if (logs.timer) {
    clearInterval(logs.timer);
    logs.timer = null;
  }
}

async function pollLogs() {
  if (!logs.visible()) {
    stopLogsTimer();
    return;
  }
  const result = await call("logs_read");
  if (result.reset) clearLogsView(logs);
  if (result.text) appendText(result.text, undefined, logs);
}
