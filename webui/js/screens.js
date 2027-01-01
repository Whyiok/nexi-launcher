"use strict";

/* ------------------------------------------------------------- app state */

const THEMES = ["mint", "orange", "indigo", "white", "red", "yellow", "custom"];
const THEME_NAMES = { 
  mint: "Mint", 
  orange: "Orange", 
  indigo: "Indigo",
  white: "White",
  red: "Red",
  yellow: "Yellow",
  custom: "Custom"
};
// One black-and-white mark for every accent theme.
const THEME_BRAND_ICONS = {
  mint: "nexi-logo.svg",
  orange: "nexi-logo.svg",
  indigo: "nexi-logo.svg",
  white: "nexi-logo.svg",
  red: "nexi-logo.svg",
  yellow: "nexi-logo.svg",
  custom: "nexi-logo.svg",
};
const MODES = ["dark", "light"];
const NAV_POSITIONS = ["top", "left"];
const NAV_TAB_SCREENS = ["home", "profiles", "prism", "skins", "axi", "settings"];
const BUILDS_POSITIONS = ["side", "profiles"];
const HEADER_POSITIONS = ["right", "top"];
const DESIGNS = ["classic", "material", "ore"];
const DESIGN_NAMES = { classic: "Classic look", material: "M3 Expressive", ore: "Ore UI" };
const LANGUAGES = ["en", "ru"];
const PET_OPTIONS = ["axi"];
let activeTheme = "";
let activeMode = "";
let activeDesign = "";
let activeLanguage = "";
let activeNavPosition = "";
let activeSideExpanded = null;
let activeBuildsPosition = "";
let activeHeaderPosition = "";
const SIDE_MIN_WIDTH = 46;
const SIDE_MAX_WIDTH = 380;
const SIDE_EXPAND_AT = 120;
const SIDE_SNAP_CLOSED = 100;
const SIDE_DEFAULT_WIDTH = 232;
/* Dragging within this many pixels of the default width snaps to it, so the
   handle "sticks" to the familiar size instead of passing it by. */
const RESIZE_MAGNET = 14;
const PANEL_RESIZE = {
  mods: { layout: ".mods-layout", min: 240, max: 460, fallback: 300 },
  loaders: { layout: ".loaders-layout", min: 260, max: 480, fallback: 340 },
};

/* Screen history drives the back/forward arrows beside the wordmark.
   Programmatic jumps (an installed build, an update prompt) are recorded too,
   so "Back" always returns to the screen the user saw before. */
const screenHistory = { entries: [], index: -1, replay: false };
const SCREEN_HISTORY_LIMIT = 80;

function syncScreenHistoryButtons() {
  const back = $("#btn-nav-back");
  const forward = $("#btn-nav-forward");
  if (back) back.disabled = screenHistory.index <= 0;
  if (forward) forward.disabled = screenHistory.index < 0
    || screenHistory.index >= screenHistory.entries.length - 1;
}

function recordScreen(name) {
  if (screenHistory.replay) return;
  const entries = screenHistory.entries;
  if (entries[screenHistory.index] === name) return;
  // A new jump drops the forward branch, like a browser history.
  entries.splice(screenHistory.index + 1);
  entries.push(name);
  if (entries.length > SCREEN_HISTORY_LIMIT) entries.shift();
  screenHistory.index = entries.length - 1;
  syncScreenHistoryButtons();
}

function goScreenHistory(step) {
  const next = screenHistory.index + step;
  if (next < 0 || next >= screenHistory.entries.length) return;
  screenHistory.index = next;
  screenHistory.replay = true;
  try {
    setScreen(screenHistory.entries[next]);
  } finally {
    screenHistory.replay = false;
  }
  // A screen can normalise itself (Mods without a selected profile falls back
  // to Profiles), so keep the stored entry in step with what is on screen.
  screenHistory.entries[screenHistory.index] = screen;
  syncScreenHistoryButtons();
}

function goBack() { goScreenHistory(-1); }
function goForward() { goScreenHistory(1); }

