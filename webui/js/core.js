"use strict";

window.__errors = [];
const reportedErrors = new Set();

function reportError(text) {
  const message = String(text);
  window.__errors.push(message);
  try {
    // Uncaught page errors are crashes the user should actually see, not just
    // a line in the console.
    showErrorToast(message, "Crash");
  } catch (_) { /* the error handler must never throw itself */ }
  if (reportedErrors.size >= 50 || reportedErrors.has(message)) return;
  reportedErrors.add(message);
  try {
    const bridge = window.pywebview && window.pywebview.api;
    if (bridge && typeof bridge.log_js === "function") {
      Promise.resolve(bridge.log_js(message.slice(0, 2000))).catch(() => {});
    }
  } catch (_) { /* logging must never break the page */ }
}

window.addEventListener("error", (event) => reportError(
  `${event.message} @ ${event.filename || ""}:${event.lineno || 0}`));
window.addEventListener("unhandledrejection", (event) => reportError(
  "promise: " + String(event.reason)));

/* Nexi Launcher — web interface.
   Talks to Python through window.pywebview.api (see LauncherApi in launcher.py).
   Long tasks stream progress through a polled event queue. */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const LOADER_KEYS = { Vanilla: null, Fabric: "fabric", Quilt: "quilt",
                      Forge: "forge", NeoForge: "neoforge" };
const LOADER_LABELS = { fabric: "Fabric", quilt: "Quilt", forge: "Forge",
                        neoforge: "NeoForge" };
const MOD_LOADERS = ["any", "fabric", "quilt", "forge", "neoforge"];

const SOURCE_LABELS = { modrinth: "Modrinth", curseforge: "CurseForge" };

const CONTENT_KINDS = {
  mod: {
    title: "Mods", plural: "mods", unit: "mod", folder: "mods",
    placeholder: "Search mods by name",
    install: "Install", select: "Select a mod",
  },
  resourcepack: {
    title: "Resource packs", plural: "resource packs", unit: "resource pack",
    folder: "resourcepacks",
    placeholder: "Search resource packs by name",
    install: "Install", select: "Select a resource pack",
  },
  shader: {
    title: "Shaders", plural: "shaders", unit: "shader pack",
    folder: "shaderpacks",
    placeholder: "Search shaders by name",
    install: "Install", select: "Select a shader pack",
  },
  modpack: {
    title: "Modpacks", plural: "modpacks", unit: "modpack", folder: "",
    placeholder: "Search modpacks by name",
    install: "Add profile", select: "Select a modpack",
  },
  datapack: {
    title: "Datapacks", plural: "datapacks", unit: "datapack",
    folder: "datapacks",
    placeholder: "Search datapacks by name",
    install: "Install", select: "Select a datapack",
  },
};

let S = {
  instances: [], selected: "", instance: null,
  player: "", ram: 2, default_ram: 2, java: "", nexi: {},
  accounts: [], active_account: "", account: "", paths: {},
  busy: "", launching: false, launching_slugs: [], game_running: false,
  game_instance: "", running: [], theme: "white",
  design: "classic",
  color_mode: "dark", language: "en", pet: "axi", version: "",
  snow: true,
  hide_brand: false,
  onboarded: false, legal_accepted: false,
};
let screen = "home";
let booted = false;

const msFlow = { active: false, pending: false, code: "", uri: "" };
const nexiFlow = { active: false, login: "", email: "" };

const versions = {
  loaded: false, loading: false, all: [], installed: new Set(),
  rows: [], selected: "", query: "",
  /* Releases only by default; the button under MINECRAFT VERSION widens the
     list to snapshots, old betas and old alphas. */
  showAll: false,
};
let loaderSel = "Vanilla";
let editSlug = "";
let createIconPath = "";
let createBannerPath = "";
const builds = { list: [], selected: -1, loading: false, request: 0 };
/* Version & loader editor in the profile settings pane. */
const vedit = { key: "", mc: "", loader: "any", build: "", origMc: "",
                req: 0, busy: false, optionsFor: "" };

const mods = { hits: [], selected: -1, loader: "any", game: "", kind: "mod",
               source: "modrinth",
               key: "", searchedKey: "", busy: false, installed: null,
               installing: new Map(), versionsPicked: new Map(),
               viewSeq: 0, installSeq: 0,
               statusSeq: 0, statusLoading: false, profile: "",
               checked: new Set(), checkedHits: new Map(), query: "", offset: 0, total: 0,
               rowStatus: new Map(), rowUpdates: null, rowUpdatesKey: "",
               details: null, detailsSeq: 0, detailsCache: new Map(),
               fullOpen: false, fullClosing: false, pageSeq: 0,
               searchActive: false, pendingSearch: null,
               loadingMore: false, searchSeq: 0 };
/* Each profile keeps its own mod browser: search text, results and selection. */
const browserStates = new Map();
const detail = { slug: "", contents: null, loading: false, pane: "mods",
                 request: 0, scrollSlug: "" };
let iconsKey = "";
const lb = { label: "Fabric", builds: [], selected: -1, key: "", loading: false, busy: false,
             statusText: "", statusError: false, startedAt: 0, ticker: null };
const logs = {
  pending: "", buffer: [], timer: null, stick: true,
  el: "#log-console",
  visible: () => screen === "settings" && settingsTab === "logs"
    && logsTab === "launcher",
};
const gameLogs = {
  pending: "", buffer: [], timer: null, stick: true,
  el: "#game-log-console",
  visible: () => screen === "profiles" && detail.pane === "logs",
};
/* Screenshot previews: the grid rechecks the folder while it is visible and
   re-renders only when a new file or a size changes. The viewer keeps the
   full list so the arrows can page through it without asking the backend. */
const shots = {
  timer: null, key: "", open: null, list: [], index: 0, slug: "",
  zoom: 1, panX: 0, panY: 0, bound: false, copyTimer: 0,
  origin: null, closing: false, hideTimer: 0, animTimer: 0, token: 0,
};

const createLogLines = [];
const loaderLogLines = [];

/* ---------------------------------------------------------------- helpers */

