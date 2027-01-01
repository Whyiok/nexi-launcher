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

/* Each content kind has one fixed folder inside the build's game directory.
   The destination strip, tooltips and status lines all read the folder and
   the build name from here, so they always name the same place. */
const CONTENT_FOLDERS = {
  mod: "mods",
  resourcepack: "resourcepacks",
  shader: "shaderpacks",
  datapack: "datapacks",
};

function contentFolder(kind = mods.kind) {
  return CONTENT_FOLDERS[kind] || "mods";
}

/* The Mods page normally works on the selected build. Opened from a template
   editor, the same page works on that template's folder instead. */
function modsTemplateTarget() {
  return typeof modsTemplate !== "undefined" && modsTemplate
    && modsTemplate.id ? modsTemplate : null;
}

function modsTargetSlug() {
  const tpl = modsTemplateTarget();
  if (tpl) return `tpl:${tpl.id}`;
  return S.instance ? String(S.instance.slug || "") : "";
}

function modsTargetKey() {
  const tpl = modsTemplateTarget();
  if (tpl) return `tpl:${tpl.id}`;
  return instanceKey();
}

function modsTargetName() {
  const tpl = modsTemplateTarget();
  if (tpl) return String(tpl.name || "Template");
  return S.instance ? String(S.instance.name || S.instance.slug || "") : "";
}

function modsTargetPath() {
  const tpl = modsTemplateTarget();
  if (tpl) return String(tpl.path || "");
  return S.instance && S.instance.path ? String(S.instance.path) : "";
}

function modsTargetGame() {
  const tpl = modsTemplateTarget();
  if (tpl) return String(tpl.base || "");
  return S.instance ? String(S.instance.base || "") : "";
}

function modsTargetLoader() {
  const tpl = modsTemplateTarget();
  if (tpl) {
    const loader = String(tpl.loader || "any").toLowerCase();
    return MOD_LOADERS.includes(loader) ? loader : "any";
  }
  return S.instance ? String(S.instance.loader || "any") : "any";
}

function modsTargetExists() {
  return Boolean(S.instance || modsTemplateTarget());
}

function modsTargetIsTemplate() {
  return Boolean(modsTemplateTarget());
}

function installDestinationFor(context) {
  if (!context || context.kind === "modpack") {
    return { modpack: true, build: "", folder: "", relative: "", full: "" };
  }
  const folder = contentFolder(context.kind);
  const relative = `minecraft/${folder}`;
  const tpl = modsTemplateTarget();
  const inst = !tpl && S.instance
    && String(S.instance.slug || "") === String(context.instanceSlug || "")
    ? S.instance : null;
  const build = context.instanceName
    || (inst ? String(inst.name || inst.slug || "") : "");
  const rawRoot = tpl ? String(tpl.path || "")
    : (inst && inst.path ? String(inst.path) : "");
  const root = rawRoot.replace(/[\\/]+$/, "");
  const sep = root.includes("\\") ? "\\" : "/";
  const full = root ? `${root}${sep}${folder}` : relative;
  return { modpack: false, build, folder, relative, full, template: Boolean(tpl) };
}

function installStartText(context, title) {
  const dest = installDestinationFor(context);
  if (dest.modpack) return `Preparing ${title} — this can take a while…`;
  const where = dest.template
    ? `template ${dest.build} → ${dest.relative}`
    : `${dest.build} → ${dest.relative}`;
  return `Installing ${title} into ${where}…`;
}

function installBatchStartText(context, count) {
  const dest = installDestinationFor(context);
  const items = count === 1 ? "item" : "items";
  return `Installing ${count} ${items} into ${dest.build} → ${dest.relative}…`;
}

function installDoneText(context, title, result) {
  const dest = installDestinationFor(context);
  if (dest.modpack) {
    return (result && result.message) || `Installed ${title} as a new build.`;
  }
  const raw = result && result.message ? String(result.message) : "";
  if (/\balready\b/i.test(raw)) {
    return `Already installed: ${title} in ${dest.build} → ${dest.relative}.`;
  }
  return `Installed ${title} into ${dest.build} → ${dest.relative}.`;
}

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