function applyTheme(theme) {
  const next = THEMES.includes(theme) ? theme : "white";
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
  
  // One black-and-white mark for every accent theme.
  const brandIcon = document.querySelector(".brand-icon");
  if (brandIcon) brandIcon.src = THEME_BRAND_ICONS[next] || THEME_BRAND_ICONS.white;
  const friendsLogo = document.querySelector("#friends-signin-logo");
  if (friendsLogo) {
    friendsLogo.src = THEME_BRAND_ICONS[next] || THEME_BRAND_ICONS.white;
  }
  for (const logo of document.querySelectorAll(".nexi-id-logo")) {
    logo.src = THEME_BRAND_ICONS[next] || THEME_BRAND_ICONS.white;
  }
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
  // M3 Expressive keeps the same seed but builds a light or dark scheme.
  if (typeof refreshMaterialTokens === "function") refreshMaterialTokens();
  if (typeof refreshHomePanorama === "function") refreshHomePanorama();
}

/* Snow is a window-wide canvas; festive.js watches the body class to start or
   stop it. On by default, so older settings files without the flag still get
   the seasonal look. */
function applyWinter(enabled) {
  const on = enabled !== false;
  document.body.classList.toggle("snowfall", on);
}

/* Appearance can hide the Nexi logo and NEXI wordmark in the top bar. */
function applyBrandHidden(hidden) {
  document.body.classList.toggle("brand-hidden", hidden === true);
}

/* Classic is Nexi's own look. "material" swaps the whole interface to
   Google's M3 Expressive language through the [data-design="material"] layer
   in style.css; "ore" is supplied by the Ore UI plugin, which styles the
   [data-design="ore"] layer through the plugin API. The same accent and
   colour mode still drive all three. */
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

function applySideExpanded(expanded) {
  const next = !!expanded;
  if (next === activeSideExpanded) return;
  activeSideExpanded = next;
  document.body.classList.toggle("side-expanded", next);
  const rail = $("#builds-rail");
  if (rail) {
    // The rail only becomes a labelled navigator when it lives inside the
    // Profiles screen; the vertical sidebar keeps its square icon cards.
    rail.classList.toggle(
      "rail-wide",
      document.body.classList.contains("builds-in-profiles"));
  }
  if (typeof hideProfileTip === "function") hideProfileTip();
  if (typeof hideProfileMenu === "function") hideProfileMenu();
  // Measure right after the class flips so the active pill is already in its
  // new place on the first painted frame; the observer then follows the width
  // animation frame by frame.
  if (typeof syncRailSegments === "function") syncRailSegments();
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") updateAllSegFills(true);
    if (typeof updateAllSegHovers === "function") updateAllSegHovers();
    if (typeof syncRailSegments === "function") syncRailSegments();
  });
}

function sideWidthBounds() {
  return {
    min: SIDE_MIN_WIDTH,
    max: Math.max(240, Math.min(SIDE_MAX_WIDTH,
      Math.round(window.innerWidth * 0.45))),
  };
}

function applySideWidth(width, options = {}) {
  const side = $(".side");
  if (!side) return SIDE_MIN_WIDTH;
  const bounds = sideWidthBounds();
  const raw = Math.round(Math.max(bounds.min,
    Math.min(bounds.max, Number(width) || bounds.min)));
  // Near the icon-only size the rail snaps shut instead of leaving a wide
  // empty strip with no labels.
  const value = raw < SIDE_SNAP_CLOSED ? bounds.min : raw;
  side.style.setProperty("--side-width", `${value}px`);
  side.style.width = `${value}px`;
  // Labels only have room once the rail passes the icon column.
  applySideExpanded(value >= SIDE_EXPAND_AT);
  if (options.sync !== false && typeof syncRailSegments === "function") {
    syncRailSegments();
  }
  return value;
}

async function changeSideWidth(width) {
  const value = applySideWidth(width);
  const result = await call("set_side_width", value);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the panel size.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
}

function applyPanelWidth(name, width) {
  const config = PANEL_RESIZE[name];
  if (!config) return 0;
  const layout = document.querySelector(config.layout);
  if (!layout) return 0;
  const value = Math.round(Math.max(config.min,
    Math.min(config.max, Number(width) || config.fallback)));
  layout.style.setProperty("--panel-width", `${value}px`);
  return value;
}

function readPanelWidth(name) {
  const config = PANEL_RESIZE[name];
  const layout = config && document.querySelector(config.layout);
  if (!layout) return config ? config.fallback : 0;
  const columns = getComputedStyle(layout).gridTemplateColumns.split(" ");
  const value = parseFloat(columns[columns.length - 1]);
  return Number.isFinite(value) ? value : config.fallback;
}

