"use strict";

/* ------------------------------------------------------------------ mods */

function browserSourceLabel() {
  return SOURCE_LABELS[mods.source] || "Modrinth";
}

const KIND_ICONS = {
  mod: "i-mods",
  resourcepack: "i-layers",
  shader: "i-spark",
  datapack: "i-file",
  modpack: "i-archive",
};

const LOADER_LOGOS = {
  fabric: "loader-fabric.png",
  quilt: "loader-quilt.svg",
  forge: "loader-forge.svg",
  neoforge: "loader-neoforge.png",
};

const SOURCE_ICONS = {
  modrinth: "i-modrinth",
  curseforge: "i-curseforge",
};

/* The top notice says what happened; the item name is the second line. */
const CONTENT_NOTICE_TITLES = {
  mod: { installed: "Mod installed", removed: "Mod removed" },
  resourcepack: {
    installed: "Resource pack installed",
    removed: "Resource pack removed",
  },
  shader: {
    installed: "Shader pack installed",
    removed: "Shader pack removed",
  },
  datapack: {
    installed: "Datapack installed",
    removed: "Datapack removed",
  },
  modpack: { installed: "Modpack installed", removed: "Modpack removed" },
};

function contentNoticeTitle(kind, action) {
  const pair = CONTENT_NOTICE_TITLES[kind] || CONTENT_NOTICE_TITLES.mod;
  return pair[action] || pair.installed;
}

/* ------------------------------------------------ download queue monitor */

/* Every content download — a single card click, the Install button, a batch or
   an update from any screen — registers a task here. The dialog reuses the
   optimisation progress window styling and stays visible while anything is
   still queued or running. */
const downloadMonitor = {
  tasks: [], seq: 0, hideTimer: 0, bound: false, visible: false,
};

function downloadTaskTerminal(task) {
  return task.state === "done" || task.state === "failed";
}

function downloadKindIcon(kind) {
  if (kind === "resourcepack") return "i-layers";
  if (kind === "shader") return "i-spark";
  if (kind === "datapack") return "i-file";
  if (kind === "modpack") return "i-archive";
  return "i-mods";
}

function downloadModalHide(force = false) {
  const tasks = downloadMonitor.tasks;
  if (!force && tasks.some((task) => !downloadTaskTerminal(task))) return;
  if (downloadMonitor.hideTimer) {
    window.clearTimeout(downloadMonitor.hideTimer);
    downloadMonitor.hideTimer = 0;
  }
  downloadMonitor.tasks = [];
  downloadMonitor.visible = false;
  const modal = $("#download-modal");
  if (modal) modal.classList.add("hidden");
}

function bindDownloadModal() {
  if (downloadMonitor.bound) return;
  const modal = $("#download-modal");
  if (!modal) return;
  downloadMonitor.bound = true;
  const done = $("#btn-download-done");
  if (done) done.addEventListener("click", () => downloadModalHide());
  const close = $("#btn-download-close");
  if (close) close.addEventListener("click", () => downloadModalHide());
  modal.addEventListener("click", (event) => {
    if (event.target.hasAttribute("data-download-close")) downloadModalHide();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) {
      downloadModalHide();
    }
  });
}

function downloadTaskAdd(context, hit, action = "install") {
  bindDownloadModal();
  const tasks = downloadMonitor.tasks;
  if (tasks.length && tasks.every(downloadTaskTerminal)) {
    tasks.length = 0;
    downloadMonitor.visible = false;
  }
  if (downloadMonitor.hideTimer) {
    window.clearTimeout(downloadMonitor.hideTimer);
    downloadMonitor.hideTimer = 0;
  }
  const id = ++downloadMonitor.seq;
  const title = String(
    (hit && (hit.title || hit.slug || hit.project_id)) || "Content");
  tasks.push({
    id,
    title,
    action,
    kind: (context && context.kind) || "mod",
    state: "queued",
    detail: "",
  });
  renderDownloadMonitor();
  return id;
}

function downloadTaskUpdate(id, state, detail = "") {
  const task = downloadMonitor.tasks.find((item) => item.id === id);
  if (!task) return;
  task.state = state;
  if (detail) task.detail = detail;
  renderDownloadMonitor();
}

function downloadTaskFinish(id, result, detail = "") {
  const ok = !!(result && result.ok);
  const error = result && (result.error || result.message);
  downloadTaskUpdate(id, ok ? "done" : "failed",
    detail || (ok ? "" : String(error || "Failed")));
}

function downloadTaskMeta(task) {
  if (task.state === "queued") return "Queued";
  if (task.state === "active") {
    return task.action === "update" ? "Updating…" : "Downloading…";
  }
  if (task.state === "done") {
    return task.detail || (task.action === "update" ? "Updated" : "Installed");
  }
  return task.detail || "Failed";
}

function renderDownloadMonitor() {
  const modal = $("#download-modal");
  if (!modal) return;
  const tasks = downloadMonitor.tasks;
  if (!tasks.length) {
    downloadMonitor.visible = false;
    modal.classList.add("hidden");
    return;
  }
  // A lone download stays unobtrusive in the status bar; the window is only
  // for a real queue or several parallel downloads. Once shown, it stays up
  // until the whole queue settles.
  if (!downloadMonitor.visible) {
    const live = tasks.some((task) => !downloadTaskTerminal(task));
    if (tasks.length < 2 || !live) {
      modal.classList.add("hidden");
      if (!live) {
        tasks.length = 0;
        if (downloadMonitor.hideTimer) {
          window.clearTimeout(downloadMonitor.hideTimer);
          downloadMonitor.hideTimer = 0;
        }
      }
      return;
    }
    downloadMonitor.visible = true;
  }
  modal.classList.remove("hidden");
  const card = $("#download-card");
  const badge = $("#download-badge-icon");
  const title = $("#download-title");
  const text = $("#download-text");
  const caption = $("#download-progress-caption");
  const count = $("#download-progress-count");
  const track = $("#download-progress-track");
  const fill = $("#download-progress-fill");
  const list = $("#download-step-list");
  const total = tasks.length;
  const finished = tasks.filter(downloadTaskTerminal).length;
  const failed = tasks.filter((task) => task.state === "failed").length;
  const active = tasks.filter((task) => task.state === "active");
  const queued = tasks.filter((task) => task.state === "queued").length;
  const allDone = finished === total;
  const ok = allDone && failed === 0;
  const pct = allDone ? 100 : Math.max(8, Math.min(96,
    Math.round(((finished + active.length * 0.35) / total) * 100)));
  if (card) {
    card.classList.toggle("running", !allDone);
    card.classList.toggle("done", ok);
    card.classList.toggle("failed", allDone && !ok);
  }
  if (badge) {
    badge.setAttribute("href",
      allDone ? (ok ? "#i-check" : "#i-x") : "#i-archive");
  }
  if (title) {
    title.textContent = allDone
      ? (ok ? "Downloads complete" : "Downloads finished with issues")
      : "Downloading content";
  }
  if (text) {
    if (allDone) {
      text.textContent = ok
        ? `${total} ${total === 1 ? "item" : "items"} installed.`
        : `${finished - failed} installed, ${failed} failed.`;
    } else if (active.length) {
      text.textContent = active.length === 1
        ? "Downloading…"
        : `Downloading ${active.length} items`
          + (queued ? ` — ${queued} queued` : "") + "…";
    } else {
      text.textContent = queued
        ? `${queued} ${queued === 1 ? "item" : "items"} queued…`
        : "Preparing downloads…";
    }
  }
  if (caption) {
    caption.textContent = allDone
      ? (ok ? "Completed" : "Completed with issues") : "Downloading";
  }
  if (count) count.textContent = `${finished} / ${total}`;
  if (fill) fill.style.width = `${pct}%`;
  if (track) track.setAttribute("aria-valuenow", String(pct));
  // The window stays anonymous: only aggregate progress, never the mod list.
  if (list) {
    list.replaceChildren();
    list.classList.add("hidden");
  }
  if (allDone) {
    if (downloadMonitor.hideTimer) {
      window.clearTimeout(downloadMonitor.hideTimer);
      downloadMonitor.hideTimer = 0;
    }
    if (ok) {
      downloadMonitor.hideTimer = window.setTimeout(() => {
        downloadMonitor.hideTimer = 0;
        if (downloadMonitor.tasks.every(downloadTaskTerminal)) {
          downloadModalHide(true);
        }
      }, 1800);
    }
  }
}

function captureInstallContext() {
  const instance = S.instance;
  const instanceSlug = instance ? String(instance.slug || "") : "";
  return {
    kind: mods.kind,
    loader: mods.loader,
    game: mods.game,
    source: mods.source,
    instanceSlug,
    instanceKey: instanceKey(),
    browserKey: browserKey(),
    viewSeq: mods.viewSeq,
    operationKey: JSON.stringify([
      mods.kind, mods.source, instanceKey(), mods.loader, mods.game,
    ]),
  };
}

/* Installs are tracked per item, not per whole browser context, so a download
   of one mod never disables the Install button of another mod. */
function installItemKey(context, hit) {
  const id = hit && hit.project_id ? String(hit.project_id) : "";
  return `${context.operationKey}|${id}`;
}

function itemIsInstalling(context, hit) {
  return mods.installing.has(installItemKey(context, hit));
}