function captureInstallContext() {
  const instanceSlug = modsTargetSlug();
  const instanceName = modsTargetName();
  return {
    kind: mods.kind,
    loader: mods.loader,
    game: mods.game,
    source: mods.source,
    instanceSlug,
    instanceName,
    template: modsTargetIsTemplate(),
    instanceKey: modsTargetKey(),
    browserKey: browserKey(),
    viewSeq: mods.viewSeq,
    operationKey: JSON.stringify([
      mods.kind, mods.source, modsTargetKey(), mods.loader, mods.game,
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
  updateRowActions();
}

function installContextIsCurrent(context) {
  return browserKey() === context.browserKey
    && modsTargetKey() === context.instanceKey
    && modsTargetSlug() === context.instanceSlug
    && mods.kind === context.kind && mods.source === context.source
    && mods.loader === context.loader && mods.game === context.game
    && mods.viewSeq === context.viewSeq;
}

function pickedVersionFor(context, hit) {
  if (!hit || !mods.versionsPicked) return null;
  return mods.versionsPicked.get(installItemKey(context, hit)) || null;
}

function pickedVersionText(context, hit) {
  const picked = pickedVersionFor(context, hit);
  if (!picked) return "";
  return picked.version_number || picked.name || picked.version_id || "";
}

function installContent(context, hit) {
  const picked = pickedVersionFor(context, hit);
  return call("content_install", context.kind, hit.project_id,
    context.loader, hit.slug || "", context.game,
    hit.source || context.source, context.instanceSlug,
    hit.title || "", hit.icon_url || "",
    picked ? (picked.version_id || "") : "");
}

function browserEmptyText() {
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  if (mods.source === "curseforge" && !S.curseforge_key_set) {
    return "Paste a CurseForge project link or exact slug, or add an API "
      + "key in Settings → Network.";
  }
  const where = mods.kind === "modpack"
    ? " — it installs as a new profile"
    : (modsTargetIsTemplate() ? " for this template" : " for this profile");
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
  syncBatch();
}

function resetBrowser() {
  if (installPicker.open) closeInstallPicker();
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
  if (mods.versionsPicked) mods.versionsPicked.clear();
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
  if (mods.versionsPicked) mods.versionsPicked.clear();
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
  const profile = modsTargetKey();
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
  if (mods.versionsPicked) mods.versionsPicked.clear();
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
  if (modsTargetExists() || mods.kind === "modpack") searchMods();
}

function defaultModsLoader() {
  const loader = modsTargetLoader();
  return ["fabric", "forge", "neoforge", "quilt"].includes(loader)
    ? loader : "any";
}

function defaultModsGame() {
  return modsTargetGame();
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
  if (!modsTargetExists() && kind !== "modpack") {
    setStatus(`Select a profile to browse ${meta.plural}.`);
    setScreen("profiles");
    return;
  }
  searchMods();
}

function openBrowser(kind) {
  if (kind === "modpack") {
    modsTemplate = null;
    setScreen("modpacks");
    return;
  }
  modsTemplate = null;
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
  if (!modsTargetExists() && mods.kind !== "modpack") return;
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
                            mods.source, modsTargetSlug());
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
  const hit = mods.hits[mods.selected];
  const installing = count > 0
    ? contextIsInstalling(context)
    : (mods.kind === "modpack"
      ? contextIsInstalling(context)
      : Boolean(hit && itemIsInstalling(context, hit)));
  // One primary action: with boxes ticked it installs the batch, otherwise it
  // installs the item whose details are open.
  const label = installing ? "Installing..."
    : (count > 0 ? `Install selected (${count})` : meta.install);
  const iconId = installing ? "i-spinner" : "i-plus";
  const signature = `${label}|${iconId}`;
  if (button.dataset.signature !== signature) {
    button.dataset.signature = signature;
    button.replaceChildren(iconNode(iconId), elem("span", "", label));
  }
  button.classList.toggle("installing", installing);
  button.disabled = !!mods.busy || installing;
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
  return `${context.instanceSlug}|${modsTargetLoader()}`;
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
  if (context.template) return new Map();
  try {
    const loader = modsTargetLoader();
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
  if (mods.kind === "modpack" || !modsTargetExists()) {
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

/* A version picked in the browser applies to the next Install of that mod. */
const installPicker = {
  hit: null, seq: 0, open: false, context: null, versions: [],
  selectedId: "", includeIncompatible: false, query: "", bound: false,
};

function closeInstallPicker() {
  const modal = $("#mod-install-version-modal");
  installPicker.open = false;
  installPicker.hit = null;
  installPicker.versions = [];
  installPicker.selectedId = "";
  installPicker.seq += 1;
  if (modal) modal.classList.add("hidden");
  document.body.classList.remove("version-picker-open");
}

function installVersionBadge(type) {
  const raw = String(type || "release").toLowerCase();
  const kind = raw.includes("alpha") ? "alpha"
    : (raw.includes("beta") ? "beta" : "release");
  return {
    kind,
    label: kind === "release" ? "Release"
      : (kind === "beta" ? "Beta" : "Alpha"),
    letter: kind === "release" ? "R" : (kind === "beta" ? "B" : "A"),
  };
}

function installPickerLabel(version) {
  return version.version_number || version.name || version.version_id
    || "Version";
}

function installPickerVisibleVersions() {
  const query = installPicker.query.trim().toLowerCase();
  return installPicker.versions.filter((version) => {
    if (!installPicker.includeIncompatible
        && version.compatible === false) return false;
    if (!query) return true;
    const haystack = [installPickerLabel(version), version.name,
                      version.version_id]
      .filter(Boolean).join(" ").toLowerCase();
    return haystack.includes(query);
  });
}

function installPickerSelection(visible) {
  const current = visible.find((version) =>
    version.version_id === installPicker.selectedId);
  if (current) return current;
  const fallback = visible.find((version) => version.compatible !== false)
    || visible[0] || null;
  installPicker.selectedId = fallback ? fallback.version_id || "" : "";
  return fallback;
}

function syncInstallPickerToggle() {
  const toggle = $("#version-picker-incompatible");
  const label = $("#version-picker-incompatible-label");
  if (!toggle) return;
  toggle.setAttribute("aria-pressed",
    installPicker.includeIncompatible ? "true" : "false");
  toggle.classList.toggle("active", installPicker.includeIncompatible);
  if (label) {
    label.textContent = installPicker.includeIncompatible
      ? "Hide incompatible" : "Show incompatible";
  }
}

function paintInstallPickerDetail(version, holder) {
  holder.replaceChildren();
  if (!version) {
    holder.appendChild(elem("div", "version-picker-empty",
      "Select a version to see its details."));
    return;
  }
  const badge = installVersionBadge(version.version_type);
  const head = elem("div", "version-picker-detail-head");
  head.appendChild(elem("h3", "version-picker-version",
    installPickerLabel(version)));
  head.appendChild(elem("span", `version-picker-chip ${badge.kind}`,
    badge.label));
  if (version.compatible === false) {
    head.appendChild(elem("span",
      "version-picker-chip incompatible", "Incompatible"));
  }
  const date = formatModDate(version.date_published);
  if (date) head.appendChild(elem("span", "version-picker-date", date));
  holder.appendChild(head);
  const meta = elem("div", "version-picker-meta");
  const changelogMeta = elem("span", "version-picker-meta-item");
  changelogMeta.appendChild(iconNode("i-file"));
  changelogMeta.appendChild(elem("span", "", "Changelog"));
  meta.appendChild(changelogMeta);
  const loaders = Array.isArray(version.loaders) ? version.loaders : [];
  const games = Array.isArray(version.game_versions)
    ? version.game_versions : [];
  const runtimeParts = [];
  if (loaders.length) {
    const loader = String(loaders[0] || "");
    if (loader) {
      runtimeParts.push(loader.charAt(0).toUpperCase() + loader.slice(1));
    }
  }
  if (games.length && games[0]) runtimeParts.push(String(games[0]));
  if (runtimeParts.length) {
    const runtime = elem("span", "version-picker-meta-item");
    runtime.appendChild(iconNode("i-layers"));
    runtime.appendChild(elem("span", "", runtimeParts.join(" ")));
    meta.appendChild(runtime);
  }
  holder.appendChild(meta);
  const body = elem("div", "version-picker-changelog");
  const changelog = String(version.changelog || "").trim();
  if (changelog) body.appendChild(renderMarkdownLite(changelog));
  else {
    body.appendChild(elem("p", "muted",
      "No changelog provided for this version."));
  }
  holder.appendChild(body);
}

function paintInstallPicker() {
  const list = $("#version-picker-list");
  const detail = $("#version-picker-detail");
  const installBtn = $("#version-picker-install");
  if (!list || !detail || !installBtn) return;
  const visible = installPickerVisibleVersions();
  const selected = installPickerSelection(visible);
  list.replaceChildren();
  if (!installPicker.versions.length) {
    list.appendChild(elem("div", "version-picker-empty",
      "No versions found."));
  } else if (!visible.length) {
    list.appendChild(elem("div", "version-picker-empty",
      installPicker.query.trim()
        ? "No versions match your search."
        : "No compatible versions. Turn on “Show incompatible” to see all."));
  } else {
    visible.forEach((version) => {
      const badge = installVersionBadge(version.version_type);
      const isSelected = !!selected
        && version.version_id === selected.version_id;
      const incompatible = version.compatible === false;
      const row = elem("button",
        `version-picker-row${isSelected ? " selected" : ""}${incompatible ? " incompatible" : ""}`);
      row.type = "button";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", isSelected ? "true" : "false");
      row.appendChild(elem("span",
        `version-picker-badge ${incompatible ? "incompatible" : badge.kind}`,
        badge.letter));
      row.appendChild(elem("span", "version-picker-row-name",
        installPickerLabel(version)));
      if (version.installed) {
        row.appendChild(elem("span", "version-picker-installed",
          "Installed"));
      }
      row.addEventListener("click", () => {
        installPicker.selectedId = version.version_id || "";
        paintInstallPicker();
      });
      list.appendChild(row);
    });
  }
  paintInstallPickerDetail(selected, detail);
  const compatible = !!selected && selected.compatible !== false;
  installBtn.disabled = !compatible;
  installBtn.replaceChildren();
  if (selected) {
    installBtn.appendChild(iconNode("i-download"));
    installBtn.appendChild(elem("span", "",
      `Install ${installPickerLabel(selected)}`));
    installBtn.title = compatible
      ? `Install ${installPickerLabel(selected)}`
      : "This version is not compatible with this profile.";
  } else {
    installBtn.appendChild(elem("span", "", "Install"));
    installBtn.title = "Select a version first.";
  }
}

function bindInstallPicker() {
  if (installPicker.bound) return;
  const modal = $("#mod-install-version-modal");
  if (!modal) return;
  installPicker.bound = true;
  const close = () => closeInstallPicker();
  const closeBtn = $("#btn-version-picker-close");
  if (closeBtn) closeBtn.addEventListener("click", close);
  const cancelBtn = $("#version-picker-cancel");
  if (cancelBtn) cancelBtn.addEventListener("click", close);
  modal.addEventListener("click", (event) => {
    if (event.target.hasAttribute("data-version-picker-close")) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && installPicker.open) {
      event.preventDefault();
      close();
    }
  });
  const search = $("#version-picker-search");
  if (search) {
    search.addEventListener("input", () => {
      installPicker.query = search.value || "";
      paintInstallPicker();
    });
  }
  const toggle = $("#version-picker-incompatible");
  if (toggle) {
    toggle.addEventListener("click", () => {
      installPicker.includeIncompatible = !installPicker.includeIncompatible;
      syncInstallPickerToggle();
      paintInstallPicker();
    });
  }
  const installBtn = $("#version-picker-install");
  if (installBtn) {
    installBtn.addEventListener("click", () => {
      if (!installPicker.open) return;
      const version = installPickerSelection(
        installPickerVisibleVersions());
      if (!version || version.compatible === false
          || !installPicker.hit) return;
      const hit = installPicker.hit;
      const context = installPicker.context;
      mods.versionsPicked.set(installItemKey(context, hit), {
        version_id: version.version_id || "",
        version_number: installPickerLabel(version),
        name: version.name || "",
      });
      closeInstallPicker();
      updateRowActions();
      syncMods();
      if (!context || !installContextIsCurrent(context)) return;
      installRowHit(hit);
    });
  }
}

async function openInstallVersionPicker(hit) {
  if (!hit || mods.kind !== "mod" || !modsTargetExists()) return;
  const modal = $("#mod-install-version-modal");
  if (!modal) return;
  bindInstallPicker();
  const seq = ++installPicker.seq;
  const context = captureInstallContext();
  installPicker.open = true;
  installPicker.hit = hit;
  installPicker.context = context;
  installPicker.versions = [];
  installPicker.includeIncompatible = false;
  installPicker.query = "";
  const picked = pickedVersionFor(context, hit);
  installPicker.selectedId = picked ? picked.version_id || "" : "";
  const search = $("#version-picker-search");
  if (search) search.value = "";
  syncInstallPickerToggle();
  const title = $("#version-picker-title");
  if (title) title.textContent = "Select version";
  const list = $("#version-picker-list");
  const detail = $("#version-picker-detail");
  const installBtn = $("#version-picker-install");
  if (list) {
    list.replaceChildren(elem("div", "version-picker-empty",
      "Loading versions..."));
  }
  if (detail) {
    detail.replaceChildren(elem("div", "version-picker-empty",
      "Loading versions..."));
  }
  if (installBtn) {
    installBtn.disabled = true;
    installBtn.replaceChildren(elem("span", "", "Install"));
  }
  modal.classList.remove("hidden");
  document.body.classList.add("version-picker-open");
  let result = null;
  try {
    result = await call("mods_versions_available", hit.project_id,
      modsTargetLoader(),
      hit.source || mods.source || "modrinth",
      modsTargetSlug(), "", "1");
  } catch (error) {
    result = { ok: false, error: error && error.message
      ? error.message : String(error) };
  }
  if (seq !== installPicker.seq || !installPicker.open
      || installPicker.hit !== hit
      || modal.classList.contains("hidden")) return;
  if (!result || !result.ok) {
    const message = (result && result.error)
      || "Could not read the version list.";
    if (list) {
      list.replaceChildren(elem("div", "version-picker-empty", message));
    }
    if (detail) {
      detail.replaceChildren(elem("div", "version-picker-empty", message));
    }
    return;
  }
  installPicker.versions = result.versions || [];
  if (!installPicker.versions.length) {
    if (list) {
      list.replaceChildren(elem("div", "version-picker-empty",
        "No versions found for this mod."));
    }
    if (detail) {
      detail.replaceChildren(elem("div", "version-picker-empty",
        "No versions to show."));
    }
    return;
  }
  if (!installPicker.selectedId
      || !installPicker.versions.some((version) =>
        version.version_id === installPicker.selectedId)) {
    const fallback = installPicker.versions.find((version) =>
      version.compatible !== false) || installPicker.versions[0];
    installPicker.selectedId = fallback ? fallback.version_id || "" : "";
  }
  paintInstallPicker();
}

function paintRowActions(row, hit) {
  const holder = row.querySelector(".mod-row-actions");
  if (!holder) return;
  const context = captureInstallContext();
  const installing = mods.kind === "modpack"
    ? contextIsInstalling(context)
    : itemIsInstalling(context, hit);
  const busy = mods.busy || installing;
  const status = rowStatusFor(hit);
  const update = mods.rowUpdates
    ? mods.rowUpdates.get(String(hit.project_id)) : null;
  const canUpdate = Boolean(update && update.update_available);
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  const pickedText = pickedVersionText(context, hit);
  let mode = "";
  if (mods.kind === "modpack") {
    mode = "install";
  } else if (status) {
    mode = status.installed
      ? (canUpdate ? "update-uninstall" : "uninstall") : "install";
  }
  const signature =
    `${mode}|${busy ? 1 : 0}|${installing ? 1 : 0}|${pickedText}|${mods.kind}`;
  if (holder.dataset.signature === signature) return;
  holder.dataset.signature = signature;
  holder.replaceChildren();
  if (!mode) return;
  if (mode === "install") {
    const button = rowActionButton(
      installing ? "Installing..." : (meta.install || "Install"),
      "primary mod-split-main",
      installing ? "i-spinner" : "i-plus", () => installRowHit(hit));
    button.disabled = busy;
    if (installing) button.classList.add("installing");
    const reason = mods.kind !== "modpack" && !modsTargetExists()
      ? "Select a profile before installing."
      : (mods.kind === "mod" && !modsAllowed()
        ? "This profile is vanilla — install Fabric, Forge or NeoForge to use mods."
        : "");
    gateControl(button, reason);
    const dest = installDestinationFor(context);
    button.title = dest.modpack
      ? "Install as a new build"
      : (dest.build
        ? `Install into ${dest.build} → ${dest.relative}`
        : "Select a build before installing.");
    holder.appendChild(button);
    if (mods.kind === "mod") {
      const pick = elem("button",
        `btn sm mod-card-btn primary mod-version-btn mod-split-tail${pickedText ? " has-version" : ""}`);
      pick.type = "button";
      pick.appendChild(iconNode("i-chevron-down"));
      pick.disabled = busy;
      pick.setAttribute("aria-label", "Select version");
      pick.title = pickedText
        ? `Selected version ${pickedText}. Click to choose another.`
        : "Choose which version to install";
      pick.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!pick.disabled) openInstallVersionPicker(hit);
      });
      pick.addEventListener("dblclick", (event) => event.stopPropagation());
      holder.appendChild(pick);
    }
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
  if (installContextIsCurrent(context)) {
    screenStatus("mods", installStartText(context, hit.title));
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
  if (result.ok) {
    mods.versionsPicked.delete(installItemKey(context, hit));
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", installDoneText(context, hit.title, result));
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
  ["site", "Page", "i-globe"], ["source", "Source", "i-code"],
  ["issues", "Issues", "i-bug"], ["wiki", "Wiki", "i-book"],
  ["discord", "Discord", "i-discord"],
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
  MOD_LINK_LABELS.forEach(([key, label, iconId]) => {
    const url = links && typeof links[key] === "string"
      ? links[key].trim() : "";
    if (!/^https?:\/\//i.test(url)) return;
    if (out.some((item) => item.url === url)) return;
    out.push({ key, label, icon: iconId, url });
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
        button.appendChild(iconNode(link.icon || "i-external"));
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

/* Safe renderer for Modrinth project bodies: Markdown plus the raw HTML
   Modrinth allows (centered badges, <br>, <img width>, details blocks...).
   It only creates known elements and plain text nodes, validates every URL
   to http(s), and never uses innerHTML on remote content. */
const MOD_PAGE_HTML_ALLOWED = new Set([
  "a", "abbr", "b", "br", "caption", "center", "code", "del", "details",
  "div", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "i", "img", "ins", "kbd", "li", "mark", "ol", "p", "pre", "s",
  "small", "span", "strong", "sub", "summary", "sup", "table", "tbody",
  "td", "tfoot", "th", "thead", "tr", "u", "ul",
]);
const MOD_PAGE_HTML_DROP = new Set([
  "script", "style", "iframe", "frame", "frameset", "object", "embed",
  "applet", "form", "input", "button", "select", "option", "textarea",
  "link", "meta", "base", "title", "head", "svg", "math", "template",
  "noscript", "canvas", "audio", "video", "source", "track", "portal",
]);
const MOD_PAGE_HTML_VOID = new Set(["br", "hr", "img", "wbr"]);
const MOD_PAGE_HTML_BLOCK_RE = /^<\s*(p|div|center|details|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|blockquote|pre|h[1-6]|hr)\b/i;
const MOD_PAGE_HTML_CLASS = {
  blockquote: "mod-page-quote",
  code: "mod-page-code",
  details: "mod-page-details-block",
  h1: "mod-page-h", h2: "mod-page-h", h3: "mod-page-h",
  h4: "mod-page-h", h5: "mod-page-h", h6: "mod-page-h",
  ol: "mod-page-list",
  p: "mod-page-p",
  pre: "mod-page-pre",
  table: "mod-page-table",
  ul: "mod-page-list",
};

function modPageUrl(raw, allowRelative = false) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (allowRelative && value.startsWith("/") && !value.startsWith("//")) {
    return `https://modrinth.com${value}`;
  }
  return "";
}

function modPageDimension(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^\d{1,4}(?:\.\d+)?%$/.test(text)) {
    const percent = parseFloat(text);
    return percent > 0 && percent <= 100 ? `${percent}%` : "";
  }
  const number = Number(text);
  if (Number.isFinite(number) && number > 0 && number <= 2000) {
    return `${Math.round(number)}px`;
  }
  return "";
}

function modPageLink(url) {
  const link = elem("a", "mod-page-link");
  link.href = "#";
  link.title = url;
  link.addEventListener("click", (event) => {
    event.preventDefault();
    call("content_open_url", url);
  });
  return link;
}

function modPageImage(url, alt, title) {
  const img = document.createElement("img");
  img.src = url;
  img.alt = alt || "";
  img.loading = "lazy";
  img.decoding = "async";
  if (title) img.title = title;
  img.addEventListener("error", () => img.remove());
  return img;
}

function sanitizeModPageNode(node) {
  if (!node) return [];
  if (node.nodeType === 3) {
    return [document.createTextNode(node.nodeValue || "")];
  }
  if (node.nodeType !== 1) return [];
  const tag = String(node.nodeName || "").toLowerCase();
  if (MOD_PAGE_HTML_DROP.has(tag)) return [];
  if (tag === "img") {
    const src = modPageUrl(node.getAttribute("src"));
    if (!src) return [];
    const img = modPageImage(src, node.getAttribute("alt") || "",
      node.getAttribute("title") || "");
    const width = modPageDimension(node.getAttribute("width"));
    const height = modPageDimension(node.getAttribute("height"));
    if (width) img.style.width = width;
    if (height) img.style.height = height;
    return [img];
  }
  if (tag === "br") return [document.createElement("br")];
  if (tag === "hr") return [elem("hr", "mod-page-hr")];
  const children = [];
  Array.from(node.childNodes).forEach((child) => {
    children.push(...sanitizeModPageNode(child));
  });
  if (!MOD_PAGE_HTML_ALLOWED.has(tag)) return children;
  if (tag === "a") {
    const href = modPageUrl(node.getAttribute("href"), true);
    if (!href) return children;
    const link = modPageLink(href);
    children.forEach((child) => link.appendChild(child));
    return [link];
  }
  const element = document.createElement(tag === "center" ? "div" : tag);
  const className = MOD_PAGE_HTML_CLASS[tag];
  if (className) element.className = className;
  const align = String(node.getAttribute("align") || "").toLowerCase();
  if (tag === "center") {
    element.style.textAlign = "center";
  } else if (align === "left" || align === "center" || align === "right") {
    element.style.textAlign = align;
  }
  const title = node.getAttribute("title");
  if (title) element.title = title;
  if (tag === "td" || tag === "th") {
    for (const [key, prop] of [["colspan", "colSpan"], ["rowspan", "rowSpan"]]) {
      const span = Number(node.getAttribute(key));
      if (Number.isInteger(span) && span > 0 && span <= 50) {
        element[prop] = span;
      }
    }
  } else if (tag === "ol") {
    const start = Number(node.getAttribute("start"));
    if (Number.isFinite(start) && start > 0) element.start = Math.floor(start);
  } else if (tag === "details" && node.hasAttribute("open")) {
    element.open = true;
  }
  children.forEach((child) => element.appendChild(child));
  if (tag === "table") {
    const wrap = elem("div", "mod-page-table-wrap");
    wrap.appendChild(element);
    return [wrap];
  }
  return [element];
}

function parseModPageHtml(html) {
  const fragment = document.createDocumentFragment();
  const source = String(html || "");
  if (!source.trim()) return fragment;
  if (typeof DOMParser === "undefined") {
    fragment.appendChild(document.createTextNode(source));
    return fragment;
  }
  try {
    const doc = new DOMParser().parseFromString(source, "text/html");
    Array.from(doc.body.childNodes).forEach((node) => {
      sanitizeModPageNode(node).forEach((safe) => fragment.appendChild(safe));
    });
  } catch (error) {
    fragment.appendChild(document.createTextNode(source));
  }
  return fragment;
}

function appendModPageHtml(container, html) {
  const fragment = parseModPageHtml(html);
  container.appendChild(fragment);
}

function findModPageHtmlClose(source, from, tag) {
  const pattern = new RegExp(`<\\/?\\s*${tag}\\b[^>]*>`, "gi");
  pattern.lastIndex = from;
  let depth = 1;
  let match;
  while ((match = pattern.exec(source))) {
    if (/^<\s*\//.test(match[0])) {
      depth -= 1;
      if (depth === 0) return pattern.lastIndex;
    } else if (!/\/\s*>$/.test(match[0]) && !MOD_PAGE_HTML_VOID.has(tag)) {
      depth += 1;
    }
  }
  return -1;
}

function appendMarkdownInline(container, text) {
  const source = String(text || "");
  if (!source) return;
  const pattern = /(!\[[^\]]*\]\([^)\s]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]*\]\([^)\s]+\)|<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*?)?\/?>)/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(source))) {
    if (match.index > last) {
      container.appendChild(document.createTextNode(source.slice(last, match.index)));
    }
    const token = match[0];
    if (token.startsWith("![")) {
      const split = token.lastIndexOf("](");
      const url = modPageUrl(token.slice(split + 2, -1));
      if (url) {
        container.appendChild(modPageImage(url, token.slice(2, split)));
      } else {
        container.appendChild(document.createTextNode(token));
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
      const url = modPageUrl(token.slice(split + 2, -1));
      if (url) {
        const link = modPageLink(url);
        appendMarkdownInline(link, label);
        container.appendChild(link);
      } else {
        appendMarkdownInline(container, label);
      }
    } else if (token.startsWith("</")) {
      container.appendChild(document.createTextNode(token));
    } else if (token.startsWith("<")) {
      const nameMatch = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(token);
      const tag = nameMatch ? nameMatch[1].toLowerCase() : "";
      const selfClosed = /\/\s*>$/.test(token) || MOD_PAGE_HTML_VOID.has(tag);
      if (selfClosed) {
        appendModPageHtml(container, token);
      } else {
        const close = findModPageHtmlClose(source, pattern.lastIndex, tag);
        if (close < 0) {
          container.appendChild(document.createTextNode(token));
        } else {
          appendModPageHtml(container, source.slice(match.index, close));
          pattern.lastIndex = close;
        }
      }
    } else {
      const em = elem("em");
      appendMarkdownInline(em, token.slice(1, -1));
      container.appendChild(em);
    }
    last = pattern.lastIndex;
  }
  if (last < source.length) {
    container.appendChild(document.createTextNode(source.slice(last)));
  }
}