function api() { return window.pywebview && window.pywebview.api; }

async function callQuiet(method, ...args) {
  const bridge = api();
  if (!bridge || typeof bridge[method] !== "function") {
    return { error: "The interface is still starting." };
  }
  try {
    const result = (await bridge[method](...args)) ?? {};
    rememberResultBackup(result, method);
    return result;
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
}

async function call(method, ...args) {
  const bridge = api();
  if (!bridge || typeof bridge[method] !== "function") {
    return { error: "The interface is still starting." };
  }
  try {
    const result = (await bridge[method](...args)) ?? {};
    rememberResultBackup(result, method);
    // Bridge methods report failures as {ok: false, error}. Show them even if
    // the caller only puts the message in the status bar. Polling is exempt:
    // if the backend dies it fails continuously and one toast is enough.
    if (method !== "poll" && result && result.error) {
      showErrorToast(result.error, "Launcher error");
    }
    return result;
  } catch (err) {
    const message = String((err && err.message) || err);
    showErrorToast(message, "Launcher error");
    return { error: message };
  }
}

function elem(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

/* Played seconds, rendered like "12 h 34 min"; the i18n layer translates it. */
function formatPlaytime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours && minutes) return `${hours} h ${minutes} min`;
  if (hours) return `${hours} h`;
  if (minutes) return `${minutes} min`;
  return total > 0 ? "< 1 min" : "0 min";
}

/* Icon sprite node for markup created at runtime. */
function iconNode(id) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  const use = document.createElementNS(ns, "use");
  const href = typeof materialIconHref === "function"
    ? materialIconHref(id) : "#" + id;
  use.setAttribute("href", href);
  if (href.startsWith("#m3-")) {
    svg.classList.add("m3-icon");
    use.dataset.classicHref = "#" + id;
  }
  svg.appendChild(use);
  return svg;
}

function setStatus(text, error = false) {
  const bar = $("#status");
  // Keep the button itself intact so the Material ripple added by
  // material.js survives status updates; only its label changes.
  const label = $("#status-label") || bar;
  label.textContent = text;
  bar.classList.toggle("error", !!error);
  if (text) recordStatus(text, error);
  if (statusHistoryIsOpen()) renderStatusHistory();
  if (error && text) showErrorToast(text, "Error");
}

/* ---------------------------------------------------------- status history */

/* Session-only log behind the status label: the last messages the bar showed,
   newest first in the popover. Nothing is persisted. */
const statusLog = [];
const STATUS_LOG_LIMIT = 60;
let statusCopyTimer = 0;
let historyCopyTimer = 0;
/* How long the automatic entry of an action may be adopted by the status line
   its screen shows, and how recent a status line must be to receive the
   rollback point of a bridge call that just resolved. */
const STATUS_AUTO_ADOPT_MS = 2000;
/* A status event that arrived just before the matching bridge call resolved
   may be sitting at the end of the log; only lines this fresh are adopted. */
const STATUS_BACKUP_MATCH_MS = 5000;

/* Readable outcome for actions that report their result without a message. */
const STATUS_ACTION_LABELS = {
  content_install: "Content installed.",
  content_uninstall: "Content removed.",
  content_update: "Content updated.",
  pack_install: "Resource pack installed.",
  pack_uninstall: "Resource pack removed.",
  pack_update: "Resource pack updated.",
  profile_file_write: "File saved.",
  profile_file_rename: "Item renamed.",
  profile_file_delete: "Item deleted.",
  profile_file_mkdir: "Folder created.",
  profile_file_create: "File created.",
  profile_file_import: "Files imported.",
  profile_file_undo: "Change undone.",
  profile_file_redo: "Change redone.",
  profile_trash_restore: "File restored.",
  loader_install: "Loader installed.",
  packs_save: "Pack list saved.",
  pack_action: "Resource pack changed.",
  pack_toggle: "Resource pack switched.",
  modpack_update: "Modpack updated.",
  servers_save: "Servers saved.",
  optimize_apply: "Optimization applied.",
  optimize_disable: "Optimization turned off.",
  update_instance: "Profile updated.",
  verify_files: "Game files checked.",
  mods_fix_conflicts: "Mod conflicts fixed.",
  apply_game_defaults: "Game defaults written.",
  instance_set_java_args: "Java arguments saved.",
  instance_apply_jvm: "JVM preset applied.",
  instance_set_auto_backup: "Backup option saved.",
  instance_set_account: "Profile account changed.",
  instance_optimize: "Profile optimized.",
  set_ram: "Profile memory updated.",
  set_game_defaults: "Game defaults saved.",
  mods_install: "Mod installed.",
  mods_uninstall: "Mod removed.",
  mods_update: "Mod updated.",
  mods_update_all: "Mods updated.",
  mods_change_version: "Mod version changed.",
  mods_toggle: "Mod switched.",
  mods_ignore_conflict: "Mod conflict ignored.",
  mods_fix_apply: "Mod problems fixed.",
  mods_install_missing: "Missing mods installed.",
  crash_fix: "Launch problem fixed.",
  crash_apply: "Crash fixes applied.",
  set_profile_icon: "Profile icon updated.",
  clear_profile_icon: "Profile icon removed.",
  set_profile_banner: "Build banner updated.",
  clear_profile_banner: "Build banner removed.",
  shared_sync: "Shared build synced.",
  vcs_restore: "Change rolled back.",
};

function statusActionResultLabel(method) {
  return STATUS_ACTION_LABELS[method] || "Done.";
}