function contextIsInstalling(context) {
  const prefix = `${context.operationKey}|`;
  for (const key of mods.installing.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function setInstallBusy(context, busy, hit) {
  const key = installItemKey(context, hit);
  const count = mods.installing.get(key) || 0;
  if (busy) mods.installing.set(key, count + 1);
  else if (count <= 1) mods.installing.delete(key);
  else mods.installing.set(key, count - 1);
  syncMods();
}

function installContextIsCurrent(context) {
  return browserKey() === context.browserKey
    && instanceKey() === context.instanceKey
    && String(S.instance ? S.instance.slug || "" : "")
      === context.instanceSlug
    && mods.kind === context.kind && mods.source === context.source
    && mods.loader === context.loader && mods.game === context.game
    && mods.viewSeq === context.viewSeq;
}

function installContent(context, hit) {
  return call("content_install", context.kind, hit.project_id,
    context.loader, hit.slug || "", context.game,
    hit.source || context.source, context.instanceSlug,
    hit.title || "", hit.icon_url || "");
}

function browserEmptyText() {
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  if (mods.source === "curseforge" && !S.curseforge_key_set) {
    return "Paste a CurseForge project link or exact slug, or add an API "
      + "key in Settings → Network.";
  }
  const where = mods.kind === "modpack"
    ? " — it installs as a new profile" : " for this profile";
  return `Search ${browserSourceLabel()} to find ${meta.plural}${where}.`;
}

function syncKindUi() {
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  $("#mods-title").textContent = meta.title;
  if (mods.source === "curseforge") {
    $("#mods-query").placeholder =
      "Paste a CurseForge link, ID or exact slug";
  } else {
    $("#mods-query").placeholder = meta.placeholder;
  }
  $("#kind-seg").classList.toggle("hidden", screen === "modpacks");
  const modButton = $('#kind-seg button[data-kind="mod"]');
  if (modButton) {
    modButton.disabled = false;
    modButton.title = "";
  }
  syncLoaderFilter();
  $("#btn-open-mods-folder").classList.toggle("hidden",
    mods.kind === "modpack");
  $("#btn-open-folder-label").textContent = mods.kind === "resourcepack"
    ? "Open resource packs"
    : mods.kind === "shader" ? "Open shaders"
    : mods.kind === "datapack" ? "Open datapacks"
    : "Open mods folder";
  $("#btn-mod-install").textContent = meta.install;
  syncBatch();
}

function resetBrowser() {
  // The browser state is being replaced, so any search still in flight no
  // longer owns the busy flag — otherwise its stale response would leave
  // Search and Install disabled forever after a profile/tab switch.
  resetRowStatusState();
  mods.busy = false;
  mods.searchActive = false;
  mods.pendingSearch = null;
  mods.hits = [];
  mods.selected = -1;
  mods.installed = null;
  mods.searchedKey = "";
  mods.statusSeq += 1;
  mods.viewSeq = (mods.viewSeq || 0) + 1;
  mods.statusLoading = false;
  mods.checked.clear();
  mods.checkedHits.clear();
  mods.offset = 0;
  mods.total = 0;
  mods.loadingMore = false;
  mods.searchSeq += 1;
  $("#mods-query").value = "";
  renderHits();
  showModInfo(null);
  syncMods();
}

function saveBrowserState() {
  if (!mods.profile) return;
  browserStates.delete(mods.profile);
  browserStates.set(mods.profile, {
    kind: mods.kind,
    source: mods.source,
    loader: mods.loader,
    game: mods.game,
    query: $("#mods-query").value,
    hits: mods.hits,
    selected: mods.selected,
    installed: mods.installed,
    searchedKey: mods.searchedKey,
    checked: new Set(mods.checked),
    checkedHits: new Map(mods.checkedHits),
    offset: mods.offset,
    total: mods.total,
  });
  // Keep only the few most recently used profiles in memory.
  while (browserStates.size > 6) {
    const oldest = browserStates.keys().next().value;
    browserStates.delete(oldest);
  }
}

function restoreBrowserState(saved) {
  mods.kind = CONTENT_KINDS[saved.kind] ? saved.kind : "mod";
  mods.source = SOURCE_LABELS[saved.source] ? saved.source : mods.source;
  mods.loader = MOD_LOADERS.includes(saved.loader) ? saved.loader : "any";
  mods.game = saved.game || "";
  mods.hits = saved.hits || [];
  mods.selected = Number.isInteger(saved.selected) ? saved.selected : -1;
  mods.installed = saved.installed || null;
  mods.searchedKey = saved.searchedKey || "";
  mods.checked = saved.checked instanceof Set ? saved.checked : new Set();
  mods.checkedHits = saved.checkedHits instanceof Map
    ? saved.checkedHits : new Map();
  if (mods.kind === "modpack") {
    mods.checked.clear();
    mods.checkedHits.clear();
  }
  mods.offset = Number(saved.offset) || 0;
  mods.total = Number(saved.total) || mods.hits.length;
  mods.query = saved.query || "";
  $("#mods-query").value = saved.query || "";
  resetRowStatusState();
  renderHits();
  showModInfo(mods.hits[mods.selected] || null);
  if (mods.selected >= 0) refreshModStatus();
  else syncMods();
  refreshRowStatuses();
}

function initMods(forceKind) {
  if (forceKind && CONTENT_KINDS[forceKind] && mods.kind !== forceKind) {
    mods.kind = forceKind;
    mods.key = "";
  }
  const profile = instanceKey();
  if (mods.profile !== profile) {
    saveBrowserState();
    mods.profile = profile;
    if (profile) {
      const saved = browserStates.get(profile);
      if (saved && saved.kind === mods.kind && mods.kind !== "modpack") {
        restoreBrowserState(saved);
      } else if (mods.kind === "modpack") {
        // The Modpacks page is global, not tied to a profile, so it never
        // inherits a profile's version or loader.
        mods.loader = "any";
        mods.game = "";
        resetBrowser();
      } else {
        // A browser opened for a profile starts on that profile's version and
        // loader so the results are compatible; both stay user-editable.
        mods.loader = defaultModsLoader();
        mods.game = defaultModsGame();
        resetBrowser();
      }
    } else {
      // The Modpacks tab has no profile of its own, so it never keeps the
      // filters of the profile the user visited before it.
      mods.loader = "any";
      mods.game = "";
      resetBrowser();
    }
    mods.key = browserKey();
  } else if (mods.key !== browserKey()) {
    mods.key = browserKey();
    resetBrowser();
  }
  if (mods.kind === "mod" && !modsAllowed()) {
    mods.kind = "resourcepack";
    mods.key = "";
    resetBrowser();
    mods.key = browserKey();
  }
  ensureVersionOptions();
  fillModsVersionFilter();
  setSeg("#kind-seg", mods.kind);
  setSeg("#source-seg", mods.source);
  syncLoaderFilter();
  syncKindUi();
  updateScreenHeads();
  syncMods();
}

function setBrowserSource(source) {
  if (!SOURCE_LABELS[source] || mods.source === source) return;
  resetRowStatusState();
  mods.viewSeq += 1;
  mods.searchSeq += 1;
  mods.busy = false;
  mods.searchActive = false;
  mods.pendingSearch = null;
  mods.loadingMore = false;
  mods.source = source;
  mods.key = browserKey();
  mods.searchedKey = "";
  mods.hits = [];
  mods.selected = -1;
  mods.installed = null;
  mods.checked.clear();
  mods.checkedHits.clear();
  mods.offset = 0;
  mods.total = 0;
  mods.loadingMore = false;
  mods.statusLoading = false;
  mods.statusSeq += 1;
  mods.searchSeq += 1;
  setSeg("#source-seg", source);
  syncKindUi();
  updateScreenHeads();
  renderHits();
  showModInfo(null);
  syncMods();
  if (S.instance || mods.kind === "modpack") searchMods();
}

function defaultModsLoader() {
  return S.instance
    && ["fabric", "forge", "neoforge"].includes(S.instance.loader)
    ? S.instance.loader : "any";
}

function defaultModsGame() {
  return S.instance ? String(S.instance.base || "") : "";
}

/* The loader picker is a dropdown now. It is hidden for content kinds that
   do not depend on a mod loader, and its value always mirrors mods.loader. */
function syncLoaderFilter() {
  const select = $("#mods-loader");
  if (select && select.value !== mods.loader) select.value = mods.loader;
  const field = $("#mods-loader-field");
  if (field) {
    field.classList.toggle("hidden",
      !["mod", "modpack"].includes(mods.kind));
  }
}

function setBrowserLoader(loader) {
  if (!MOD_LOADERS.includes(loader) || mods.loader === loader) return;
  resetRowStatusState();
  mods.viewSeq += 1;
  mods.searchSeq += 1;
  mods.busy = false;
  mods.searchActive = false;
  mods.pendingSearch = null;
  mods.loadingMore = false;
  mods.loader = loader;
  syncLoaderFilter();
  updateScreenHeads();
  mods.searchedKey = "";
  searchMods();
}

function fillModsVersionFilter() {
  const select = $("#mods-version");
  if (!select) return;
  const installed = versions.installed || new Set();
  // Modpacks search globally, so their picker lists releases only; the
  // profile mods browser also keeps installed non-releases selectable.
  const rows = (versions.all || []).filter(
    (entry) => mods.kind === "modpack"
      ? entry.type === "release"
      : entry.type === "release" || installed.has(entry.id));
  // Keep the current pick (for example a snapshot profile) selectable even if
  // the Mojang list has not loaded yet or does not list it as a release.
  if (mods.game && !rows.some((entry) => entry.id === mods.game)) {
    rows.unshift({ id: mods.game, type: "installed" });
  }
  const signature = `${rows.length}|${rows[0] ? rows[0].id : ""}`;
  if (select.dataset.signature !== signature) {
    select.dataset.signature = signature;
    select.replaceChildren();
    const any = elem("option", "", "Any version");
    any.value = "";
    select.appendChild(any);
    for (const entry of rows) {
      const option = elem("option", "", entry.id);
      option.value = entry.id;
      select.appendChild(option);
    }
  }
  select.value = mods.game;
}

function setBrowserKind(kind) {
  if (!CONTENT_KINDS[kind] || mods.kind === kind) return;
  mods.viewSeq += 1;
  mods.searchSeq += 1;
  mods.busy = false;
  mods.searchActive = false;
  mods.pendingSearch = null;
  mods.loadingMore = false;
  if (kind === "mod" && !modsAllowed()) {
    setStatus("This profile is vanilla — install Fabric, Forge or NeoForge "
      + "to use mods.", true);
    return;
  }
  mods.kind = kind;
  mods.key = "";
  resetBrowser();
  setSeg("#kind-seg", kind);
  syncKindUi();
  updateScreenHeads();
  syncMods();
  const meta = CONTENT_KINDS[kind];
  if (!S.instance && kind !== "modpack") {
    setStatus(`Select a profile to browse ${meta.plural}.`);
    setScreen("profiles");
    return;
  }
  searchMods();
}

function openBrowser(kind) {
  if (kind === "modpack") {
    setScreen("modpacks");
    return;
  }
  if (CONTENT_KINDS[kind]) {
    // Browse mods / resource packs / shaders in the profile pane always opens
    // on that profile's version and loader so the results are compatible with
    // it. A remembered browser state must not override that choice.
    if (mods.profile !== instanceKey()) {
      saveBrowserState();
      mods.profile = instanceKey();
    }
    browserStates.delete(instanceKey());
    mods.kind = kind;
    mods.key = "";
    mods.loader = defaultModsLoader();
    mods.game = defaultModsGame();
    resetBrowser();
    setSeg("#kind-seg", kind);
    syncKindUi();
  }
  setScreen("mods");
}

function runPendingSearch() {
  const pending = mods.pendingSearch;
  mods.pendingSearch = null;
  if (pending) searchMods(false, pending.keepChecked);
}

async function searchMods(more = false, keepChecked = false) {
  if (!S.instance && mods.kind !== "modpack") return;
  if (more) {
    if (mods.busy || mods.loadingMore || !mods.hits.length
        || mods.hits.length >= mods.total) {
      return;
    }
  } else {
    if (mods.busy) {
      // A search is already running; remember the newest query so text typed
      // during the request is not lost when its response arrives.
      if (mods.searchActive || mods.loadingMore) {
        mods.pendingSearch = { keepChecked };
      }
      return;
    }
    mods.offset = 0;
    mods.total = 0;
    mods.selected = -1;
    if (!keepChecked) {
      mods.checked.clear();
      mods.checkedHits.clear();
    }
    mods.loadingMore = false;
    mods.query = $("#mods-query").value.trim();
    mods.searchedKey = browserKey();
  }
  const request = more ? mods.searchSeq : ++mods.searchSeq;
  if (more) {
    mods.loadingMore = true;
  } else {
    mods.busy = true;
    mods.searchActive = true;
  }
  screenStatus("mods", more
    ? "Loading more…" : `Searching ${browserSourceLabel()}…`);
  renderHits();
  syncMods();
  const result = await call("content_search", mods.kind, mods.query || "",
                            mods.loader, mods.offset, mods.game,
                            mods.source);
  if (request !== mods.searchSeq) return;
  if (more) {
    mods.loadingMore = false;
  } else {
    mods.busy = false;
    mods.searchActive = false;
  }
  syncMods();
  if (result.error) {
    mods.searchedKey = "";
    screenStatus("mods", result.error, true);
    renderHits();
    runPendingSearch();
    return;
  }
  const hits = result.hits || [];
  mods.total = Number(result.total) || (mods.offset + hits.length);
  mods.offset += hits.length;
  if (!more) {
    resetRowStatusState();
    mods.hits = hits;
    if (mods.hits.length) {
      mods.selected = 0;
    } else {
      mods.selected = -1;
      showModInfo(null);
    }
  } else {
    mods.hits = mods.hits.concat(hits);
  }
  renderHits();
  applyHitSelection();
  refreshRowStatuses();
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  if (!mods.hits.length) {
    screenStatus("mods", "Nothing found — try another name"
      + (mods.kind === "mod" ? " or loader" : ""));
  } else {
    screenStatus("mods",
      `${mods.hits.length} of ${mods.total} ${meta.plural}`
      + (mods.hits.length < mods.total ? " — scroll for more" : "")
      + (mods.kind === "modpack" ? "" : " · double-click to pick several"));
  }
  runPendingSearch();
}

function maybeLoadMore() {
  const list = $("#mod-list");
  if (!list) return;
  if (mods.busy || mods.loadingMore) return;
  if (!mods.hits.length || mods.hits.length >= mods.total) return;
  if (!mods.searchedKey) return;
  // Start the next page well before the very bottom (about one and a half
  // screens with a 700 px floor) so scrolling never waits on the network.
  const margin = Math.max(700, Math.round(list.clientHeight * 1.6));
  const remaining = list.scrollHeight - list.clientHeight - list.scrollTop;
  if (remaining <= margin || list.scrollHeight <= list.clientHeight + 4) {
    searchMods(true);
  }
}

function syncBatch() {
  const button = $("#btn-mod-install");
  if (!button) return;
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  // Modpacks install as separate profiles, so they are never batched.
  const count = mods.kind === "modpack" ? 0 : mods.checked.size;
  const context = captureInstallContext();
  // One primary action: with boxes ticked it installs the batch, otherwise it
  // installs the item whose details are open.
  button.textContent = count > 0
    ? `Install selected (${count})` : meta.install;
  const hit = mods.hits[mods.selected];
  const busy = count > 0
    ? contextIsInstalling(context)
    : (mods.kind === "modpack"
      ? contextIsInstalling(context)
      : Boolean(hit && itemIsInstalling(context, hit)));
  button.disabled = !!mods.busy || busy;
}

/* ------------------------------------------------ actions on content cards */

let rowStatusToken = 0;

function resetRowStatusState() {
  rowStatusToken += 1;
  mods.rowStatus = new Map();
  mods.rowUpdates = null;
  mods.rowUpdatesKey = "";
}

function rowUpdatesKey(context) {
  const loader = S.instance ? S.instance.loader || "any" : "any";
  return `${context.instanceSlug}|${loader}`;
}

function rowStatusFor(hit) {
  return mods.rowStatus.get(String(hit.project_id || "")) || null;
}

async function fetchContentStatus(context, hit) {
  const result = await call("content_status", context.kind, hit.project_id,
    context.loader, hit.slug || "", context.instanceSlug);
  return {
    installed: !!(result && result.installed),
    filename: (result && result.filename) || "",
    versionId: (result && result.version_id) || "",
    versionNumber: (result && result.version_number) || "",
  };
}

async function fetchModUpdates(context) {
  if (context.kind !== "mod" || !context.instanceSlug) return new Map();
  try {
    const loader = S.instance ? S.instance.loader || "any" : "any";
    const result = await call("mods_check_updates", loader,
      context.instanceSlug);
    if (!result || !result.ok) return new Map();
    const map = new Map();
    for (const row of result.mods || []) {
      if (row && row.project_id) map.set(String(row.project_id), row);
    }
    return map;
  } catch (error) {
    return new Map();
  }
}

/* Ask the backend which visible cards are already installed (and, for mods,
   whether a newer compatible version exists) so each card can show its own
   Install / Uninstall / Update action. */
async function refreshRowStatuses(force = false) {
  if (mods.kind === "modpack" || !S.instance) {
    updateRowActions();
    return;
  }
  const context = captureInstallContext();
  const token = ++rowStatusToken;
  if (force) {
    mods.rowUpdates = null;
    mods.rowUpdatesKey = "";
  }
  const missing = mods.hits.filter((hit) =>
    hit.project_id && !mods.rowStatus.has(String(hit.project_id)));
  const updatesKey = rowUpdatesKey(context);
  const wantUpdates = context.kind === "mod"
    && mods.rowUpdatesKey !== updatesKey;
  // Update checks hit the catalogue and can take seconds on a cold cache.
  // They must never hold back the local Install / Uninstall state: paint the
  // cards as soon as the fast status calls return and add Update when ready.
  if (wantUpdates) {
    mods.rowUpdatesKey = updatesKey;
    mods.rowUpdates = null;
    fetchRowUpdates(context, token, updatesKey);
  }
  if (!missing.length) {
    updateRowActions();
    return;
  }
  const statuses = await Promise.all(missing.map(async (hit) => {
    try {
      return await fetchContentStatus(context, hit);
    } catch (error) {
      return null;
    }
  }));
  if (token !== rowStatusToken || !installContextIsCurrent(context)) return;
  missing.forEach((hit, index) => {
    if (statuses[index]) {
      mods.rowStatus.set(String(hit.project_id), statuses[index]);
    }
  });
  updateRowActions();
}

async function fetchRowUpdates(context, token, key) {
  const updates = await fetchModUpdates(context);
  if (token !== rowStatusToken || !installContextIsCurrent(context)) return;
  if (mods.rowUpdatesKey !== key) return;
  mods.rowUpdates = updates || new Map();
  updateRowActions();
}

function updateRowActions() {
  const rows = $$("#mod-list .mod-row");
  rows.forEach((row, index) => {
    const hit = mods.hits[index];
    if (hit) paintRowActions(row, hit);
  });
  syncFullPageActions();
}

function rowActionButton(label, cls, iconId, onClick) {
  const button = elem("button", `btn sm mod-card-btn ${cls}`);
  button.type = "button";
  if (iconId) button.appendChild(iconNode(iconId));
  button.appendChild(elem("span", "", label));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (button.disabled) return;
    onClick();
  });
  button.addEventListener("dblclick", (event) => event.stopPropagation());
  return button;
}