function panelStorageKey(name) {
  return `nexi.panelWidth.${name}`;
}

function loadPanelWidth(name) {
  const config = PANEL_RESIZE[name];
  if (!config) return;
  let stored = 0;
  try {
    stored = Number(window.localStorage.getItem(panelStorageKey(name)));
  } catch (_) {
    stored = 0;
  }
  applyPanelWidth(name, stored > 0 ? stored : config.fallback);
}

function savePanelWidth(name, width) {
  try {
    window.localStorage.setItem(panelStorageKey(name), String(width));
  } catch (_) {
    /* Private mode or a full quota: the width simply is not remembered. */
  }
}

/* A pointer (or arrow-key) drag on one edge. The callback decides what the
   number means: a sidebar width, a grid column width, and so on. */
function bindResizeHandle(handle, options) {
  if (!handle) return;
  // A handle on the right edge of a panel grows it when dragged right; a
  // handle on the left edge of a right-hand panel grows it when dragged left.
  const direction = options.invert ? -1 : 1;
  let drag = null;
  const clamp = (value) => Math.round(Math.max(options.min(),
    Math.min(options.max(), value)));
  const magnet = (value) => {
    if (!options.defaultWidth) return value;
    const target = options.defaultWidth();
    return Math.abs(value - target) <= RESIZE_MAGNET ? target : value;
  };
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag = { x: event.clientX, width: options.read() };
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("active");
    document.body.classList.add("is-resizing");
    if (options.bodyClass) document.body.classList.add(options.bodyClass);
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag) return;
    options.write(clamp(magnet(
      drag.width + direction * (event.clientX - drag.x))), false);
  });
  const finish = (event) => {
    if (!drag) return;
    drag = null;
    try {
      handle.releasePointerCapture(event.pointerId);
    } catch (_) {
      /* The pointer may already be gone. */
    }
    handle.classList.remove("active");
    document.body.classList.remove("is-resizing");
    if (options.bodyClass) document.body.classList.remove(options.bodyClass);
    options.write(clamp(options.read()), true);
  };
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
  handle.addEventListener("keydown", (event) => {
    let value = options.read();
    if (event.key === "ArrowLeft") value -= 16 * direction;
    else if (event.key === "ArrowRight") value += 16 * direction;
    else if (event.key === "Home") value = options.min();
    else if (event.key === "End") value = options.max();
    else return;
    event.preventDefault();
    options.write(clamp(value), true);
  });
  handle.addEventListener("dblclick", () => {
    options.write(clamp(options.defaultWidth
      ? options.defaultWidth() : options.read()), true);
  });
}

function initSideResize() {
  const handle = $("#side-resizer");
  const side = $(".side");
  if (!handle || !side) return;
  bindResizeHandle(handle, {
    bodyClass: "side-resizing",
    min: () => SIDE_MIN_WIDTH,
    max: () => sideWidthBounds().max,
    defaultWidth: () => SIDE_DEFAULT_WIDTH,
    read: () => side.getBoundingClientRect().width || SIDE_MIN_WIDTH,
    write: (width, persist) => {
      const value = applySideWidth(width);
      if (persist) changeSideWidth(value);
    },
  });
}

function initPanelResizers() {
  document.querySelectorAll("[data-panel-resize]").forEach((handle) => {
    const name = handle.dataset.panelResize;
    const config = PANEL_RESIZE[name];
    if (!config) return;
    loadPanelWidth(name);
    bindResizeHandle(handle, {
      // The handle sits on the panel's left edge, so dragging left must
      // widen it instead of narrowing it.
      invert: true,
      min: () => config.min,
      max: () => config.max,
      defaultWidth: () => config.fallback,
      read: () => readPanelWidth(name),
      write: (width, persist) => {
        const value = applyPanelWidth(name, width);
        if (persist) savePanelWidth(name, value);
      },
    });
  });
}

/* Builds stay in the left rail by default. "profiles" moves the whole builds
   rail into the Profiles tab, leaving the sidebar for navigation only. */
