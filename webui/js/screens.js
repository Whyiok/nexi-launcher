"use strict";

/* ------------------------------------------------------------- app state */

const THEMES = ["mint", "orange", "indigo", "white", "red", "yellow", "custom"];
const THEME_NAMES = { 
  mint: "Mint", 
  orange: "Soft orange", 
  indigo: "Indigo",
  white: "White",
  red: "Red",
  yellow: "Yellow",
  custom: "Custom"
};
const THEME_BRAND_ICONS = {
  mint: "star_icon.svg",
  orange: "star_icon_orange.svg",
  indigo: "star_icon_blue.svg",
  white: "star_icon_white.svg",
  red: "star_icon_red.svg",
  yellow: "star_icon_yellow.svg",
  custom: "star_icon_custom.svg",
};
const MODES = ["dark", "light"];
const DESIGNS = ["classic", "material"];
const DESIGN_NAMES = { classic: "Classic look", material: "M3 Expressive" };
const LANGUAGES = ["en", "ru"];
const PET_OPTIONS = ["axi", "clawd"];
let activeTheme = "";
let activeMode = "";
let activeDesign = "";
let activeLanguage = "";

function applyTheme(theme) {
  const next = THEMES.includes(theme) ? theme : "mint";
  if (next === activeTheme) return;
  activeTheme = next;
  document.documentElement.dataset.theme = next;
  
  const root = document.documentElement;
  
  // Clear custom color overrides if switching away from custom theme
  if (next !== "custom") {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-hover");
    root.style.removeProperty("--accent-rgb");
    root.style.removeProperty("--accent-fg");
    root.style.removeProperty("--seed");
  } else if (S.custom_color) {
    // Apply custom color if custom theme is selected
    applyCustomColorToTheme(S.custom_color);
  }
  
  // The wordmark icon is a separate SVG per accent so it keeps its sparkle
  // colour in every theme.
  const brandIcon = document.querySelector(".brand-icon");
  if (brandIcon) brandIcon.src = THEME_BRAND_ICONS[next] || THEME_BRAND_ICONS.mint;
  const friendsLogo = document.querySelector("#friends-signin-logo");
  if (friendsLogo) {
    friendsLogo.src = THEME_BRAND_ICONS[next] || THEME_BRAND_ICONS.mint;
  }
  for (const logo of document.querySelectorAll(".nexi-id-logo")) {
    logo.src = THEME_BRAND_ICONS[next] || THEME_BRAND_ICONS.mint;
  }
  startOrb();
  if (typeof refreshMaterialTokens === "function") refreshMaterialTokens();
  if (typeof refreshHomePanorama === "function") refreshHomePanorama();
}

function applyCustomColorToTheme(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return;
  
  const root = document.documentElement;
  root.style.setProperty("--accent", hex);
  root.style.setProperty("--accent-rgb", `${rgb.r}, ${rgb.g}, ${rgb.b}`);
  root.style.setProperty("--seed", hex);
  
  // Calculate hover color (lighter)
  const hover = lightenColor(hex, 15);
  root.style.setProperty("--accent-hover", hover);
  
  // Calculate fg color based on brightness
  const brightness = (rgb.r * 299 + rgb.g * 587 + rgb.b * 114) / 1000;
  const fg = brightness > 128 ? "#0a0a0a" : "#ffffff";
  root.style.setProperty("--accent-fg", fg);
}

function hexToRgb(hex) {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return match ? {
    r: parseInt(match[1], 16),
    g: parseInt(match[2], 16),
    b: parseInt(match[3], 16)
  } : null;
}

function lightenColor(hex, percent) {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  
  const amount = Math.round(2.55 * percent);
  const r = Math.min(255, rgb.r + amount);
  const g = Math.min(255, rgb.g + amount);
  const b = Math.min(255, rgb.b + amount);
  
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

function applyMode(mode) {
  const next = MODES.includes(mode) ? mode : "dark";
  if (next === activeMode) return;
  activeMode = next;
  document.documentElement.dataset.mode = next;
  startOrb();
  // M3 Expressive keeps the same seed but builds a light or dark scheme.
  if (typeof refreshMaterialTokens === "function") refreshMaterialTokens();
  if (typeof refreshHomePanorama === "function") refreshHomePanorama();
}

/* Classic is Nexi's own look. "material" swaps the whole interface to
   Google's M3 Expressive language through the [data-design="material"] layer
   in style.css; the same accent and colour mode still drive it. */
function applyDesign(design) {
  const next = DESIGNS.includes(design) ? design : "classic";
  if (next === activeDesign) return;
  activeDesign = next;
  document.documentElement.dataset.design = next;
  // Builds (or tears down) the official @material/web components and the
  // M3 Expressive colour tokens. The sliding fills then have to re-measure
  // against the new metrics.
  if (typeof refreshMaterialDesign === "function") refreshMaterialDesign();
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") updateAllSegFills(true);
    if (typeof updateAllSegHovers === "function") updateAllSegHovers();
    if (typeof resizeHomePanorama === "function") resizeHomePanorama();
  });
}