function paintRowActions(row, hit) {
  const holder = row.querySelector(".mod-row-actions");
  if (!holder) return;
  const context = captureInstallContext();
  const busy = mods.busy || (mods.kind === "modpack"
    ? contextIsInstalling(context)
    : itemIsInstalling(context, hit));
  const status = rowStatusFor(hit);
  const update = mods.rowUpdates
    ? mods.rowUpdates.get(String(hit.project_id)) : null;
  const canUpdate = Boolean(update && update.update_available);
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  let mode = "";
  if (mods.kind === "modpack") {
    mode = "install";
  } else if (status) {
    mode = status.installed
      ? (canUpdate ? "update-uninstall" : "uninstall") : "install";
  }
  const signature = `${mode}|${busy ? 1 : 0}|${mods.kind}`;
  if (holder.dataset.signature === signature) return;
  holder.dataset.signature = signature;
  holder.replaceChildren();
  if (!mode) return;
  if (mode === "install") {
    const button = rowActionButton(meta.install || "Install", "primary",
      "i-plus", () => installRowHit(hit));
    button.disabled = busy;
    const reason = mods.kind !== "modpack" && !S.instance
      ? "Select a profile before installing."
      : (mods.kind === "mod" && !modsAllowed()
        ? "This profile is vanilla — install Fabric, Forge or NeoForge to use mods."
        : "");
    gateControl(button, reason);
    holder.appendChild(button);
    return;
  }
  if (canUpdate) {
    const button = rowActionButton("Update", "primary", "i-refresh",
      () => updateRowHit(hit, status));
    button.disabled = busy;
    button.title = update && update.latest_version
      ? `Update to ${update.latest_version}` : "Update this item";
    holder.appendChild(button);
  }
  const remove = rowActionButton("Uninstall", "ghost", "i-trash",
    () => uninstallRowHit(hit, status));
  remove.disabled = busy;
  holder.appendChild(remove);
}