function applyBuildsPosition(position) {
  const next = BUILDS_POSITIONS.includes(position) ? position : "side";
  if (next === activeBuildsPosition) return;
  activeBuildsPosition = next;
  const rail = $("#builds-rail");
  const side = $(".side");
  const sideFoot = $("#side-foot");
  const layout = $("#screen-profiles .profiles-layout");
  const inProfiles = next === "profiles";
  document.body.classList.toggle("builds-in-profiles", inProfiles);
  if (rail) {
    rail.classList.toggle("rail-wide", inProfiles);
    if (inProfiles && layout) {
      layout.insertBefore(rail, layout.firstChild);
    } else if (side) {
      side.insertBefore(rail, sideFoot || null);
    }
  }
  if (typeof hideProfileTip === "function") hideProfileTip();
  if (typeof hideProfileMenu === "function") hideProfileMenu();
  if (typeof syncRailSegments === "function") syncRailSegments();
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") updateAllSegFills(true);
    if (typeof updateAllSegHovers === "function") updateAllSegHovers();
    if (typeof syncRailSegments === "function") syncRailSegments();
  });
}

/* The selected build's card sits on the right side of the Profiles screen by
   default ("right"); "top" puts the wide header back above the tabs. */
function applyHeaderPosition(position) {
  const next = HEADER_POSITIONS.includes(position) ? position : "right";
  if (next === activeHeaderPosition) return;
  activeHeaderPosition = next;
  const head = $("#detail-head");
  const aside = $("#build-side");
  const detail = $("#profile-detail");
  if (!head || !aside || !detail) return;
  const onRight = next === "right";
  document.body.classList.toggle("header-in-right", onRight);
  const menu = $("#build-more-menu");
  const del = $("#btn-side-delete");
  const actions = head.querySelector(".side-head-actions");
  if (typeof closeBuildMore === "function") closeBuildMore();
  if (onRight) {
    aside.appendChild(head);
    aside.hidden = false;
    // Delete lives in the "more" dropdown beside Play on the card.
    if (menu && del) menu.appendChild(del);
  } else {
    // Top header keeps Delete hidden.
    if (actions && del) actions.appendChild(del);
    detail.insertBefore(head, detail.firstChild);
    aside.hidden = true;
  }
  if (typeof syncBuildSide === "function") syncBuildSide();
  if (typeof syncRailSegments === "function") syncRailSegments();
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") updateAllSegFills(true);
    if (typeof updateAllSegHovers === "function") updateAllSegHovers();
    if (typeof syncRailSegments === "function") syncRailSegments();
  });
}

/* Rail tooltips stay on screen while the pointer travels between two icons:
   the hide is deferred just long enough for the next icon to take over, so
   the tip slides to the new row instead of blinking out and back in. */
let railTipHideTimer = 0;

function hideRailTipSoon() {
  clearTimeout(railTipHideTimer);
  railTipHideTimer = setTimeout(hideProfileTip, 90);
}

function railTipHidden(el) {
  return !!el.closest(".side")
    && !document.body.classList.contains("side-expanded")
    && !el.closest(".rail-wide");
}

function bindRailTip(el, textFn) {
  if (!el || el.dataset.railTipBound) return;
  el.dataset.railTipBound = "1";
  const show = () => {
    clearTimeout(railTipHideTimer);
    if (!railTipHidden(el)) return;
    const text = (textFn() || "").trim();
    if (text) showProfileTip(el, text);
  };
  el.addEventListener("mouseenter", show);
  el.addEventListener("mouseleave", hideRailTipSoon);
  el.addEventListener("focus", show);
  el.addEventListener("blur", hideRailTipSoon);
}

/* Main tabs sit in the builds rail on the left by default. "top" moves them
   back into the top bar; "left" also pins the account/profile buttons to the
   bottom of the rail. */