function rememberResultBackup(result, method = "") {
  if (!result || result.backup_id === undefined || result.backup_id === null) return;
  const id = String(result.backup_id).trim();
  if (!id) return;
  const now = Date.now();
  const message = String(result.message || "").trim();
  // A status event can reach the history before the bridge call resolves;
  // attach the rollback id to that entry right away instead of losing it.
  if (message) {
    for (let i = statusLog.length - 1; i >= 0; i -= 1) {
      const entry = statusLog[i];
      const age = now - (entry.at || 0);
      if (age > STATUS_BACKUP_MATCH_MS) break;
      if (entry.backupId || entry.error) continue;
      if (entry.text === message || entry.text.includes(message)
          || message.includes(entry.text)) {
        entry.backupId = id;
        if (statusHistoryIsOpen()) renderStatusHistory();
        return;
      }
    }
  }
  // No matching status line was recorded yet. Keep the outcome in the history
  // with its rollback point; when the screen reports its own wording for this
  // action right after the call returns, recordStatus() adopts this entry.
  const entry = {
    text: message || statusActionResultLabel(method),
    error: false,
    time: statusClock(),
    backupId: id,
    auto: true,
    placeholder: !message,
    at: now,
  };
  statusLog.push(entry);
  if (statusLog.length > STATUS_LOG_LIMIT) statusLog.shift();
  if (statusHistoryIsOpen()) renderStatusHistory();
}

function statusClock() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function recordStatus(text, error = false, backupOverride = undefined) {
  const value = String(text == null ? "" : text).trim();
  if (!value) return;
  const now = Date.now();
  const hasOverride = backupOverride !== undefined;
  const overrideId = hasOverride ? String(backupOverride || "") : "";
  const last = statusLog[statusLog.length - 1];
  // The action just finished and left an automatic entry: the status line the
  // screen shows now is its outcome, so reuse the entry and keep its rollback
  // point instead of adding a second line for the same action. Require the
  // line to match (or the entry to be a placeholder) so an unrelated status
  // that arrives in the same couple of seconds cannot steal the rollback point.
  if (last && last.auto && last.backupId && !error
      && (last.placeholder || last.text === value)
      && now - (last.at || 0) <= STATUS_AUTO_ADOPT_MS
      // A batch records its own combined outcome; keep the individual item's
      // rollback point on its entry unless both point at the same snapshot.
      && (!hasOverride || overrideId === last.backupId)) {
    last.text = value;
    last.error = false;
    last.time = statusClock();
    last.at = now;
    last.auto = false;
    last.placeholder = false;
    if (hasOverride) last.backupId = overrideId;
    return;
  }
  // Status bars often repeat the same line while a job runs; keep one entry
  // and just refresh its time instead of flooding the history.
  if (last && last.text === value && last.error === !!error) {
    last.time = statusClock();
    last.at = now;
    last.auto = false;
    last.placeholder = false;
    if (hasOverride) last.backupId = overrideId;
    return;
  }
  statusLog.push({
    text: value,
    error: !!error,
    time: statusClock(),
    backupId: hasOverride ? overrideId : "",
    at: now,
  });
  if (statusLog.length > STATUS_LOG_LIMIT) statusLog.shift();
}

function statusHistoryIsOpen() {
  const panel = $("#status-history");
  return !!panel && !panel.hidden;
}

function statusLabelText() {
  const label = $("#status-label") || $("#status");
  return label ? label.textContent.trim() : "";
}

function flashHistoryIconButton(button, use, ok) {
  if (!button) return;
  button.classList.toggle("copied", ok);
  button.classList.toggle("failed", !ok);
  if (use && typeof setIconHref === "function") {
    setIconHref(use, ok ? "i-check" : "i-x");
  }
  setTimeout(() => {
    button.classList.remove("copied", "failed");
    if (use && typeof setIconHref === "function") setIconHref(use, "i-copy");
  }, 1200);
}

function copyHistoryEntry(entry, button, use) {
  copyStatusText(entry.text).then((ok) => flashHistoryIconButton(button, use, ok));
}

let rollbackInFlight = false;

async function rollbackStatusChange(entry) {
  if (!entry || !entry.backupId || rollbackInFlight) return;
  rollbackInFlight = true;
  closeStatusHistory();
  setStatus("Rolling back the change…");
  let result;
  try {
    result = await call("vcs_restore", entry.backupId);
  } finally {
    rollbackInFlight = false;
  }
  if (!result || result.ok === false || result.error) {
    setStatus((result && result.error) || "Could not roll back the change.", true);
    return;
  }
  if (result.state && typeof applyState === "function") {
    applyState(result.state);
  } else if (typeof refreshState === "function") {
    await refreshState();
  }
  if (typeof detail === "object" && detail) detail.contents = null;
  if (typeof loadProfileContents === "function") loadProfileContents(true, true);
  if (result.vcs && typeof vcs === "object" && vcs) {
    vcs.data = result.vcs;
    if (typeof renderBuildVersions === "function") renderBuildVersions();
  }
  if (typeof resetRowStatusState === "function") resetRowStatusState();
  if (typeof refreshRowStatuses === "function") refreshRowStatuses(true);
  if (typeof refreshModStatus === "function") refreshModStatus();
  setStatus(result.message || "The change was rolled back.");
}

function renderStatusHistory() {
  const list = $("#status-history-list");
  if (!list) return;
  list.replaceChildren();
  const entries = statusLog.length
    ? statusLog.slice().reverse()
    : [{ text: statusLabelText() || "Ready.", error: false, time: "", backupId: "" }];
  for (const entry of entries) {
    const item = elem("li", entry.error
      ? "status-history-item error" : "status-history-item");
    item.appendChild(elem("span", "status-history-time", entry.time || "—"));
    item.appendChild(elem("span", "status-history-text", entry.text));
    const actions = elem("div", "status-history-actions");
    const copy = elem("button", "status-history-copy");
    copy.type = "button";
    copy.title = "Copy this message";
    copy.setAttribute("aria-label", "Copy this message");
    const copyIcon = iconNode("i-copy");
    copy.appendChild(copyIcon);
    const copyUse = copyIcon.querySelector("use");
    copy.addEventListener("click", (event) => {
      event.stopPropagation();
      copyHistoryEntry(entry, copy, copyUse);
    });
    actions.appendChild(copy);
    if (entry.backupId) {
      const rollback = elem("button", "status-history-rollback");
      rollback.type = "button";
      rollback.title = "Roll back this change";
      rollback.setAttribute("aria-label", "Roll back this change");
      rollback.appendChild(iconNode("i-undo"));
      rollback.appendChild(elem("span", "status-history-rollback-label", "Roll back"));
      rollback.addEventListener("click", (event) => {
        event.stopPropagation();
        rollbackStatusChange(entry);
      });
      actions.appendChild(rollback);
    }
    item.appendChild(actions);
    list.appendChild(item);
  }
}