function applyLanguage(language) {
  const next = LANGUAGES.includes(language) ? language : "en";
  if (next === activeLanguage) return;
  activeLanguage = next;
  if (window.I18n) window.I18n.setLanguage(next);
}

function applyState(next) {
  if (!next || !next.instances) return;
  const previous = S.instance ? S.instance.slug : null;
  saveBrowserState();
  S = next;
  selectionConfirmed = S.selected;
  applyTheme(S.theme);
  applyMode(S.color_mode);
  applyDesign(S.design);
  applyLanguage(S.language);
  if (typeof applyPet === "function") applyPet(S.pet);
  if (editSlug && (!S.instance || S.instance.slug !== editSlug)) {
    resetCreateMode();
  }
  renderProfiles();
  renderTabs();
  updateScreenHeads();
  // Only rebuild Settings DOM when the Settings screen is active, otherwise
  // the signature-caching inside fillSettings will skip redundant work later.
  if (screen === "settings") fillSettings();
  if (screen === "account" && typeof loadSkin === "function") loadSkin();
  if (typeof syncSharedAccount === "function") syncSharedAccount();
  if (screen === "home") {
    renderHome();
    maybeReloadHome();
  }
  if (previous !== (S.instance ? S.instance.slug : null)) resetDeleteConfirm();
  syncBusy();
  ensureScreenData();
}

async function refreshState() {
  const result = await call("state");
  if (result && result.instances) {
    applyState(result);
    return true;
  }
  return false;
}

function ensureScreenData() {
  if (!S.instance && ["mods", "loaders"].includes(screen)) {
    setScreen("profiles");
    return;
  }
  if (screen === "mods" || screen === "modpacks") {
    initMods(screen === "modpacks" ? "modpack" : "");
    if (mods.searchedKey !== browserKey()) searchMods();
  } else if (screen === "loaders") {
    initLoaders();
    if (lb.key !== instanceKey()) loadLoaderBuilds();
  }
}

/* --------------------------------------------------------------- screens */

function setScreen(name) {
  /* Profile creation and editing open as a modal over the current screen, so
     they never hide what is behind them. */
  if (name === "create") {
    if (typeof openCreateModal === "function") openCreateModal();
    return;
  }
  if (typeof closeCreateModal === "function") closeCreateModal(false);

  /* The bypass lives in Settings → Network now, but older callers (the
     mirror prompt, the first-run flow) still ask for the "bypass" screen. */
  let openBypass = false;
  if (name === "bypass") {
    name = "settings";
    openBypass = true;
  }
  if (["mods", "loaders"].includes(name) && !S.instance) {
    setStatus("Create or select a profile first.");
    name = "profiles";
  }
  /* The Modpacks page and the mods browser share one layout but keep their
     own content kind, so normalise the kind before rendering. */
  if (name === "modpacks") {
    if (mods.kind !== "modpack") {
      mods.kind = "modpack";
      mods.key = "";
      // The Modpacks page is global, so it never inherits the version or
      // loader picked for the mods browser of a profile.
      mods.loader = "any";
      mods.game = "";
      mods.busy = false;
      mods.loadingMore = false;
      mods.searchSeq += 1;
    }
  } else if (name === "mods" && mods.kind === "modpack") {
    mods.kind = modsAllowed() ? "mod" : "resourcepack";
    mods.key = "";
    // Coming back from Modpacks starts on the profile's version and loader
    // again, exactly like the profile pane's Browse buttons.
    mods.loader = defaultModsLoader();
    mods.game = defaultModsGame();
    mods.busy = false;
    mods.loadingMore = false;
    mods.searchSeq += 1;
  }
  screen = name;
  const sectionName = name === "modpacks" ? "mods" : name;
  $$(".screen").forEach((section) => {
    section.classList.toggle("active", section.id === `screen-${sectionName}`);
  });
  renderTabs();
  if (name !== "settings") stopLogsTimer();
  if (name !== "profiles") stopGameLogsTimer();
  if (name !== "profiles") stopShotsTimer();
  if (name !== "account") stopSkinView();
  if (name !== "home") stopHomePanorama();

  if (name === "home") {
    renderHome();
    startHomePanorama();
    // Defer API calls until after the CSS transition finishes (200ms).
    setTimeout(() => {
      loadHome();
      renderFriendsGate();
      loadFriends();
      if (typeof loadSharedAvailable === "function") loadSharedAvailable();
    }, 200);
  } else if (name === "profiles") {
    renderProfiles();
  } else if (name === "mods" || name === "modpacks") {
    initMods(name === "modpacks" ? "modpack" : "");
    if (mods.searchedKey !== browserKey()) {
      setTimeout(() => searchMods(), 200);
    }
  } else if (name === "loaders") {
    initLoaders();
    if (lb.key !== instanceKey()) {
      setTimeout(() => loadLoaderBuilds(), 200);
    }
  } else if (name === "account") {
    fillAccount();
    // Skin API call deferred so the transition runs smoothly.
    setTimeout(() => loadSkin(), 200);
  } else if (name === "settings") {
    fillSettings();
    // Logs/network data loads after the transition.
    setTimeout(() => {
      openLogs();
      openNetwork();
      if (openBypass) {
        setSettingsTab("bypass", true);
        openZapret();
      }
    }, 200);
  }
  requestAnimationFrame(() => {
    updateAllSegFills();
    resetSegHovers();
  });
}