function applyNavPosition(position) {
  const next = NAV_POSITIONS.includes(position) ? position : "left";
  if (next === activeNavPosition) return;
  activeNavPosition = next;
  const tabs = $("#tabs");
  const sideNav = $("#side-nav");
  const sideFoot = $("#side-foot");
  const settingsTab = $('.tab[data-screen="settings"]');
  if (!tabs || !sideNav || !sideFoot) return;
  const mainTabs = NAV_TAB_SCREENS.map(
    (name) => document.querySelector(`.tab[data-screen="${name}"]`))
    .filter(Boolean);
  const skinTab = $(".tab.skin-tab");
  const siteTab = $("#btn-site-profile");
  document.body.classList.toggle("nav-left", next === "left");
  if (next === "left") {
    for (const tab of mainTabs) {
      // Settings always lives in the rail footer, under the account icon.
      if (tab.dataset.screen === "settings") continue;
      const label = tab.querySelector(":scope > span:not([class])");
      const text = (label ? label.textContent : "").trim();
      if (text) tab.setAttribute("aria-label", text);
      // In the collapsed rail the name is hidden, so it appears on hover in
      // the same floating tip the build cards use.
      bindRailTip(tab, () => {
        const span = tab.querySelector(":scope > span:not([class])");
        return span ? span.textContent : "";
      });
      sideNav.appendChild(tab);
    }
    // Account avatar is the very last item in the rail.
    if (siteTab) sideFoot.appendChild(siteTab);
    if (skinTab) sideFoot.appendChild(skinTab);
  } else {
    for (const tab of mainTabs) {
      if (tab.dataset.screen === "settings") continue;
      tab.removeAttribute("title");
      tab.removeAttribute("aria-label");
      delete tab.dataset.tip;
      tabs.appendChild(tab);
    }
    if (skinTab) tabs.appendChild(skinTab);
    if (siteTab) tabs.appendChild(siteTab);
  }
  // The Settings shortcut is never a top-bar tab: it sits in the rail footer,
  // above the account avatar, in either tab position.
  if (settingsTab) {
    const settingsLabel = settingsTab.querySelector(
      ":scope > span:not([class])");
    const settingsText = (settingsLabel
      ? settingsLabel.textContent : "Settings").trim() || "Settings";
    settingsTab.setAttribute("aria-label", settingsText);
    bindRailTip(settingsTab, () => settingsText);
    sideFoot.insertBefore(settingsTab, sideFoot.firstChild);
  }
  // The segmented pill leaves a stray fill inside an otherwise empty group, so
  // hide the top-bar tabs container when it holds no buttons.
  tabs.classList.toggle("is-empty", !tabs.querySelector(".tab"));
  // The bottom-of-rail buttons and New build are icon-only when collapsed,
  // so they get the same hover tip.
  bindRailTip(skinTab, () => {
    const name = $("#side-account-name");
    return name ? name.textContent : "";
  });
  bindRailTip(siteTab,
    () => siteTab.dataset.tip || siteTab.getAttribute("title")
      || siteTab.getAttribute("aria-label"));
  const newBuild = $("#btn-new-profile");
  bindRailTip(newBuild, () => {
    const label = newBuild.querySelector(".side-label");
    return label ? label.textContent : "";
  });
  // The active pill jumps with its tab; measure both bars right away so the
  // old bar does not keep a stray fill for a frame.
  if (typeof updateAllSegFills === "function") updateAllSegFills(true);
  if (typeof syncRailSegments === "function") syncRailSegments();
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") updateAllSegFills(true);
    if (typeof updateAllSegHovers === "function") updateAllSegHovers();
    if (typeof syncRailSegments === "function") syncRailSegments();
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
  if (typeof applyHomePick === "function") applyHomePick(S.home_pick);
  applyTheme(S.theme);
  applyMode(S.color_mode);
  applyDesign(S.design);
  applyWinter(S.snow !== false);
  applyBrandHidden(S.hide_brand === true);
  applyNavPosition(S.nav_position);
  // While the rail edge is being dragged, a state poll must not fight the
  // pointer for the width.
  if (!document.body.classList.contains("side-resizing")) {
    const savedWidth = Number(S.side_width);
    applySideWidth(Number.isFinite(savedWidth) && savedWidth > 0
      ? savedWidth
      : (S.side_expanded ? SIDE_DEFAULT_WIDTH : SIDE_MIN_WIDTH),
    { sync: false });
  }
  applyBuildsPosition(S.builds_position);
  applyHeaderPosition(S.header_position);
  applyLanguage(S.language);
  if (typeof applyPet === "function") applyPet(S.pet);
  if (typeof applyPetSpotState === "function") applyPetSpotState(S.pet_spot);
  if (typeof syncSideAccount === "function") syncSideAccount();
  if (editSlug && (!S.instance || S.instance.slug !== editSlug)) {
    resetCreateMode();
  }
  renderProfiles();
  renderTabs();
  updateScreenHeads();
  // The Versions pane belongs to the selected build; rebuild it when the
  // selection changes (for example after a restore or a build card click).
  if (detail.pane === "versions" && typeof loadBuildVersions === "function") {
    loadBuildVersions(true);
  }
  // Only rebuild Settings DOM when the Settings screen is active, otherwise
  // the signature-caching inside fillSettings will skip redundant work later.
  if (screen === "settings") fillSettings();
  // Switching accounts while the Skins page is open must reload its preview.
  if (screen === "skins" && typeof loadSkin === "function") loadSkin();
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
  const templateModsTarget = screen === "mods"
    && typeof modsTemplate !== "undefined" && modsTemplate && modsTemplate.id;
  if (!S.instance && ["mods", "loaders"].includes(screen) && !templateModsTarget) {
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
  if (typeof closeSkinEditModal === "function") closeSkinEditModal();

  /* Accounts now live in Settings → Accounts; old callers still ask for the
     "account" screen (for example a skin handed over by the Nexi site). */
  let openAccount = false;
  if (name === "account") {
    name = "settings";
    openAccount = true;
  }
  const templateModsTarget = name === "mods"
    && typeof modsTemplate !== "undefined" && modsTemplate && modsTemplate.id;
  if (["mods", "loaders"].includes(name) && !S.instance && !templateModsTarget) {
    setStatus("Create or select a profile first.");
    name = "profiles";
  }
  /* The Modpacks page and the mods browser share one layout but keep their
     own content kind, so normalise the kind before rendering. */
  if (name === "modpacks") {
    if (typeof modsTemplate !== "undefined") modsTemplate = null;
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
  // Remember the visited order only once the name has been normalised
  // (Mods → Profiles, Account → Settings and so on).
  recordScreen(name);
  const sectionName = name === "modpacks" ? "mods" : name;
  $$(".screen").forEach((section) => {
    section.classList.toggle("active", section.id === `screen-${sectionName}`);
  });
  renderTabs();
  if (name !== "settings") stopLogsTimer();
  if (name !== "profiles") stopGameLogsTimer();
  if (name !== "profiles") stopShotsTimer();
  if (name !== "skins") stopSkinView();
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
  } else if (name === "skins") {
    // The preview needs a measured canvas, so let the screen transition
    // finish before the model is redrawn and spun up.
    if (typeof loadSkin === "function") loadSkin();
    setTimeout(() => {
      if (typeof kickSkinView === "function") kickSkinView();
    }, 200);
  } else if (name === "settings") {
    fillSettings();
    // Logs and network data load after the transition.
    setTimeout(() => {
      openLogs();
      openNetwork();
      if (openAccount) setSettingsTab("account", true);
    }, 200);
  }
  requestAnimationFrame(() => {
    updateAllSegFills();
    resetSegHovers();
  });
}

function renderTabs() {
  $$(".tab[data-screen]").forEach((tab) => {
    const name = tab.dataset.screen;
    // The account head doubles as the shortcut to Settings → Accounts, so it
    // stays lit while that pane is open.
    const accountShortcut = name === "account" && screen === "settings"
      && typeof settingsTab !== "undefined" && settingsTab === "account";
    tab.classList.toggle("active", name === screen || accountShortcut);
    // Every tab stays reachable; screens explain what is missing themselves.
    tab.disabled = false;
  });
  const siteTab = $("#btn-site-profile");
  if (siteTab) siteTab.classList.toggle("active", screen === "site");
  updateSegFill($("#tabs"));
  updateSegFill($("#side-nav"));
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
    ? ` · ${mods.loader === "any"
      ? "any loader" : (LOADER_LABELS[mods.loader] || mods.loader)}`
    : "";
  const tplTarget = typeof modsTemplateTarget === "function"
    ? modsTemplateTarget() : null;
  const backTemplate = $("#btn-mods-back-template");
  if (backTemplate) backTemplate.classList.toggle("hidden", !tplTarget);
  if (tplTarget) {
    $("#mods-sub").textContent =
      `${source} · ${meta.plural} · ${target}${loaderPart} · template ${tplTarget.name || "Template"}`;
    if (!S.instance) {
      $("#loaders-sub").textContent = "Select a profile to install a loader.";
    }
    return;
  }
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