function openStatusHistory() {
  const panel = $("#status-history");
  const bar = $("#status");
  if (!panel) return;
  renderStatusHistory();
  panel.hidden = false;
  if (bar) bar.setAttribute("aria-expanded", "true");
  const close = $("#status-history-close");
  if (close) close.focus({ preventScroll: true });
}

function closeStatusHistory(focusBar = false) {
  const panel = $("#status-history");
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  const bar = $("#status");
  if (!bar) return;
  bar.setAttribute("aria-expanded", "false");
  if (focusBar) bar.focus({ preventScroll: true });
}

function toggleStatusHistory() {
  if (statusHistoryIsOpen()) closeStatusHistory();
  else openStatusHistory();
}

function statusFallbackCopy(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch (_) {
    ok = false;
  }
  area.remove();
  return ok;
}

function copyStatusText(text) {
  const value = String(text == null ? "" : text);
  if (!value) return Promise.resolve(false);
  let done = false;
  const fallback = () => {
    if (done) return false;
    done = true;
    return statusFallbackCopy(value);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    // WebView2 can leave the clipboard promise pending without focus, so the
    // selection-based fallback also runs if the write does not settle.
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(fallback()), 700);
      navigator.clipboard.writeText(value).then(
        () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(true);
        },
        () => {
          if (done) return;
          clearTimeout(timer);
          resolve(fallback());
        },
      );
    });
  }
  return Promise.resolve(fallback());
}

function flashCopyButton(button, use, ok, copiedId, failedId, restoreId) {
  if (!button) return;
  clearTimeout(statusCopyTimer);
  button.classList.toggle("copied", ok);
  button.classList.toggle("failed", !ok);
  if (use && typeof setIconHref === "function") {
    setIconHref(use, ok ? copiedId : failedId);
  }
  statusCopyTimer = setTimeout(() => {
    button.classList.remove("copied", "failed");
    if (use && typeof setIconHref === "function") setIconHref(use, restoreId);
  }, 1400);
}

function copyCurrentStatus() {
  const button = $("#status-copy");
  const use = button && button.querySelector("use");
  copyStatusText(statusLabelText()).then((ok) => {
    flashCopyButton(button, use, ok, "i-check", "i-x", "i-copy");
  });
}

function statusHistoryText() {
  const rows = $$("#status-history-list .status-history-item");
  if (rows.length) {
    return rows.map((row) => {
      const time = row.querySelector(".status-history-time");
      const text = row.querySelector(".status-history-text");
      const stamp = time ? time.textContent : "";
      return `${stamp ? `${stamp}  ` : ""}${text ? text.textContent : ""}`;
    }).join("\r\n");
  }
  return statusLabelText();
}

function copyStatusHistory() {
  const button = $("#status-history-copy");
  copyStatusText(statusHistoryText()).then((ok) => {
    if (!button) return;
    clearTimeout(historyCopyTimer);
    button.classList.toggle("copied", ok);
    button.classList.toggle("failed", !ok);
    button.textContent = ok ? "Copied" : "Copy failed";
    historyCopyTimer = setTimeout(() => {
      button.classList.remove("copied", "failed");
      button.textContent = "Copy history";
    }, 1400);
  });
}

function initStatusHistory() {
  const bar = $("#status");
  const copy = $("#status-copy");
  const panel = $("#status-history");
  if (!bar || !copy || !panel || panel.dataset.wired) return;
  panel.dataset.wired = "1";

  bar.addEventListener("click", toggleStatusHistory);
  copy.addEventListener("click", copyCurrentStatus);

  const copyAll = $("#status-history-copy");
  if (copyAll) copyAll.addEventListener("click", copyStatusHistory);
  const close = $("#status-history-close");
  if (close) close.addEventListener("click", () => closeStatusHistory(true));

  document.addEventListener("pointerdown", (event) => {
    if (!statusHistoryIsOpen()) return;
    if (panel.contains(event.target) || bar.contains(event.target)) return;
    closeStatusHistory();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !statusHistoryIsOpen()) return;
    event.preventDefault();
    closeStatusHistory(true);
  });
}

function screenStatus(name, text, error = false) {
  const id = { create: "#create-status", mods: "#mods-status", loaders: "#loaders-status" }[name];
  const node = id && $(id);
  if (!node) return;
  node.textContent = text;
  node.classList.toggle("error", !!error);
  // Actions on these screens report their outcome on a screen-local bar.
  // When the backend returned a rollback point for such a call, confirm its
  // automatic history entry so the history keeps the line with its button.
  if (text && !error) {
    const last = statusLog[statusLog.length - 1];
    const value = String(text).trim();
    if (last && last.auto && last.backupId
        && (last.placeholder || last.text === value)
        && Date.now() - (last.at || 0) <= STATUS_AUTO_ADOPT_MS) {
      last.text = value || last.text;
      last.time = statusClock();
      last.at = Date.now();
      last.auto = false;
      last.placeholder = false;
      if (statusHistoryIsOpen()) renderStatusHistory();
    }
  }
  if (error && text) showErrorToast(text, "Error");
}

/* ---------------------------------------------------------------- toasts */

/* Small cards in the lower-right corner for crashes and failed actions.
   They auto-dismiss, pause while the pointer is over them, and keep the last
   few messages on screen. Built with plain DOM calls so the global error
   handler can use them even very early in page load. */
const toastHistory = new Map();