function collectModPageHtmlBlock(lines, start) {
  const first = lines[start].trim();
  const nameMatch = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(first);
  const tag = nameMatch ? nameMatch[1].toLowerCase() : "";
  if (!tag || MOD_PAGE_HTML_VOID.has(tag)) {
    return { html: first, next: start + 1 };
  }
  const openRe = new RegExp(`<\\s*${tag}\\b`, "gi");
  const closeRe = new RegExp(`<\\/\\s*${tag}\\s*>`, "gi");
  let depth = 0;
  let html = "";
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    html += (html ? "\n" : "") + line;
    depth += (line.match(openRe) || []).length;
    depth -= (line.match(closeRe) || []).length;
    index += 1;
    if (depth <= 0 || index - start > 120) break;
  }
  return { html, next: index };
}

function splitMarkdownTableRow(line) {
  let text = String(line || "").trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells = [];
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\" && text[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function markdownTableAlignments(line) {
  if (!String(line || "").includes("|")) return null;
  const cells = splitMarkdownTableRow(line);
  if (!cells.length) return null;
  const aligns = [];
  for (const cell of cells) {
    const value = cell.replace(/\s+/g, "");
    if (!/^:?-+:?$/.test(value)) return null;
    if (value.startsWith(":") && value.endsWith(":")) aligns.push("center");
    else if (value.endsWith(":")) aligns.push("right");
    else if (value.startsWith(":")) aligns.push("left");
    else aligns.push("");
  }
  return aligns;
}