function renderTabs() {
  $$("#tabs .tab").forEach((tab) => {
    const name = tab.dataset.screen;
    tab.classList.toggle("active", name === screen);
    // Every tab stays reachable; screens explain what is missing themselves.
    tab.disabled = false;
  });
  const siteTab = $("#btn-site-profile");
  if (siteTab) siteTab.classList.toggle("active", screen === "site");
  updateSegFill($("#tabs"));
}

/* Warm every tab once so the first visit never pays for layout and
   segmented-control measuring while the blur transition is running. The
   screens stay mounted; this only fills and measures their local content. */
function preloadScreens() {
  if (typeof fillSettings === "function") fillSettings();
  if (typeof renderProfiles === "function") renderProfiles();
  if (typeof renderHome === "function") renderHome();
  // Settings panes are display:none until selected, so measure each one once
  // while the screen is still hidden and then restore the current tab.
  const bar = $("#settings-tabs");
  if (bar && typeof setSettingsTab === "function") {
    const names = [...bar.querySelectorAll(":scope > [data-settings-tab]")]
      .map((tab) => tab.dataset.settingsTab);
    const restore = typeof settingsTab === "undefined" ? "" : settingsTab;
    for (const name of names) setSettingsTab(name, true);
    if (restore) setSettingsTab(restore, true);
  }
  requestAnimationFrame(() => {
    updateAllSegFills(true);
    if (typeof updateAllSegHovers === "function") updateAllSegHovers();
  });
}

function updateScreenHeads() {
  const meta = CONTENT_KINDS[mods.kind] || CONTENT_KINDS.mod;
  const source = SOURCE_LABELS[mods.source] || "Modrinth";
  /* The version and loader shown here belong to the browser filters, not to
     the selected profile, so switching profiles never changes the search. */
  const target = mods.game ? `Minecraft ${mods.game}` : "all versions";
  const loaderPart = ["mod", "modpack"].includes(mods.kind)
    && mods.loader !== "any" ? ` · ${mods.loader}` : "";
  if (!S.instance) {
    $("#mods-sub").textContent = mods.kind === "modpack"
      ? `${source} · modpacks · ${target}${loaderPart} · installs as a new profile`
      : `Select a profile to manage its ${meta.plural}.`;
    $("#loaders-sub").textContent = "Select a profile to install a loader.";
    return;
  }
  const inst = S.instance;
  const loader = inst.loader === "any"
    ? "vanilla" : (LOADER_LABELS[inst.loader] || inst.loader);
  $("#mods-sub").textContent = mods.kind === "modpack"
    ? `${source} · ${meta.plural} · ${target}${loaderPart}`
    : `${source} · ${meta.plural} · ${target}${loaderPart} · ${inst.name}`;
  $("#loaders-sub").textContent =
    `${inst.name} · Minecraft ${inst.base} · currently ${loader === "vanilla" ? inst.version : loader}`;
}