function toastMessage(value, limit = 600) {
  const text = String(value == null ? "" : value).replace(/\r/g, "").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}…`;
}

function toastIcon(id, cls) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", cls ? `icon ${cls}` : "icon");
  const use = document.createElementNS(ns, "use");
  const href = typeof materialIconHref === "function"
    ? materialIconHref(id) : "#" + id;
  use.setAttribute("href", href);
  if (href.startsWith("#m3-")) {
    svg.classList.add("m3-icon");
    use.dataset.classicHref = "#" + id;
  }
  svg.appendChild(use);
  return svg;
}

function dismissToast(node) {
  if (!node || node.classList.contains("leaving") || !node.isConnected) return;
  node.classList.add("leaving");
  window.setTimeout(() => node.remove(), 180);
}

function showErrorToast(message, title = "Error") {
  const text = toastMessage(message, 8000);
  const stack = document.getElementById("toast-stack");
  if (!text || !stack) return;
  const now = Date.now();
  const seen = toastHistory.get(text);
  if (seen && now - seen < 4000) return;
  toastHistory.set(text, now);
  for (const [key, stamp] of toastHistory) {
    if (now - stamp > 60000) toastHistory.delete(key);
  }

  const node = document.createElement("div");
  node.className = "toast";
  node.setAttribute("role", "alert");
  const body = document.createElement("div");
  body.className = "toast-body";
  const heading = document.createElement("div");
  heading.className = "toast-title";
  heading.textContent = String(title || "Error");
  const line = document.createElement("div");
  line.className = "toast-text";
  line.textContent = text;
  body.append(heading, line);

  // Long errors are clipped to a few calm lines; the full text is one click
  // away instead of living in a cramped scroll box.
  const more = document.createElement("button");
  more.className = "toast-more";
  more.type = "button";
  more.textContent = "Show full";
  more.hidden = true;
  more.setAttribute("aria-expanded", "false");
  body.appendChild(more);

  const close = document.createElement("button");
  close.className = "toast-close";
  close.type = "button";
  close.title = "Dismiss";
  close.setAttribute("aria-label", "Dismiss notification");
  close.appendChild(toastIcon("i-x"));
  close.addEventListener("click", () => dismissToast(node));
  node.append(toastIcon("i-alert", "toast-icon"), body, close);
  stack.appendChild(node);
  // The stack is intentionally small: the oldest cards go first.
  while (stack.children.length > 3) stack.firstElementChild.remove();

  requestAnimationFrame(() => {
    const clipped = line.scrollHeight - line.clientHeight > 1;
    if (clipped || text.length > 180) more.hidden = false;
  });

  let timer = 0;
  const arm = (ms) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => dismissToast(node), ms);
  };
  arm(9000);
  node.addEventListener("pointerenter", () => window.clearTimeout(timer));
  node.addEventListener("pointerleave", () => {
    window.clearTimeout(timer);
    if (!node.classList.contains("expanded")) arm(2500);
  });

  more.addEventListener("click", () => {
    const expanded = node.classList.toggle("expanded");
    more.textContent = expanded ? "Show less" : "Show full";
    more.setAttribute("aria-expanded", expanded ? "true" : "false");
    if (expanded) {
      window.clearTimeout(timer);
    } else {
      arm(4000);
    }
  });
}

/* --------------------------------------------------------------- notices */

/* Routine successes (a mod finished downloading, a resource pack was
   installed) get a quiet card at the top of the window instead of the red
   crash toasts in the lower-right corner. A thin line on the card's top edge
   drains while the card waits, so it never vanishes without warning. */
function showNotice(message, options = {}) {
  const stack = document.getElementById("notice-stack");
  const text = toastMessage(message);
  if (!stack || !text) return null;
  const title = String(options.title || "Done");
  const duration = Math.max(1800, Number(options.duration) || 4200);
  const iconName = options.icon || "i-check";
  // Quiet, desaturated semantic tones (not the accent colour): green for
  // successes, blue-grey for progress/refresh, amber for issues. Callers can
  // force one with options.tone.
  let tone = String(options.tone || "");
  if (!tone) {
    if (iconName === "i-alert" || /fail|could not|unable|error/i.test(title)) {
      tone = "warn";
    } else if (iconName === "i-refresh") {
      tone = "info";
    } else {
      tone = "success";
    }
  }

  const node = document.createElement("div");
  node.className = "notice";
  node.dataset.tone = tone;
  node.setAttribute("role", "status");
  node.style.setProperty("--notice-life", `${duration}ms`);

  const progress = document.createElement("span");
  progress.className = "notice-progress";
  progress.setAttribute("aria-hidden", "true");

  const icon = document.createElement("span");
  icon.className = "notice-icon";
  icon.appendChild(toastIcon(iconName));

  const body = document.createElement("div");
  body.className = "notice-body";
  const heading = document.createElement("div");
  heading.className = "notice-title";
  heading.textContent = title;
  const line = document.createElement("div");
  line.className = "notice-text";
  line.textContent = text;
  // The second line is the item's own name, not interface copy.
  line.setAttribute("data-i18n-skip", "");
  body.append(heading, line);

  const close = document.createElement("button");
  close.className = "notice-close";
  close.type = "button";
  close.title = "Dismiss";
  close.setAttribute("aria-label", "Dismiss notification");
  close.appendChild(toastIcon("i-x"));

  node.append(progress, icon, body, close);
  stack.prepend(node);
  // The newest successes stay visible; older cards make room for them.
  while (stack.children.length > 4) stack.lastElementChild.remove();

  let timer = 0;
  let startedAt = performance.now();
  let remaining = duration;
  let leaving = false;
  const leave = () => {
    if (leaving || !node.isConnected) return;
    leaving = true;
    window.clearTimeout(timer);
    node.classList.add("leaving");
    window.setTimeout(() => node.remove(), 200);
  };
  const startTimer = (milliseconds) => {
    window.clearTimeout(timer);
    startedAt = performance.now();
    timer = window.setTimeout(leave, Math.max(600, milliseconds));
  };
  close.addEventListener("click", leave);
  node.addEventListener("pointerenter", () => {
    window.clearTimeout(timer);
    remaining = Math.max(600, remaining - (performance.now() - startedAt));
    node.classList.add("notice-paused");
  });
  node.addEventListener("pointerleave", () => {
    node.classList.remove("notice-paused");
    startTimer(remaining);
  });
  startTimer(remaining);
  return node;
}

function instanceKey() {
  return S.instance ? `${S.instance.slug}|${S.instance.version}` : "";
}

/* Mods only work in profiles that have a mod loader installed. */
function modsAllowed() {
  return !S.instance
    || ["fabric", "forge", "neoforge", "quilt"].includes(S.instance.loader);
}

/* Feature controls stay clickable even when a prerequisite is missing: the
   reason is kept on the element and explained as a toast instead of leaving
   the user with a greyed-out button and no idea why. */
function gateControl(node, reason) {
  if (!node) return;
  if (reason) {
    node.dataset.gate = reason;
    node.removeAttribute("disabled");
    node.setAttribute("aria-disabled", "true");
    node.classList.add("is-gated");
    if (node._gatedTitle == null) node._gatedTitle = node.title || "";
    node.title = reason;
  } else {
    delete node.dataset.gate;
    node.removeAttribute("aria-disabled");
    node.classList.remove("is-gated");
    if (node._gatedTitle != null) {
      if (node.title) node.title = node._gatedTitle;
      else node.removeAttribute("title");
      node._gatedTitle = null;
    }
  }
}

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-gate]") : null;
  if (!target) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  showErrorToast(target.dataset.gate, "Not yet");
}, true);

function browserKey() {
  return `${mods.kind}|${mods.source}|${instanceKey()}`;
}

function stateInstanceKey(state) {
  return state && state.instance ? `${state.instance.slug}|${state.instance.version}` : "";
}

function fmtCount(value) {
  const n = Number(value) || 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function profileLetter(name) {
  return (String(name || "?").trim().charAt(0) || "?").toUpperCase();
}

/* Builds without a custom icon show the instance mark instead of an initial,
   so the tile never changes when the build is renamed. Pass a node to reuse an
   existing tile, or omit it to create one. */
function defaultBuildIcon(node) {
  const tile = node || elem("span", "profile-default-icon");
  tile.replaceChildren(iconNode("i-world"));
  tile.classList.add("profile-default-icon");
  return tile;
}

function fillAvatar(node, url, name) {
  node.replaceChildren();
  const letter = (name || "?").trim().charAt(0).toUpperCase() || "?";
  node.appendChild(elem("span", "avatar-letter", letter));
  if (!url) return;
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  img.src = url;
  img.addEventListener("error", () => img.remove());
  node.appendChild(img);
}

function avatarNode(url, name, cls) {
  const node = elem("span", "avatar" + (cls ? ` ${cls}` : ""));
  fillAvatar(node, url, name);
  return node;
}

/* Mod icon: the Modrinth picture first, the icon inside the jar as fallback. */
function modAvatar(mod) {
  const node = elem("span", "avatar pane-icon");
  node.appendChild(elem("span", "avatar-letter",
    (mod.title || "?").trim().charAt(0).toUpperCase() || "?"));
  const sources = [mod.icon_url, mod.icon].filter(Boolean);
  if (!sources.length) return node;
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  let index = 0;
  img.addEventListener("error", () => {
    index += 1;
    if (index < sources.length) img.src = sources[index];
    else img.remove();
  });
  img.src = sources[0];
  node.appendChild(img);
  return node;
}

function makeRow({ title, side, selected, cls, icon, onClick }) {
  const hasIcon = icon !== undefined;
  const row = elem("button", "row" + (cls ? ` ${cls}` : "") +
    (hasIcon ? " has-icon" : ""));
  row.type = "button";
  if (hasIcon) row.appendChild(avatarNode(icon, title));
  row.appendChild(elem("span", "row-title", title));
  if (side) row.appendChild(elem("span", "row-side", side));
  if (selected) row.classList.add("selected");
  if (onClick) row.addEventListener("click", onClick);
  return row;
}

function setSeg(selector, value) {
  $$(`${selector} button`).forEach((button) => {
    const key = button.dataset.loader ?? button.dataset.kind
      ?? button.dataset.source;
    button.classList.toggle("on", key === value);
  });
  updateSegFill($(selector));
}

/* ------------------------------------------- sliding active fill for tabs */

const FILL_CONTAINERS = [
  "#tabs", "#side-nav", "#detail-tabs",
  "#skin-library-seg",
  "#kind-seg", "#source-seg", "#loader-seg", "#loaders-seg",
  "#mode-seg", "#lang-seg", "#winter-seg", "#brand-seg",
  "#nav-seg", "#builds-seg",
  "#pet-switch",
  "#settings-tabs", "#logs-tabs",
  "#welcome-mode", "#welcome-design",
  ".home-view-tabs", "#welcome-pack-sources",
];

function segActiveButton(container) {
  return [...container.querySelectorAll(":scope > button")].find(
    (button) => button.classList.contains("on")
      || button.classList.contains("active")) || null;
}

function updateSegFill(container, instant = false) {
  if (!container) return;
  // Material segmented buttons draw their own selection indicator.
  if (container.classList.contains("m3-seg")) return;
  let fill = container.querySelector(".seg-fill");
  if (!fill) {
    fill = document.createElement("span");
    fill.className = "seg-fill";
    fill.setAttribute("aria-hidden", "true");
    container.appendChild(fill);
  }
  const active = segActiveButton(container);
  if (!active || !active.offsetWidth) {
    fill.classList.add("off");
    return;
  }
  const snap = instant || !fill.classList.contains("animate")
    || fill.classList.contains("off");
  // A snapped fill arrives instantly, so its label must not wait either.
  container.classList.toggle("seg-snap", snap);
  fill.classList.remove("off");
  if (snap) fill.classList.add("instant");
  fill.style.width = `${active.offsetWidth}px`;
  fill.style.height = `${active.offsetHeight}px`;
  fill.style.transform =
    `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
  if (!fill.classList.contains("animate")) {
    requestAnimationFrame(() => {
      fill.classList.add("animate");
      fill.classList.remove("instant");
    });
  } else if (snap) {
    requestAnimationFrame(() => fill.classList.remove("instant"));
  }
}