function appendMarkdownTable(fragment, headerLine, separatorLine, rowLines) {
  const aligns = markdownTableAlignments(separatorLine) || [];
  const header = splitMarkdownTableRow(headerLine);
  const columns = Math.max(header.length, aligns.length, 1);
  const wrap = elem("div", "mod-page-table-wrap");
  const table = elem("table", "mod-page-table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (let index = 0; index < columns; index += 1) {
    const cell = document.createElement("th");
    if (aligns[index]) cell.style.textAlign = aligns[index];
    appendMarkdownInline(cell, header[index] || "");
    headRow.appendChild(cell);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  if (rowLines.length) {
    const tbody = document.createElement("tbody");
    rowLines.forEach((rowLine) => {
      const cells = splitMarkdownTableRow(rowLine);
      const row = document.createElement("tr");
      for (let index = 0; index < columns; index += 1) {
        const cell = document.createElement("td");
        if (aligns[index]) cell.style.textAlign = aligns[index];
        appendMarkdownInline(cell, cells[index] || "");
        row.appendChild(cell);
      }
      tbody.appendChild(row);
    });
    table.appendChild(tbody);
  }
  wrap.appendChild(table);
  fragment.appendChild(wrap);
}

function renderMarkdownBlocks(source) {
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
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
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
    if (MOD_PAGE_HTML_BLOCK_RE.test(trimmed)) {
      flushParagraph();
      const block = collectModPageHtmlBlock(lines, index);
      index = block.next;
      const holder = document.createElement("div");
      appendModPageHtml(holder, block.html);
      while (holder.firstChild) fragment.appendChild(holder.firstChild);
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      flushParagraph();
      const quoteLines = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
        quoteLines.push(lines[index].trim().replace(/^>\s?/, ""));
        index += 1;
      }
      const quote = elem("blockquote", "mod-page-quote");
      const inner = renderMarkdownBlocks(quoteLines.join("\n"));
      if (inner.childNodes.length) quote.appendChild(inner);
      fragment.appendChild(quote);
      continue;
    }
    if (trimmed.includes("|") && index + 1 < lines.length) {
      const alignments = markdownTableAlignments(lines[index + 1].trim());
      if (alignments) {
        flushParagraph();
        const headerLine = lines[index];
        const separatorLine = lines[index + 1];
        index += 2;
        const rowLines = [];
        while (index < lines.length) {
          const rowText = lines[index].trim();
          if (!rowText || !rowText.includes("|")) break;
          if (MOD_PAGE_HTML_BLOCK_RE.test(rowText)) break;
          rowLines.push(lines[index]);
          index += 1;
        }
        appendMarkdownTable(fragment, headerLine, separatorLine, rowLines);
        continue;
      }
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
  return fragment;
}

function renderMarkdownLite(source) {
  const fragment = renderMarkdownBlocks(source);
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
  const installing = mods.kind === "modpack"
    ? contextIsInstalling(context)
    : itemIsInstalling(context, hit);
  const busy = mods.busy || installing;
  const status = rowStatusFor(hit);
  const update = mods.rowUpdates
    ? mods.rowUpdates.get(String(hit.project_id)) : null;
  const canUpdate = Boolean(update && update.update_available);
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  const pickedText = pickedVersionText(context, hit);
  let mode = "";
  if (mods.kind === "modpack") {
    mode = "install";
  } else if (status) {
    mode = status.installed
      ? (canUpdate ? "update-uninstall" : "uninstall") : "install";
  } else if (!mods.rowUpdatesKey && mods.installed) {
    mode = mods.installed ? "uninstall" : "install";
  }
  const dest = installDestinationFor(context);
  const signature = [
    hit.project_id, mode, busy ? 1 : 0, installing ? 1 : 0,
    pickedText, mods.kind, mods.statusLoading ? 1 : 0,
    dest.build, dest.relative, dest.full,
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
    const button = modPageActionButton(
      installing ? "Installing..." : (meta.install || "Install"), "primary",
      installing ? "i-spinner" : "i-plus", () => installRowHit(hit), busy,
      dest.modpack
        ? "Install as a new build"
        : (dest.build
          ? `Install into ${dest.build} → ${dest.relative}`
          : "Select a build before installing."));
    if (installing) button.classList.add("installing");
    const reason = mods.kind !== "modpack" && !modsTargetExists()
      ? "Select a profile before installing."
      : (mods.kind === "mod" && !modsAllowed()
        ? "This profile is vanilla — install Fabric, Forge or NeoForge to use mods."
        : "");
    gateControl(button, reason);
    button.classList.add("mod-split-main");
    holder.appendChild(button);
    if (mods.kind === "mod") {
      const pick = elem("button",
        `btn primary mod-page-action-btn mod-version-btn mod-split-tail${pickedText ? " has-version" : ""}`);
      pick.type = "button";
      pick.appendChild(iconNode("i-chevron-down"));
      pick.disabled = busy;
      pick.setAttribute("aria-label", "Select version");
      pick.title = pickedText
        ? `Selected version ${pickedText}. Click to choose another.`
        : "Choose which version to install";
      pick.addEventListener("click", (event) => {
        if (!pick.disabled) openInstallVersionPicker(hit);
      });
      holder.appendChild(pick);
    }
    holder.appendChild(elem("div",
      "mod-page-action-note mod-page-action-target",
      dest.modpack
        ? "Installs as a new build in Profiles."
        : (dest.build
          ? `Installs into ${dest.build} → ${dest.relative}`
          : "Select a build to choose where it installs.")));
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
  if (!dest.modpack && dest.build) {
    holder.appendChild(elem("div",
      "mod-page-action-note mod-page-action-target",
      `Installed in ${dest.build} → ${dest.relative}`));
  }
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
  gateControl(search, needsProfile && !modsTargetExists()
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
  const pickMain = $("#btn-mod-select-version");
  if (pickMain) {
    const canPick = mods.kind === "mod" && hasHit && !installed && !batch;
    const picked = canPick ? pickedVersionText(context, selectedHit) : "";
    pickMain.classList.toggle("hidden", !canPick);
    pickMain.classList.toggle("has-version", !!picked);
    pickMain.disabled = installBusy || !canPick;
    if (canPick) {
      pickMain.title = picked
        ? `Selected version ${picked}. Click to choose another.`
        : "Choose which version to install";
    }
  }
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
  if (installContextIsCurrent(context)) {
    screenStatus("mods", installStartText(context, hit.title));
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
  if (result.ok) {
    mods.versionsPicked.delete(installItemKey(context, hit));
  }
  if (context.kind === "modpack" && result.ok) {
    setStatus(result.message || "Modpack installed.");
    await refreshState();
    if (installContextIsCurrent(context)) setScreen("profiles");
    return;
  }
  if (result.ok) {
    // The download finished even if the user already moved to another screen.
    if (!installContextIsCurrent(context)) return;
    screenStatus("mods", installDoneText(context, hit.title, result));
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
  // Mark every selected card as installing up front, so the whole batch shows
  // the busy button state while its workers drain the queue.
  for (const hit of hits) setInstallBusy(context, true, hit);
  if (installContextIsCurrent(context)) {
    screenStatus("mods", installBatchStartText(context, hits.length));
    syncMods();
    updateRowActions();
  }
  const errors = [];
  let done = 0;
  let batchBackup = "";
  // Downloads run concurrently: a fixed pool of workers takes the next mod
  // as soon as its own download finishes, instead of waiting for one by one.
  const queue = hits.slice();
  const workers = Math.min(4, queue.length);
  const worker = async () => {
    while (queue.length) {
      const hit = queue.shift();
      let result;
      try {
        result = await installContent(context, hit);
      } catch (error) {
        result = { ok: false, error: error && error.message
          ? error.message : String(error) };
      } finally {
        setInstallBusy(context, false, hit);
      }
      if (result && result.ok) {
        mods.versionsPicked.delete(installItemKey(context, hit));
        done += 1;
        if (!batchBackup && result.backup_id) batchBackup = String(result.backup_id);
        if (installContextIsCurrent(context)) {
          mods.checked.delete(hit.project_id);
          mods.checkedHits.delete(hit.project_id);
        }
      } else {
        const reason = result && (result.error || result.message);
        errors.push(`${hit.title}: ${reason || "failed"}`);
      }
      if (installContextIsCurrent(context)) {
        updateHitRows();
        updateRowActions();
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
  const dest = installDestinationFor(context);
  const finalText = errors.length
    ? `Installed ${done} of ${hits.length} — ${errors[0]}`
    : `Installed ${done} ${done === 1 ? "item" : "items"} into ${dest.build} → ${dest.relative}.`;
  screenStatus("mods", finalText, !!errors.length);
  if (batchBackup) {
    recordStatus(finalText, !!errors.length, batchBackup);
    if (statusHistoryIsOpen()) renderStatusHistory();
  }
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