/* After a card action: refresh that card's state and the update badges. */
async function afterRowAction(hit, context) {
  mods.rowStatus.delete(String(hit.project_id));
  if (mods.selected >= 0 && mods.hits[mods.selected] === hit) {
    await refreshModStatus();
  }
  if (!installContextIsCurrent(context)) return;
  await refreshRowStatuses(true);
}

async function installRowHit(hit) {
  const context = captureInstallContext();
  if (mods.busy) return;
  if (context.kind === "modpack") {
    if (contextIsInstalling(context)) return;
  } else if (itemIsInstalling(context, hit)) {
    return;
  }
  if (context.kind === "modpack") {
    const index = mods.hits.indexOf(hit);
    if (index >= 0) {
      mods.selected = index;
      applyHitSelection();
    }
    await installMod();
    return;
  }
  if (!context.instanceSlug) {
    setStatus("Select a profile before installing.", true);
    return;
  }
  if (context.kind === "mod" && !modsAllowed()) {
    setStatus("This profile is vanilla — install Fabric, Forge or NeoForge "
      + "to use mods.", true);
    return;
  }
  setInstallBusy(context, true, hit);
  const taskId = downloadTaskAdd(context, hit, "install");
  downloadTaskUpdate(taskId, "active");
  if (installContextIsCurrent(context)) {
    screenStatus("mods", `Preparing ${hit.title}…`);
    updateRowActions();
  }
  let result;
  try {
    result = await installContent(context, hit);
  } catch (error) {
    result = { ok: false, error: error && error.message
      ? error.message : String(error) };
  } finally {
    setInstallBusy(context, false, hit);
    if (installContextIsCurrent(context)) updateRowActions();
  }
  downloadTaskFinish(taskId, result);
  if (result.ok) {
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", result.message || "Done.");
    await afterRowAction(hit, context);
    if (installContextIsCurrent(context)) await loadProfileContents(true, true);
    return;
  }
  if (installContextIsCurrent(context)) {
    screenStatus("mods", result.message || result.error || "Done.", true);
  }
}

async function updateRowHit(hit, status) {
  const context = captureInstallContext();
  if (!context.instanceSlug || mods.busy
      || itemIsInstalling(context, hit)) return;
  setInstallBusy(context, true, hit);
  const taskId = downloadTaskAdd(context, hit, "update");
  downloadTaskUpdate(taskId, "active");
  if (installContextIsCurrent(context)) {
    screenStatus("mods", `Updating ${hit.title}…`);
    updateRowActions();
  }
  let result;
  try {
    result = await call("content_update", context.kind, hit.project_id,
      context.loader, hit.slug || "", context.game,
      hit.source || context.source, context.instanceSlug);
  } catch (error) {
    result = { ok: false, error: error && error.message
      ? error.message : String(error) };
  } finally {
    setInstallBusy(context, false, hit);
    if (installContextIsCurrent(context)) updateRowActions();
  }
  downloadTaskFinish(taskId, result,
    result && result.ok && result.unchanged ? "Up to date" : "");
  if (result.ok) {
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", result.message || "Done.");
    await afterRowAction(hit, context);
    if (installContextIsCurrent(context)) await loadProfileContents(true, true);
    return;
  }
  if (installContextIsCurrent(context)) {
    screenStatus("mods", result.message || result.error || "Done.", true);
  }
}

async function uninstallRowHit(hit, status) {
  const context = captureInstallContext();
  if (!context.instanceSlug || mods.busy
      || itemIsInstalling(context, hit)) return;
  const filename = status ? status.filename : "";
  setInstallBusy(context, true, hit);
  if (installContextIsCurrent(context)) {
    screenStatus("mods", `Removing ${hit.title}…`);
    updateRowActions();
  }
  let result;
  try {
    result = await call("content_uninstall", context.kind, hit.project_id,
      filename, context.instanceSlug);
  } finally {
    setInstallBusy(context, false, hit);
    if (installContextIsCurrent(context)) updateRowActions();
  }
  if (result.ok) {
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", result.message || "Done.");
    await afterRowAction(hit, context);
    if (detail.slug !== context.instanceSlug
        || !dropProfileContent(context.kind, filename)) {
      if (installContextIsCurrent(context)) await loadProfileContents(true, true);
    }
    return;
  }
  if (installContextIsCurrent(context)) {
    screenStatus("mods", result.message || result.error || "Done.", true);
  }
}

function renderHits() {
  const list = $("#mod-list");
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  list.replaceChildren();
  if (!mods.hits.length) {
    list.appendChild(elem("div", "empty-row", mods.busy
      ? "Searching…" : browserEmptyText()));
    syncBatch();
    return;
  }
  mods.hits.forEach((hit, index) => {
    const row = elem("div", "row mod-row has-icon");
    row.tabIndex = 0;
    const batchable = mods.kind !== "modpack";
    if (index === mods.selected) row.classList.add("selected");
    // The batch checkbox floats over the project icon and only shows up when
    // the icon is hovered (or the item is already ticked), so the card keeps
    // Modrinth's clean shape.
    const iconWrap = elem("div", "mod-row-icon");
    if (batchable) {
      const box = elem("input", "mod-check");
      box.type = "checkbox";
      box.checked = mods.checked.has(hit.project_id);
      box.title = "Add to the batch (or double-click the row)";
      box.setAttribute("aria-label", `Select ${hit.title} for the batch`);
      if (box.checked) row.classList.add("checked");
      box.addEventListener("click", (event) => event.stopPropagation());
      box.addEventListener("dblclick", (event) => event.stopPropagation());
      box.addEventListener("change", () => {
        if (box.checked) {
          mods.checked.add(hit.project_id);
          mods.checkedHits.set(hit.project_id, hit);
        } else {
          mods.checked.delete(hit.project_id);
          mods.checkedHits.delete(hit.project_id);
        }
        row.classList.toggle("checked", box.checked);
        syncMods();
      });
      iconWrap.appendChild(box);
    }
    iconWrap.appendChild(avatarNode(hit.icon_url || "", hit.title));
    row.appendChild(iconWrap);
    const info = elem("div", "mod-row-info");
    const head = elem("div", "mod-row-head");
    head.appendChild(elem("span", "mod-row-title", hit.title));
    if (hit.author) {
      head.appendChild(elem("span", "mod-row-author", `by ${hit.author}`));
    }
    info.appendChild(head);
    if (hit.description) {
      info.appendChild(elem("span", "mod-row-desc", hit.description));
    }
    const chips = elem("div", "mod-row-chips");
    const sourceChip = elem("span", `mod-chip mod-chip-source mod-chip-${mods.source}`);
    sourceChip.appendChild(iconNode(SOURCE_ICONS[mods.source] || "i-world"));
    sourceChip.appendChild(elem("span", "", browserSourceLabel()));
    chips.appendChild(sourceChip);
    const kindChip = elem("span", "mod-chip");
    kindChip.appendChild(iconNode(KIND_ICONS[mods.kind] || "i-mods"));
    kindChip.appendChild(elem("span", "", meta.unit));
    chips.appendChild(kindChip);
    if (mods.kind === "mod" && mods.loader !== "any"
        && LOADER_LOGOS[mods.loader]) {
      const chip = elem("span", "mod-chip");
      const logo = document.createElement("img");
      logo.src = LOADER_LOGOS[mods.loader];
      logo.alt = "";
      chip.appendChild(logo);
      chip.appendChild(elem("span", "",
        LOADER_LABELS[mods.loader] || mods.loader));
      chips.appendChild(chip);
    }
    info.appendChild(chips);
    row.appendChild(info);
    const side = elem("div", "mod-row-side");
    side.appendChild(elem("div", "mod-row-actions"));
    const stats = elem("div", "mod-row-stats");
    stats.appendChild(iconNode("i-import"));
    stats.appendChild(elem("span", "",
      `${fmtCount(hit.downloads)} downloads`));
    side.appendChild(stats);
    row.appendChild(side);
    paintRowActions(row, hit);
    // One click only picks the item for the details pane; batching several
    // items is deliberate, so it takes a double click (modpacks never batch).
    row.addEventListener("click", () => {
      mods.selected = index;
      applyHitSelection();
    });
    if (batchable) {
      row.addEventListener("dblclick", () => {
        mods.selected = index;
        if (mods.checked.has(hit.project_id)) {
          mods.checked.delete(hit.project_id);
          mods.checkedHits.delete(hit.project_id);
        } else {
          mods.checked.add(hit.project_id);
          mods.checkedHits.set(hit.project_id, hit);
        }
        applyHitSelection();
      });
    }
    list.appendChild(row);
  });
  if (mods.loadingMore) {
    list.appendChild(elem("div", "empty-row", "Loading more…"));
  } else if (mods.hits.length < mods.total) {
    list.appendChild(elem("div", "empty-row", "Scroll for more"));
  }
  syncBatch();
  maybeLoadMore();
}