function updateAllSegFills(instant = false, skip = null) {
  for (const selector of FILL_CONTAINERS) {
    // Hidden panes need an instant re-measure, but the rail that was just
    // clicked has to keep its slide: snapping it would cancel the transition.
    if (skip && selector === skip) continue;
    updateSegFill($(selector), instant);
  }
}

/* The pill that followed the pointer over the buttons has been removed.
   These stay as no-op hooks because other modules still call them. */

function updateSegHover() {}

function updateAllSegHovers() {}

function resetSegHovers() {}

function initSegHover() {}

/* The sidebar animates its width when the panel expands or collapses, and the
   sub-tabs inside it resize on almost every frame. Measuring the sliding fill
   once at the start of that animation leaves it at the old width, so the rail
   is watched and its fill is pinned to the active button every frame. */
function syncRailSegments() {
  const container = $("#side-nav");
  if (!container) return;
  updateSegFill(container, true);
}

let railObserver = null;

function initSegResize() {
  if (railObserver || typeof ResizeObserver !== "function") return;
  const side = $(".side");
  if (!side) return;
  railObserver = new ResizeObserver(() => syncRailSegments());
  railObserver.observe(side);
}

/* ----------------------------------------- custom dropdowns for <select> */

/* Every native select stays in the DOM (hidden) so all existing code that
   sets .value/.disabled, rebuilds options or listens for change keeps
   working untouched; the custom button and menu mirror it. */