function updateHitRows() {
  const rows = $("#mod-list").querySelectorAll(".mod-row");
  rows.forEach((row, index) => {
    row.classList.toggle("selected", index === mods.selected);
    const box = row.querySelector(".mod-check");
    const hit = mods.hits[index];
    if (box && hit) box.checked = mods.checked.has(hit.project_id);
    row.classList.toggle("checked",
      !!hit && mods.checked.has(hit.project_id));
  });
  syncBatch();
}

function applyHitSelection() {
  updateHitRows();
  showModInfo(mods.hits[mods.selected] || null);
  refreshModStatus();
  syncMods();
}

function showModInfo(hit) {
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  const holder = $("#mod-avatar");
  mods.detailsSeq += 1;
  mods.details = null;
  if (hit) {
    $("#mod-name").textContent = hit.title;
    $("#mod-author").textContent = hit.author ? `by ${hit.author}` : "";
    $("#mod-desc").textContent = hit.description || "";
    fillAvatar(holder, hit.icon_url || "", hit.title);
    renderModDetails(hit, null);
    loadModDetails(hit);
  } else {
    $("#mod-name").textContent = meta.select;
    $("#mod-author").textContent = "";
    $("#mod-desc").textContent = "";
    holder.replaceChildren();
    renderModDetails(null, null);
    closeModPage(true);
    // Drop the previous item's installed state and ignore any status call
    // that is still in flight, so Uninstall/Update cannot reappear while
    // nothing is selected.
    mods.installed = null;
    mods.statusSeq += 1;
    mods.statusLoading = false;
  }
}

/* -------------------------------------------------- project page details */

const MOD_LINK_LABELS = [
  ["site", "Page"], ["source", "Source"], ["issues", "Issues"],
  ["wiki", "Wiki"], ["discord", "Discord"],
];

function formatModDate(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text.slice(0, 10);
  try {
    return date.toLocaleDateString(S.language === "ru" ? "ru-RU" : "en-US", {
      year: "numeric", month: "short", day: "numeric",
    });
  } catch (error) {
    return date.toISOString().slice(0, 10);
  }
}

function sortedModVersions(list) {
  const items = Array.from(new Set(
    (Array.isArray(list) ? list : [])
      .map((value) => String(value || "").trim())
      .filter(Boolean)));
  return items.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

function modDetailsMerged(hit, details) {
  const d = details && typeof details === "object" ? details : {};
  const h = hit || {};
  return {
    title: d.title || h.title || "",
    author: d.author || h.author || "",
    description: d.description || h.description || "",
    icon_url: d.icon_url || h.icon_url || "",
    categories: Array.isArray(d.categories) ? d.categories : [],
    loaders: Array.isArray(d.loaders) ? d.loaders : [],
    game_versions: Array.isArray(d.game_versions) && d.game_versions.length
      ? d.game_versions : (Array.isArray(h.versions) ? h.versions : []),
    downloads: d.downloads != null ? d.downloads : h.downloads,
    followers: d.followers != null ? d.followers : (h.followers || 0),
    license: d.license || h.license || "",
    updated: d.updated || h.updated || "",
    published: d.published || h.published || "",
    version: d.version || "",
    links: d.links && typeof d.links === "object" ? d.links : {},
    gallery: Array.isArray(d.gallery) ? d.gallery : [],
    body: d.body || "",
  };
}

function modTagChips(hit, details) {
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  const chips = [];
  const sourceChip = elem("span",
    `mod-tag mod-tag-source mod-tag-${mods.source}`);
  sourceChip.appendChild(iconNode(SOURCE_ICONS[mods.source] || "i-world"));
  sourceChip.appendChild(elem("span", "", browserSourceLabel()));
  chips.push(sourceChip);
  chips.push(elem("span", "mod-tag", meta.unit));
  const data = modDetailsMerged(hit, details);
  let loaders = data.loaders;
  if (!loaders.length && mods.kind === "mod" && mods.loader !== "any") {
    loaders = [mods.loader];
  }
  loaders.forEach((raw) => {
    const key = String(raw || "").toLowerCase();
    const chip = elem("span", "mod-tag mod-tag-loader");
    if (LOADER_LOGOS[key]) {
      const logo = document.createElement("img");
      logo.src = LOADER_LOGOS[key];
      logo.alt = "";
      chip.appendChild(logo);
    }
    chip.appendChild(elem("span", "", LOADER_LABELS[key] || String(raw)));
    chips.push(chip);
  });
  return chips;
}

function syncModTags(hit, details) {
  const tags = $("#mod-tags");
  if (!tags) return;
  if (!hit) {
    tags.replaceChildren();
    return;
  }
  tags.replaceChildren(...modTagChips(hit, details));
}

function appendVersionChips(holder, versions, limit = 8) {
  const sorted = sortedModVersions(versions);
  sorted.slice(0, limit).forEach((version) => {
    holder.appendChild(elem("span", "mod-tag", version));
  });
  if (sorted.length > limit) {
    const more = elem("span", "mod-tag mod-tag-more",
      `+${sorted.length - limit}`);
    more.title = sorted.slice(limit).join(", ");
    holder.appendChild(more);
  }
}

function modStatTiles(data) {
  const tiles = [];
  const add = (icon, label, value) => {
    if (value === undefined || value === null || value === "") return;
    tiles.push({ icon, label, value: String(value) });
  };
  add("i-import", "Downloads", fmtCount(data.downloads));
  if (Number(data.followers) > 0) {
    add("i-users", "Followers", fmtCount(data.followers));
  }
  if (data.version) add("i-check", "Latest", data.version);
  const updated = formatModDate(data.updated);
  if (updated) add("i-clock", "Updated", updated);
  if (data.license) add("i-file", "License", data.license);
  const published = formatModDate(data.published);
  if (published) add("i-clock", "Published", published);
  return tiles;
}

function modLinkList(links) {
  const out = [];
  MOD_LINK_LABELS.forEach(([key, label]) => {
    const url = links && typeof links[key] === "string"
      ? links[key].trim() : "";
    if (!/^https?:\/\//i.test(url)) return;
    if (out.some((item) => item.url === url)) return;
    out.push({ key, label, url });
  });
  return out;
}

function modDetailsKey(hit, context) {
  return [
    context.kind, context.source, context.loader, context.game,
    context.instanceSlug, hit.project_id || hit.slug || hit.title || "",
  ].join("|");
}

async function loadModDetails(hit) {
  if (!hit) return;
  const seq = mods.detailsSeq;
  const context = captureInstallContext();
  const key = modDetailsKey(hit, context);
  if (mods.detailsCache.has(key)) {
    if (seq !== mods.detailsSeq) return;
    mods.details = mods.detailsCache.get(key);
    renderModDetails(hit, mods.details);
    return;
  }
  let result = null;
  try {
    result = await call("content_details", context.kind, hit.project_id,
      context.loader, hit.slug || "", context.game,
      hit.source || context.source, context.instanceSlug);
  } catch (error) {
    result = { ok: false, error: String(error && error.message || error) };
  }
  if (seq !== mods.detailsSeq) return;
  if (!result || result.ok === false || result.error) {
    renderModDetails(hit, {
      ok: false,
      error: (result && result.error) || "Could not load details.",
    });
    return;
  }
  mods.detailsCache.set(key, result);
  mods.details = result;
  renderModDetails(hit, result);
}

function renderModMeta(holder, hit, details) {
  if (!holder) return;
  holder.replaceChildren();
  if (!hit || !details) return;
  modStatTiles(modDetailsMerged(hit, details)).forEach((tile) => {
    const item = elem("div", "mod-meta-item");
    const label = elem("span", "mod-meta-label");
    label.appendChild(iconNode(tile.icon));
    label.appendChild(elem("span", "", tile.label));
    item.appendChild(label);
    item.appendChild(elem("span", "mod-meta-value", tile.value));
    item.title = `${tile.label}: ${tile.value}`;
    holder.appendChild(item);
  });
}

function renderModDetails(hit, details) {
  const metaHolder = $("#mod-meta");
  const catSection = $("#mod-categories-section");
  const catHolder = $("#mod-categories");
  const verSection = $("#mod-versions-section");
  const verHolder = $("#mod-versions");
  const linksSection = $("#mod-links-section");
  const linksHolder = $("#mod-links");
  const status = $("#mod-details-status");
  if (!hit) {
    if (metaHolder) metaHolder.replaceChildren();
    if (catHolder) catHolder.replaceChildren();
    if (verHolder) verHolder.replaceChildren();
    if (linksHolder) linksHolder.replaceChildren();
    [catSection, verSection, linksSection].forEach((node) => {
      if (node) node.classList.add("hidden");
    });
    if (status) {
      status.textContent = "";
      status.classList.remove("has-error");
    }
    syncModTags(null, null);
    renderFullModPage(null, null);
    return;
  }
  const data = modDetailsMerged(hit, details);
  syncModTags(hit, details);
  if (metaHolder) {
    if (!details) {
      metaHolder.replaceChildren();
      for (let i = 0; i < 4; i += 1) {
        const skeleton = elem("div", "mod-meta-item mod-skeleton");
        skeleton.appendChild(elem("span", "mod-skeleton-line"));
        skeleton.appendChild(elem("span", "mod-skeleton-line short"));
        metaHolder.appendChild(skeleton);
      }
    } else {
      renderModMeta(metaHolder, hit, details);
      if (!metaHolder.children.length) {
        metaHolder.appendChild(elem("span", "mod-details-empty",
          "No extra details."));
      }
    }
  }
  if (catSection && catHolder) {
    catHolder.replaceChildren();
    const cats = (details ? data.categories : []).slice(0, 12);
    if (cats.length) {
      cats.forEach((cat) => catHolder.appendChild(
        elem("span", "mod-tag", String(cat))));
      catSection.classList.remove("hidden");
    } else {
      catSection.classList.add("hidden");
    }
  }
  if (verSection && verHolder) {
    verHolder.replaceChildren();
    const versions = details
      ? sortedModVersions(data.game_versions)
      : sortedModVersions(hit.versions);
    if (versions.length) {
      appendVersionChips(verHolder, versions, 6);
      verSection.classList.remove("hidden");
    } else {
      verSection.classList.add("hidden");
    }
  }
  if (linksSection && linksHolder) {
    linksHolder.replaceChildren();
    const links = modLinkList(data.links);
    if (links.length) {
      links.forEach((link) => {
        const button = elem("button", "btn ghost sm mod-link-btn");
        button.type = "button";
        button.title = link.url;
        button.appendChild(iconNode("i-external"));
        button.appendChild(elem("span", "", link.label));
        button.addEventListener("click",
          () => call("content_open_url", link.url));
        linksHolder.appendChild(button);
      });
      linksSection.classList.remove("hidden");
    } else {
      linksSection.classList.add("hidden");
    }
  }
  if (status) {
    if (details && (details.ok === false || details.error)) {
      status.textContent = "Could not load details.";
      status.title = details.error ? String(details.error) : "";
      status.classList.add("has-error");
    } else {
      status.textContent = "";
      status.title = "";
      status.classList.remove("has-error");
    }
  }
  renderFullModPage(hit, details);
}

/* --------------------------------------------------- full project page */

function appendMarkdownInline(container, text) {
  const value = String(text || "");
  const pattern = /(!\[[^\]]*\]\([^)\s]+\)|`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(value))) {
    if (match.index > last) {
      container.appendChild(document.createTextNode(value.slice(last, match.index)));
    }
    const token = match[0];
    if (token.startsWith("![")) {
      const split = token.lastIndexOf("](");
      const alt = token.slice(2, split);
      const url = token.slice(split + 2, -1).trim();
      if (/^https?:\/\//i.test(url)) {
        const img = document.createElement("img");
        img.src = url;
        img.alt = alt;
        img.loading = "lazy";
        img.addEventListener("error", () => img.remove());
        container.appendChild(img);
      }
    } else if (token.startsWith("`")) {
      container.appendChild(elem("code", "mod-page-code", token.slice(1, -1)));
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const strong = elem("strong");
      appendMarkdownInline(strong, token.slice(2, -2));
      container.appendChild(strong);
    } else if (token.startsWith("[")) {
      const split = token.lastIndexOf("](");
      const label = token.slice(1, split);
      const url = token.slice(split + 2, -1).trim();
      if (/^https?:\/\//i.test(url)) {
        const link = elem("a", "mod-page-link", label);
        link.href = "#";
        link.title = url;
        link.addEventListener("click", (event) => {
          event.preventDefault();
          call("content_open_url", url);
        });
        container.appendChild(link);
      } else {
        container.appendChild(document.createTextNode(label));
      }
    } else {
      const em = elem("em");
      appendMarkdownInline(em, token.slice(1, -1));
      container.appendChild(em);
    }
    last = pattern.lastIndex;
  }
  if (last < value.length) {
    container.appendChild(document.createTextNode(value.slice(last)));
  }
}

/* A small, safe Markdown renderer for Modrinth project bodies. It only
   creates known elements and plain text nodes (never innerHTML), so remote
   project text cannot inject markup or script into the launcher. */
function renderMarkdownLite(source) {
  const fragment = document.createDocumentFragment();
  const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  let paragraph = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = elem("p", "mod-page-p");
    appendMarkdownInline(p, paragraph.join(" "));
    fragment.appendChild(p);
    paragraph = [];
  };
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      index += 1;
      continue;
    }
    if (/^```/.test(trimmed)) {
      flushParagraph();
      const codeLines = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index].trim())) {
        codeLines.push(lines[index]);
        index += 1;
      }
      index += 1;
      const pre = elem("pre", "mod-page-pre");
      pre.appendChild(elem("code", "", codeLines.join("\n")));
      fragment.appendChild(pre);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      const level = Math.max(2, Math.min(4, heading[1].length));
      const node = elem(`h${level}`, "mod-page-h");
      appendMarkdownInline(node, heading[2].replace(/\s+#+$/, ""));
      fragment.appendChild(node);
      index += 1;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      fragment.appendChild(elem("hr", "mod-page-hr"));
      index += 1;
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      flushParagraph();
      const quote = elem("blockquote", "mod-page-quote");
      const quoteLines = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
        quoteLines.push(lines[index].trim().replace(/^>\s?/, ""));
        index += 1;
      }
      const p = elem("p", "mod-page-p");
      appendMarkdownInline(p, quoteLines.join(" "));
      quote.appendChild(p);
      fragment.appendChild(quote);
      continue;
    }
    const listMatch = /^([-*+]|\d+[.)])\s+(.*)$/.exec(trimmed);
    if (listMatch) {
      flushParagraph();
      const ordered = /\d/.test(listMatch[1]);
      const list = elem(ordered ? "ol" : "ul", "mod-page-list");
      while (index < lines.length) {
        const itemMatch = /^([-*+]|\d+[.)])\s+(.*)$/.exec(lines[index].trim());
        if (!itemMatch || /\d/.test(itemMatch[1]) !== ordered) break;
        const item = elem("li");
        appendMarkdownInline(item, itemMatch[2]);
        list.appendChild(item);
        index += 1;
      }
      fragment.appendChild(list);
      continue;
    }
    paragraph.push(trimmed);
    index += 1;
  }
  flushParagraph();
  if (!fragment.childNodes.length) {
    fragment.appendChild(elem("p", "muted", "No description."));
  }
  return fragment;
}

function modPageActionButton(label, cls, iconId, onClick, disabled, title) {
  const button = elem("button", `btn ${cls} mod-page-action-btn`);
  button.type = "button";
  button.appendChild(iconNode(iconId));
  button.appendChild(elem("span", "", label));
  if (title) button.title = title;
  button.disabled = !!disabled;
  button.addEventListener("click", () => {
    if (!button.disabled) onClick();
  });
  return button;
}

function syncFullPageActions() {
  const holder = $("#mod-page-actions");
  if (!holder) return;
  const hit = mods.hits[mods.selected];
  if (!hit) {
    holder.replaceChildren();
    holder.dataset.signature = "";
    return;
  }
  const context = captureInstallContext();
  const busy = mods.busy || (mods.kind === "modpack"
    ? contextIsInstalling(context)
    : itemIsInstalling(context, hit));
  const status = rowStatusFor(hit);
  const update = mods.rowUpdates
    ? mods.rowUpdates.get(String(hit.project_id)) : null;
  const canUpdate = Boolean(update && update.update_available);
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  let mode = "";
  if (mods.kind === "modpack") {
    mode = "install";
  } else if (status) {
    mode = status.installed
      ? (canUpdate ? "update-uninstall" : "uninstall") : "install";
  } else if (!mods.rowUpdatesKey && mods.installed) {
    mode = mods.installed ? "uninstall" : "install";
  }
  const signature = [
    hit.project_id, mode, busy ? 1 : 0, mods.kind,
    mods.statusLoading ? 1 : 0,
  ].join("|");
  if (holder.dataset.signature === signature) return;
  holder.dataset.signature = signature;
  holder.replaceChildren();
  if (!mode) {
    holder.appendChild(elem("span", "mod-page-action-note muted",
      "Checking installation…"));
    return;
  }
  if (mode === "install") {
    const button = modPageActionButton(meta.install || "Install", "primary",
      "i-plus", () => installRowHit(hit), busy);
    const reason = mods.kind !== "modpack" && !S.instance
      ? "Select a profile before installing."
      : (mods.kind === "mod" && !modsAllowed()
        ? "This profile is vanilla — install Fabric, Forge or NeoForge to use mods."
        : "");
    gateControl(button, reason);
    holder.appendChild(button);
    return;
  }
  if (canUpdate) {
    holder.appendChild(modPageActionButton("Update", "primary", "i-refresh",
      () => updateRowHit(hit, status), busy,
      update && update.latest_version
        ? `Update to ${update.latest_version}` : "Update this item"));
  }
  holder.appendChild(modPageActionButton("Uninstall", "ghost", "i-trash",
    () => uninstallRowHit(hit, status), busy));
}

function renderFullModPage(hit, details) {
  const title = $("#mod-page-title");
  if (!title) return;
  if (!hit && !details) {
    $("#mod-page-icon").replaceChildren();
    title.textContent = "Select a mod";
    $("#mod-page-author").textContent = "";
    $("#mod-page-summary").textContent = "";
    $("#mod-page-tags").replaceChildren();
    $("#mod-page-top-tags").replaceChildren();
    $("#mod-page-stats").replaceChildren();
    $("#mod-page-gallery").replaceChildren();
    $("#mod-page-gallery-section").classList.add("hidden");
    $("#mod-page-body").replaceChildren();
    $("#mod-page-details").replaceChildren();
    $("#mod-page-panel-details").classList.add("hidden");
    $("#mod-page-links").replaceChildren();
    $("#mod-page-panel-links").classList.add("hidden");
    $("#mod-page-actions").replaceChildren();
    $("#mod-page-actions").dataset.signature = "";
    $("#btn-mod-page-site").classList.add("hidden");
    return;
  }
  const data = modDetailsMerged(hit, details);
  fillAvatar($("#mod-page-icon"), data.icon_url, data.title);
  title.textContent = data.title;
  $("#mod-page-author").textContent = data.author ? `by ${data.author}` : "";
  $("#mod-page-summary").textContent = data.description || "";
  $("#mod-page-top-tags").replaceChildren(...modTagChips(hit, details));
  const tags = $("#mod-page-tags");
  tags.replaceChildren();
  data.categories.slice(0, 14).forEach((cat) => {
    tags.appendChild(elem("span", "mod-tag", String(cat)));
  });
  tags.classList.toggle("hidden", !tags.children.length);
  const stats = $("#mod-page-stats");
  stats.replaceChildren();
  modStatTiles(data).forEach((tile) => {
    const card = elem("div", "mod-page-stat");
    card.appendChild(iconNode(tile.icon));
    const text = elem("div", "mod-page-stat-text");
    text.appendChild(elem("span", "mod-page-stat-label", tile.label));
    text.appendChild(elem("span", "mod-page-stat-value", tile.value));
    card.appendChild(text);
    stats.appendChild(card);
  });
  const siteBtn = $("#btn-mod-page-site");
  const siteUrl = data.links.site || "";
  if (siteUrl && /^https?:\/\//i.test(siteUrl)) {
    siteBtn.classList.remove("hidden");
    siteBtn.onclick = () => call("content_open_url", siteUrl);
  } else {
    siteBtn.classList.add("hidden");
    siteBtn.onclick = null;
  }
  const gallerySection = $("#mod-page-gallery-section");
  const gallery = $("#mod-page-gallery");
  gallery.replaceChildren();
  const shots = data.gallery.filter((item) => item
    && /^https?:\/\//i.test(String(item.url || "")));
  shots.forEach((shot) => {
    const figure = elem("figure", "mod-page-shot");
    const img = document.createElement("img");
    img.src = shot.url;
    img.alt = shot.title || "";
    img.loading = "lazy";
    img.addEventListener("error", () => figure.remove());
    figure.appendChild(img);
    if (shot.title) figure.appendChild(elem("figcaption", "", shot.title));
    gallery.appendChild(figure);
  });
  gallerySection.classList.toggle("hidden", !gallery.children.length);
  const body = $("#mod-page-body");
  body.replaceChildren();
  if (details) {
    if (data.body && data.body.trim()) {
      body.appendChild(renderMarkdownLite(data.body));
    } else if (data.description) {
      body.appendChild(elem("p", "mod-page-p", data.description));
    } else {
      body.appendChild(elem("p", "muted", "No description."));
    }
  } else {
    body.appendChild(elem("p", "muted", "Loading details…"));
  }
  const detailsPanel = $("#mod-page-panel-details");
  const detailsHolder = $("#mod-page-details");
  detailsHolder.replaceChildren();
  if (details) {
    const addRow = (iconId, label, value) => {
      if (!value) return;
      const row = elem("div", "mod-page-detail");
      row.appendChild(iconNode(iconId));
      row.appendChild(elem("span", "mod-page-detail-label", label));
      const val = elem("span", "mod-page-detail-value", String(value));
      val.dir = "auto";
      row.appendChild(val);
      detailsHolder.appendChild(row);
    };
    addRow("i-archive", "Version", data.version || "—");
    addRow("i-mods", "Loaders", data.loaders.map((item) => {
      const key = String(item || "").toLowerCase();
      return LOADER_LABELS[key] || String(item);
    }).join(", "));
    addRow("i-world", "Game versions",
      sortedModVersions(data.game_versions).join(", "));
    addRow("i-layers", "Categories", data.categories.join(", "));
    addRow("i-clock", "Published", formatModDate(data.published));
    addRow("i-clock", "Updated", formatModDate(data.updated));
    if (data.license) {
      addRow("i-file", "License", data.license);
    }
    detailsPanel.classList.toggle("hidden", !detailsHolder.children.length);
  } else {
    detailsHolder.appendChild(elem("span", "mod-page-action-note muted",
      "Loading details…"));
    detailsPanel.classList.remove("hidden");
  }
  const linksPanel = $("#mod-page-panel-links");
  const linksHolder = $("#mod-page-links");
  linksHolder.replaceChildren();
  const links = modLinkList(data.links);
  links.forEach((link) => {
    const button = elem("button", "btn ghost sm mod-page-link-btn");
    button.type = "button";
    button.title = link.url;
    button.appendChild(iconNode("i-external"));
    button.appendChild(elem("span", "", link.label));
    button.addEventListener("click", () => call("content_open_url", link.url));
    linksHolder.appendChild(button);
  });
  linksPanel.classList.toggle("hidden", !links.length);
  syncFullPageActions();
}

function stopModPageMotion(overlay) {
  if (!overlay) return;
  const running = overlay.getAnimations
    ? overlay.getAnimations({ subtree: true }) : [];
  const card = $("#mod-page", overlay);
  const scrim = $(".mod-page-scrim", overlay);
  const extra = [card, scrim].flatMap((node) =>
    (node && node.getAnimations ? node.getAnimations() : []));
  [...running, ...extra].forEach((anim) => {
    try { anim.cancel(); } catch (error) { /* already finished */ }
  });
}

function openModPage() {
  const hit = mods.hits[mods.selected];
  const overlay = $("#mod-page-overlay");
  const card = $("#mod-page");
  const source = $(".mod-info");
  if (!hit || !overlay || !card || !source || mods.fullOpen
      || mods.fullClosing) return;
  mods.fullOpen = true;
  const token = ++mods.pageSeq;
  stopModPageMotion(overlay);
  renderFullModPage(hit, mods.details);
  const from = source.getBoundingClientRect();
  overlay.classList.remove("hidden");
  overlay.setAttribute("aria-hidden", "false");
  overlay.classList.add("is-open");
  const to = card.getBoundingClientRect();
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reduce && card.animate && to.width && to.height && from.width) {
    const scaleX = from.width / to.width;
    const scaleY = from.height / to.height;
    const tx = from.left - to.left;
    const ty = from.top - to.top;
    card.style.transformOrigin = "0 0";
    const morph = card.animate([
      {
        transform: `translate(${tx}px, ${ty}px) scale(${scaleX}, ${scaleY})`,
        borderRadius: "14px", opacity: 1,
      },
      {
        transform: "translate(0, 0) scale(1, 1)",
        borderRadius: "22px", opacity: 1,
      },
    ], {
      duration: 560, easing: "cubic-bezier(0.16, 1, 0.3, 1)",
    });
    morph.finished.then(() => {
      if (token !== mods.pageSeq || !mods.fullOpen || mods.fullClosing) return;
      card.style.transformOrigin = "";
    }).catch(() => {});
    const scrim = $(".mod-page-scrim", overlay);
    if (scrim && scrim.animate) {
      scrim.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: 360, easing: "ease-out" });
    }
    overlay.classList.add("is-animating");
    setTimeout(() => {
      if (token !== mods.pageSeq || !mods.fullOpen) return;
      overlay.classList.remove("is-animating");
    }, 760);
  }
  const closeBtn = $("#btn-mod-page-close-x");
  if (closeBtn) setTimeout(() => closeBtn.focus({ preventScroll: true }), 80);
}

function closeModPage(instant = false) {
  const overlay = $("#mod-page-overlay");
  if (!overlay || overlay.classList.contains("hidden")) {
    mods.fullOpen = false;
    mods.fullClosing = false;
    if (overlay) overlay.classList.remove("is-open", "is-animating");
    return;
  }
  if (mods.fullClosing && !instant) return;
  const token = ++mods.pageSeq;
  const card = $("#mod-page", overlay);
  const source = $(".mod-info");
  const scrim = $(".mod-page-scrim", overlay);
  stopModPageMotion(overlay);
  const finish = () => {
    if (token !== mods.pageSeq) return;
    stopModPageMotion(overlay);
    overlay.classList.add("hidden");
    overlay.classList.remove("is-open", "is-animating");
    overlay.setAttribute("aria-hidden", "true");
    if (card) {
      card.style.transformOrigin = "";
      card.style.transform = "";
    }
    mods.fullOpen = false;
    mods.fullClosing = false;
    const openBtn = $("#btn-mod-open-page");
    if (openBtn && !openBtn.classList.contains("hidden")) {
      openBtn.focus({ preventScroll: true });
    }
  };
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (instant || reduce || !card || !source || !card.animate) {
    finish();
    return;
  }
  const from = source.getBoundingClientRect();
  const to = card.getBoundingClientRect();
  if (!from.width || !from.height || !to.width || !to.height) {
    finish();
    return;
  }
  mods.fullClosing = true;
  const scaleX = from.width / to.width;
  const scaleY = from.height / to.height;
  const tx = from.left - to.left;
  const ty = from.top - to.top;
  card.style.transformOrigin = "0 0";
  // Hide the page content right away. The shrinking card should read as an
  // empty surface returning to the sidebar, not as a squeezed full page.
  [$(".mod-page-top", card), $(".mod-page-scroll", card)]
    .filter(Boolean)
    .forEach((node) => node.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: 150, easing: "ease-in", fill: "both" }));
  if (scrim && scrim.animate) {
    scrim.animate([{ opacity: 1 }, { opacity: 0 }],
      { duration: 380, easing: "ease-in", fill: "both" });
  }
  // Fade the shell itself only at the very end, once it sits over the compact
  // panel, so the compact content is revealed instead of popping back.
  card.animate([
    { opacity: 1, offset: 0 },
    { opacity: 1, offset: 0.72 },
    { opacity: 0, offset: 1 },
  ], { duration: 440, easing: "linear", fill: "both" });
  const morph = card.animate([
    {
      transform: "translate(0, 0) scale(1, 1)",
      borderRadius: "22px",
    },
    {
      transform: `translate(${tx}px, ${ty}px) scale(${scaleX}, ${scaleY})`,
      borderRadius: "16px",
    },
  ], {
    duration: 440, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "both",
  });
  morph.finished.then(finish).catch(() => {});
}

async function refreshModStatus() {
  const hit = mods.hits[mods.selected];
  const seq = ++mods.statusSeq;
  if (!hit || mods.kind === "modpack") {
    mods.installed = null;
    mods.statusLoading = false;
    syncMods();
    return;
  }
  mods.statusLoading = true;
  syncMods();
  const context = captureInstallContext();
  const result = await call("content_status", context.kind, hit.project_id,
    context.loader, hit.slug || "", context.instanceSlug);
  if (seq !== mods.statusSeq) return;
  mods.statusLoading = false;
  mods.installed = result && result.installed ? {
    filename: result.filename || "",
    versionId: result.version_id || "",
    versionNumber: result.version_number || "",
  } : null;
  const statusKey = String(hit.project_id || "");
  if (statusKey) {
    const previous = mods.rowStatus.get(statusKey) || {};
    mods.rowStatus.set(statusKey, {
      ...previous,
      installed: !!mods.installed,
      filename: mods.installed ? mods.installed.filename : "",
      versionId: mods.installed ? mods.installed.versionId : "",
      versionNumber: mods.installed ? mods.installed.versionNumber : "",
    });
  }
  updateRowActions();
  syncMods();
}

function syncMods() {
  const context = captureInstallContext();
  const selectedHit = mods.selected >= 0 ? mods.hits[mods.selected] : null;
  const hasHit = !!selectedHit;
  const batch = mods.kind !== "modpack" && mods.checked.size > 0;
  const busy = mods.busy || mods.statusLoading;
  const selectedBusy = hasHit && (mods.kind === "modpack"
    ? contextIsInstalling(context)
    : itemIsInstalling(context, selectedHit));
  const installBusy = busy || (batch
    ? contextIsInstalling(context) : selectedBusy);
  const hasTarget = hasHit || batch;
  const installed = hasHit && !!mods.installed && mods.kind !== "modpack";
  const needsProfile = mods.kind !== "modpack";
  // Browsing stays available while a download from another screen runs.
  const search = $("#btn-mod-search");
  search.disabled = false;
  gateControl(search, needsProfile && !S.instance
    ? "Select a profile before searching mods." : "");
  // Keep Install visible while boxes are ticked, even if the row whose
  // details are open happens to be installed already.
  $("#btn-mod-install").classList.toggle("hidden", installed && !batch);
  // Nothing selected means nothing to manage: no Uninstall row.
  $("#mod-manage").classList.toggle("hidden",
    mods.kind === "modpack" || !installed);
  const install = $("#btn-mod-install");
  install.disabled = installBusy;
  gateControl(install, mods.kind === "mod" && !modsAllowed()
    ? "This profile is vanilla — install Fabric, Forge or NeoForge to use mods."
    : (!hasTarget ? "Choose a mod first." : ""));
  const uninstall = $("#btn-mod-uninstall");
  uninstall.disabled = busy || selectedBusy;
  gateControl(uninstall, !installed ? "Choose an installed mod first." : "");
  const openPage = $("#btn-mod-open-page");
  if (openPage) openPage.classList.toggle("hidden", !hasHit);
  syncBatch();
  syncFullPageActions();
}

async function installMod() {
  const context = captureInstallContext();
  if (mods.busy) return;
  // Ticked boxes turn the same button into "Install all".
  if (context.kind !== "modpack" && mods.checked.size) {
    await installSelected();
    return;
  }
  if (!context.instanceSlug && context.kind !== "modpack") return;
  const hit = mods.hits[mods.selected];
  if (!hit) return;
  if (context.kind === "modpack"
    ? contextIsInstalling(context) : itemIsInstalling(context, hit)) return;
  setInstallBusy(context, true, hit);
  const taskId = downloadTaskAdd(context, hit, "install");
  downloadTaskUpdate(taskId, "active");
  if (installContextIsCurrent(context)) {
    screenStatus("mods", context.kind === "modpack"
      ? `Preparing ${hit.title} — this can take a while…`
      : `Preparing ${hit.title}…`);
    syncMods();
  }
  let result;
  try {
    result = await installContent(context, hit);
  } catch (error) {
    result = { ok: false, error: error && error.message
      ? error.message : String(error) };
  } finally {
    setInstallBusy(context, false, hit);
    if (installContextIsCurrent(context)) syncMods();
  }
  downloadTaskFinish(taskId, result);
  if (context.kind === "modpack" && result.ok) {
    setStatus(result.message || "Modpack installed.");
    await refreshState();
    if (installContextIsCurrent(context)) setScreen("profiles");
    return;
  }
  if (result.ok) {
    // The download finished even if the user already moved to another screen.
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", result.message || "Done.");
    await refreshModStatus();
    mods.rowStatus.delete(String(hit.project_id));
    await refreshRowStatuses(true);
    if (installContextIsCurrent(context)) await loadProfileContents(true, true);
    return;
  }
  if (installContextIsCurrent(context)) {
    screenStatus("mods", result.message || result.error || "Done.", true);
  }
}

async function installSelected() {
  const context = captureInstallContext();
  if (mods.busy
      || !context.instanceSlug || context.kind === "modpack") return;
  if (context.kind === "mod" && !modsAllowed()) return;
  // Already downloading items are skipped; everything else starts right away.
  const hits = Array.from(mods.checkedHits.values())
    .filter((hit) => !itemIsInstalling(context, hit));
  if (!hits.length) return;
  if (installContextIsCurrent(context)) {
    syncMods();
    syncBatch();
  }
  const errors = [];
  let done = 0;
  let finished = 0;
  // Downloads run concurrently: a fixed pool of workers takes the next mod
  // as soon as its own download finishes, instead of waiting for one by one.
  const queue = hits.slice();
  const workers = Math.min(4, queue.length);
  // Register every selected item up front so queued ones are visible in the
  // download window before a worker picks them up.
  const taskIds = new Map();
  for (const hit of hits) {
    taskIds.set(hit, downloadTaskAdd(context, hit, "install"));
  }
  if (installContextIsCurrent(context)) {
    screenStatus("mods",
      `Downloading ${queue.length} ${queue.length === 1 ? "item" : "items"}…`);
  }
  const worker = async () => {
    while (queue.length) {
      const hit = queue.shift();
      setInstallBusy(context, true, hit);
      const taskId = taskIds.get(hit);
      downloadTaskUpdate(taskId, "active");
      let result;
      try {
        result = await installContent(context, hit);
      } catch (error) {
        result = { ok: false, error: error && error.message
          ? error.message : String(error) };
      } finally {
        setInstallBusy(context, false, hit);
      }
      downloadTaskFinish(taskId, result);
      finished += 1;
      if (result && result.ok) {
        done += 1;
        if (installContextIsCurrent(context)) {
          mods.checked.delete(hit.project_id);
          mods.checkedHits.delete(hit.project_id);
        }
      } else {
        const reason = result && (result.error || result.message);
        errors.push(`${hit.title}: ${reason || "failed"}`);
      }
      if (installContextIsCurrent(context)) {
        if (finished < hits.length) {
          screenStatus("mods",
            `Downloading… ${finished} of ${hits.length} done`);
        }
        updateHitRows();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: workers }, () => worker()));
  } finally {
    if (installContextIsCurrent(context)) {
      syncMods();
      renderHits();
      resetRowStatusState();
      refreshRowStatuses();
    }
  }
  if (!installContextIsCurrent(context)) return;
  screenStatus("mods", errors.length
    ? `Installed ${done} of ${hits.length} — ${errors[0]}`
    : `Installed ${done} ${done === 1 ? "item" : "items"}.`, !!errors.length);
  if (done) {
    await refreshModStatus();
    if (installContextIsCurrent(context)) await loadProfileContents(true, true);
  }
}

async function uninstallMod() {
  const context = captureInstallContext();
  const hit = mods.hits[mods.selected];
  if (!context.instanceSlug || mods.busy || !hit
      || itemIsInstalling(context, hit)) return;
  const filename = mods.installed ? mods.installed.filename : "";
  setInstallBusy(context, true, hit);
  if (installContextIsCurrent(context)) {
    screenStatus("mods", `Removing ${hit.title}…`);
    syncMods();
  }
  let result;
  try {
    result = await call("content_uninstall", context.kind, hit.project_id,
      filename, context.instanceSlug);
  } finally {
    setInstallBusy(context, false, hit);
    if (installContextIsCurrent(context)) syncMods();
  }
  if (result.ok) {
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", result.message || "Done.");
    await refreshModStatus();
    mods.rowStatus.delete(String(hit.project_id));
    await refreshRowStatuses(true);
    // Update the cached profile pane in place; no full reload.
    if (detail.slug !== context.instanceSlug
        || !dropProfileContent(context.kind, filename)) {
      if (installContextIsCurrent(context)) await loadProfileContents(true, true);
    }
    return;
  }
  if (installContextIsCurrent(context)) {
    screenStatus("mods", result.message || result.error || "Done.", true);
  }
}