/* A dropdown option may carry its own artwork: an image path (loader logos)
   or an icon-sprite id such as "#i-builds". The same mark is shown in the
   trigger and in the open list, so the loader picker feels like one control. */
function vselIconNode(icon) {
  if (!icon) return null;
  if (icon.startsWith("#")) return iconNode(icon.slice(1));
  const img = document.createElement("img");
  img.className = "vsel-icon-img";
  img.src = icon;
  img.alt = "";
  return img;
}

function fillVselIcon(holder, icon) {
  if (!holder) return;
  holder.replaceChildren();
  const node = vselIconNode(icon);
  if (node) holder.appendChild(node);
  holder.classList.toggle("hidden", !node);
}

function syncVsel(select) {
  const wrap = select.parentElement;
  if (!wrap || !wrap.classList.contains("vsel")) return;
  const option = select.options[select.selectedIndex];
  const label = wrap.querySelector(".vsel-label");
  if (label) label.textContent = option ? option.text : "";
  fillVselIcon(wrap.querySelector(".vsel-btn .vsel-icon"),
               option ? option.dataset.icon || "" : "");
  const btn = wrap.querySelector(".vsel-btn");
  if (btn) btn.disabled = select.disabled;
  for (const item of wrap.querySelectorAll(".vsel-option")) {
    item.classList.toggle("selected", item.dataset.value === select.value);
  }
}

function renderVselMenu(select) {
  const wrap = select.parentElement;
  if (!wrap || !wrap.classList.contains("vsel")) return;
  const menu = wrap.querySelector(".vsel-menu");
  menu.replaceChildren();
  for (const option of select.options) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "vsel-option";
    item.setAttribute("role", "option");
    item.dataset.value = option.value;
    if (option.dataset.icon) {
      const holder = elem("span", "vsel-option-icon");
      holder.appendChild(vselIconNode(option.dataset.icon));
      item.appendChild(holder);
    }
    item.appendChild(elem("span", "vsel-option-label", option.text));
    const check = iconNode("i-check");
    check.classList.add("vsel-check");
    item.appendChild(check);
    menu.appendChild(item);
  }
  syncVsel(select);
}

function closeVsel(wrap) {
  if (!wrap || !wrap.classList.contains("open")) return;
  wrap.classList.remove("open");
  const btn = wrap.querySelector(".vsel-btn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function upgradeSelect(select) {
  if (select.dataset.vsel) return;
  select.dataset.vsel = "1";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "vsel-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  const ariaLabel = select.getAttribute("aria-label");
  if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
  btn.appendChild(elem("span", "vsel-icon hidden"));
  btn.appendChild(elem("span", "vsel-label"));
  btn.appendChild(iconNode("i-chev"));

  const menu = document.createElement("div");
  menu.className = "vsel-menu";
  menu.setAttribute("role", "listbox");
  menu.setAttribute("data-i18n-skip", "");

  const wrap = document.createElement("div");
  wrap.className = "vsel";
  wrap.appendChild(btn);
  wrap.appendChild(menu);
  // The button must precede the hidden select inside the wrapper so a
  // wrapping <label> forwards its click to the button, not to the invisible
  // native control.
  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);
  select.classList.add("vsel-native");

  /* Mirror value/disabled writes so existing code keeps working while the
     custom UI stays in sync. */
  const proto = HTMLSelectElement.prototype;
  const nativeValue = Object.getOwnPropertyDescriptor(proto, "value");
  const nativeDisabled = Object.getOwnPropertyDescriptor(proto, "disabled");
  Object.defineProperty(select, "value", {
    configurable: true,
    get: () => nativeValue.get.call(select),
    set: (value) => {
      nativeValue.set.call(select, value);
      syncVsel(select);
    },
  });
  Object.defineProperty(select, "disabled", {
    configurable: true,
    get: () => nativeDisabled.get.call(select),
    set: (value) => {
      nativeDisabled.set.call(select, value);
      syncVsel(select);
    },
  });

  btn.addEventListener("click", () => {
    if (select.disabled) return;
    const open = wrap.classList.toggle("open");
    btn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    const selected = menu.querySelector(".vsel-option.selected");
    if (selected) {
      menu.scrollTop = Math.max(0,
        selected.offsetTop - menu.clientHeight / 2);
    }
    // Move focus into the list so arrows work right away, unless the menu
    // owns a search field that must keep the caret.
    if (!menu.querySelector("input")) {
      (selected || menu.querySelector(".vsel-option"))?.focus();
    }
  });
  menu.addEventListener("click", (event) => {
    const item = event.target.closest(".vsel-option");
    closeVsel(wrap);
    if (!item || select.disabled) return;
    btn.focus();
    if (item.dataset.value !== select.value) {
      select.value = item.dataset.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  wrap.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (wrap.classList.contains("open")) {
        event.preventDefault();
        closeVsel(wrap);
        btn.focus();
      }
      return;
    }
    if (!wrap.classList.contains("open")) return;
    if (event.key === "Tab") {
      closeVsel(wrap);
      return;
    }
    const items = [...menu.querySelectorAll(".vsel-option")];
    if (!items.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = items.indexOf(document.activeElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = index < 0
        ? items[0]
        : items[(index + step + items.length) % items.length];
      next.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      (event.key === "Home" ? items[0] : items[items.length - 1]).focus();
    }
  });

  new MutationObserver(() => renderVselMenu(select)).observe(select, {
    childList: true, subtree: true, characterData: true,
  });
  renderVselMenu(select);
}

function upgradeSelects() {
  $$("select").forEach(upgradeSelect);
}

/* --------------------------------------------- truncated labels tooltip */

/* Any label cut off with an ellipsis reveals its full text on hover. The
   tooltip sits on <body> with fixed positioning so scroll containers and
   clipping panels can never trim it; labels that already carry a title
   (or the rail cards with their own floating tip) are left alone. */
const ellipsisTip = $("#ellipsis-tip");
let ellipsisTipTarget = null;

function hideEllipsisTip() {
  ellipsisTipTarget = null;
  if (ellipsisTip) ellipsisTip.classList.remove("show");
}

function truncatedLabelFor(node) {
  let el = node && node.nodeType === 1 ? node : node && node.parentElement;
  while (el && el !== document.body && el !== document.documentElement) {
    if (el.closest("#profile-tip, #ellipsis-tip")) return null;
    const card = el.closest(".profile-card");
    // The narrow rail already shows its own floating tip for every card;
    // wider lists have no tip, so their cut-off names use this one.
    if (card && card.closest(".side")
        && !document.body.classList.contains("side-expanded")
        && !card.closest(".rail-wide")) return null;
    if (el.closest("[title]")) return null;
    if (!(el instanceof HTMLElement)) {
      el = el.parentElement;
      continue;
    }
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
        || tag === "OPTION" || tag === "OPTGROUP") {
      el = el.parentElement;
      continue;
    }
    if (!(el instanceof HTMLInputElement)) {
      const style = getComputedStyle(el);
      const clipsY = style.overflowY === "hidden" || style.overflowY === "clip";
      const clippedLine = style.textOverflow === "ellipsis"
        && (style.overflowX === "hidden" || style.overflowX === "clip")
        && el.scrollWidth > el.clientWidth + 1;
      const clamped = clipsY && style.webkitLineClamp
        && style.webkitLineClamp !== "none"
        && el.scrollHeight > el.clientHeight + 1;
      if (clippedLine || clamped) {
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (text) return { el, text };
      }
    }
    el = el.parentElement;
  }
  return null;
}

function showEllipsisTip(target) {
  if (!ellipsisTip) return;
  ellipsisTip.textContent = target.text;
  ellipsisTip.classList.add("show");
  const rect = target.el.getBoundingClientRect();
  const tipRect = ellipsisTip.getBoundingClientRect();
  const viewW = window.innerWidth;
  const viewH = window.innerHeight;
  const left = Math.max(8,
    Math.min(rect.left + rect.width / 2 - tipRect.width / 2,
             viewW - tipRect.width - 8));
  let top = rect.bottom + 8;
  if (top + tipRect.height > viewH - 8) top = rect.top - tipRect.height - 8;
  ellipsisTip.style.left = `${Math.max(8, left)}px`;
  ellipsisTip.style.top = `${Math.max(8, top)}px`;
  ellipsisTipTarget = target.el;
}

if (ellipsisTip) {
  document.addEventListener("pointerover", (event) => {
    const target = truncatedLabelFor(event.target);
    if (!target) {
      if (ellipsisTipTarget) hideEllipsisTip();
      return;
    }
    if (ellipsisTipTarget === target.el) return;
    showEllipsisTip(target);
  });
  document.addEventListener("pointerout", (event) => {
    if (!ellipsisTipTarget) return;
    if (event.relatedTarget && ellipsisTipTarget.contains(event.relatedTarget)) {
      return;
    }
    hideEllipsisTip();
  });
  document.addEventListener("pointerdown", hideEllipsisTip, true);
  document.addEventListener("scroll", hideEllipsisTip, true);
  window.addEventListener("resize", hideEllipsisTip);
  window.addEventListener("blur", hideEllipsisTip);
}

/* ------------------------------------------------------------- modal blur */

/* While a modal dialog is on screen the page behind it is blurred directly
   (WebView2 does not always paint backdrop-filter), except the window buttons
   so close, minimise and maximise stay usable. The class also drops the
   notification stacks below the dialog layer so they never cover its buttons. */
const DIALOG_MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]';
let dialogSyncFrame = 0;

function dialogVisible(node) {
  if (!node || !node.isConnected) return false;
  if (node.hidden || node.classList.contains("hidden")) return false;
  // Docked progress cards (Optimize / Download) float over the app while the
  // rest stays usable, so they must not blur or lock the page.
  if (node.classList.contains("docked")) return false;
  const rect = node.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  const style = getComputedStyle(node);
  return style.display !== "none" && style.visibility !== "hidden";
}

function syncDialogOpen() {
  dialogSyncFrame = 0;
  let open = false;
  for (const node of document.querySelectorAll(DIALOG_MODAL_SELECTOR)) {
    if (dialogVisible(node)) {
      open = true;
      break;
    }
  }
  document.body.classList.toggle("dialog-open", open);
}

function queueDialogSync() {
  if (dialogSyncFrame) return;
  dialogSyncFrame = requestAnimationFrame(syncDialogOpen);
}

new MutationObserver(queueDialogSync).observe(document.documentElement, {
  subtree: true, childList: true, attributes: true,
  attributeFilter: ["class", "hidden", "style", "aria-modal", "aria-hidden"],
});
window.addEventListener("resize", queueDialogSync);
syncDialogOpen();
