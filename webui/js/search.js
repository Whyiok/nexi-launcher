"use strict";

/* Quick search over everything the launcher already knows: builds, installed
   mods of the selected build, Minecraft versions, screens and settings.
   The catalog is rebuilt from the live state each time the field changes, so
   it never needs its own cache to invalidate. */

const searchPalette = {
  items: [], active: -1, lastFocus: null, origin: null,
  closing: false, hideTimer: 0, openTimer: 0, staggerTimer: 0,
};

function searchIsOpen() {
  const overlay = $("#search-overlay");
  return !!overlay && !overlay.classList.contains("hidden")
    && !searchPalette.closing;
}

function searchReducedMotion() {
  return !!(window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

/* Position the card over its morph origin: the top-bar search pill grows into
   the palette and shrinks back into it on close. Falls back to a centred
   pop when the bar is not on screen (very narrow window, hidden top bar). */
function setSearchMorphVars(card, cardRect, srcRect) {
  if (!card || !card.style || !cardRect.width || !cardRect.height) return;
  let x, y, w, h, radius;
  if (srcRect && srcRect.width > 8 && srcRect.height > 8) {
    x = srcRect.left - cardRect.left;
    y = srcRect.top - cardRect.top;
    w = srcRect.width / cardRect.width;
    h = srcRect.height / cardRect.height;
    radius = Math.min(14, srcRect.height / 2) + "px";
  } else {
    w = 0.86;
    h = 0.86;
    x = cardRect.width * (1 - w) / 2;
    y = -22;
    radius = "16px";
  }
  card.style.setProperty("--morph-x", `${x.toFixed(2)}px`);
  card.style.setProperty("--morph-y", `${y.toFixed(2)}px`);
  card.style.setProperty("--morph-w", w.toFixed(4));
  card.style.setProperty("--morph-h", h.toFixed(4));
  card.style.setProperty("--morph-r", radius);
}

function finishSearchClose(overlay) {
  overlay = overlay || $("#search-overlay");
  window.clearTimeout(searchPalette.hideTimer);
  searchPalette.hideTimer = 0;
  if (overlay) {
    overlay.classList.add("hidden");
    overlay.classList.remove("closing", "opening", "preparing", "search-stagger");
  }
  if (searchPalette.origin && searchPalette.origin.classList) {
    searchPalette.origin.classList.remove("search-morph-source");
  }
  searchPalette.origin = null;
  searchPalette.closing = false;
  const last = searchPalette.lastFocus;
  searchPalette.lastFocus = null;
  if (last && typeof last.focus === "function" && last.isConnected) {
    last.focus({ preventScroll: true });
  }
}

function openSearch(query = "", origin = null) {
  const overlay = $("#search-overlay");
  if (!overlay) return;
  if (searchPalette.closing) {
    window.clearTimeout(searchPalette.hideTimer);
    searchPalette.hideTimer = 0;
    overlay.classList.remove("closing");
    searchPalette.closing = false;
  } else if (searchIsOpen()) {
    return;
  }
  const input = $("#search-input");
  const card = overlay.querySelector(".search-card");
  const source = origin && origin.getBoundingClientRect
    ? origin : document.querySelector("#topbar-search");
  searchPalette.lastFocus = document.activeElement;
  window.clearTimeout(searchPalette.openTimer);
  window.clearTimeout(searchPalette.staggerTimer);
  commandModsCache.key = "";
  commandModsCache.list = null;
  commandModsCache.loading = false;
  commandModsCache.error = "";
  if (searchPalette.origin && searchPalette.origin !== source
      && searchPalette.origin.classList) {
    searchPalette.origin.classList.remove("search-morph-source");
  }
  searchPalette.origin = source || null;
  const reduced = searchReducedMotion();
  overlay.classList.remove("hidden", "closing", "opening", "preparing",
    "search-stagger");
  if (!reduced) overlay.classList.add("preparing");
  input.value = query;
  searchPalette.items = [];
  searchPalette.active = -1;
  renderSearchResults(query);
  if (!reduced && card) {
    // The card was laid out while hidden by "preparing": measure both boxes
    // without flashing, then hand the morph to CSS.
    const cardRect = card.getBoundingClientRect();
    const srcRect = source && source.isConnected && source.getClientRects().length
      ? source.getBoundingClientRect() : null;
    if (srcRect && srcRect.width > 8 && srcRect.height > 8) {
      source.classList.add("search-morph-source");
    }
    setSearchMorphVars(card, cardRect, srcRect);
    void card.offsetWidth;
    overlay.classList.remove("preparing");
    overlay.classList.add("opening", "search-stagger");
    searchPalette.openTimer = window.setTimeout(() => {
      overlay.classList.remove("opening");
    }, 820);
    searchPalette.staggerTimer = window.setTimeout(() => {
      overlay.classList.remove("search-stagger");
    }, 900);
  }
  window.setTimeout(() => {
    if (!searchIsOpen()) return;
    input.focus({ preventScroll: true });
    if (query) input.setSelectionRange(query.length, query.length);
    else input.select();
  }, reduced ? 0 : 120);
  // Installed mods and versions are cheap to load but may not be in memory
  // yet; refresh the list once they arrive.
  if (S.instance && (!detail.contents
      || detail.slug !== (S.instance && S.instance.slug))) {
    loadProfileContents().then(() => {
      if (searchIsOpen()) renderSearchResults($("#search-input").value);
    }).catch(() => {});
  }
  if (!versions.loaded && !versions.loading) {
    loadVersions(false);
    window.setTimeout(() => {
      if (searchIsOpen()) renderSearchResults($("#search-input").value);
    }, 1200);
  }
}

function closeSearch() {
  const overlay = $("#search-overlay");
  if (!overlay || !searchIsOpen()) return;
  searchPalette.items = [];
  searchPalette.active = -1;
  window.clearTimeout(searchPalette.openTimer);
  window.clearTimeout(searchPalette.staggerTimer);
  const card = overlay.querySelector(".search-card");
  const source = searchPalette.origin;
  if (searchReducedMotion() || !card) {
    finishSearchClose(overlay);
    return;
  }
  searchPalette.closing = true;
  overlay.classList.remove("opening", "preparing", "search-stagger");
  // Measure the resting card, then collapse it back over the search bar.
  void card.offsetWidth;
  const cardRect = card.getBoundingClientRect();
  const srcRect = source && source.isConnected && source.getClientRects().length
    ? source.getBoundingClientRect() : null;
  setSearchMorphVars(card, cardRect, srcRect);
  overlay.classList.add("closing");
  // animationend is not reliable on a hidden ancestor / reduced GPUs; the
  // timer is the contract for completing the close.
  searchPalette.hideTimer = window.setTimeout(() => {
    finishSearchClose(overlay);
  }, 330);
}

function searchCatalog() {
  const items = [];
  const add = (item) => items.push(item);

  for (const inst of S.instances || []) {
    const loader = inst.loader === "any"
      ? "vanilla" : (LOADER_LABELS[inst.loader] || inst.loader);
    add({
      kind: "Builds",
      title: inst.name,
      sub: `Minecraft ${inst.base} · ${loader}`,
      icon: "i-world",
      images: inst.icon ? [inst.icon] : [],
      priority: 0,
      run: async () => {
        setScreen("profiles");
        await selectInstance(inst.slug);
      },
    });
  }

  const actions = [
    ["New profile", "Create another isolated build", "i-plus", () => {
      resetCreateMode();
      setScreen("create");
    }],
    ["Import modpack", "Open a .mrpack or .zip archive", "i-import",
      () => importModpack()],
    ["Browse mods", "Search Modrinth for this build", "i-mods",
      () => openBrowser("mod")],
  ];
  if (S.instance) {
    actions.push(
      ["Back up worlds", "Save a copy of this build's worlds", "i-archive",
        () => backupWorlds()],
      ["Optimize this build", "Review performance mods, settings and flags",
        "i-spark", () => optimizeProfile()],
      ["Export profile", "Save this build as a modpack or Prism instance",
        "i-archive", () => openExportModal()],
    );
  }
  for (const [title, sub, icon, run] of actions) {
    add({ kind: "Actions", title, sub, icon, priority: 1, run });
  }

  const screens = [
    ["Home", "Worlds, servers and the Play button", "home", "i-home"],
    ["Profiles", "Builds, mods, worlds and backups", "profiles", "i-builds"],
    ["Skins", "Your skin, capes and the skin library", "skins", "i-skin"],
    ["Settings", "Java, appearance, network and logs", "settings", "i-gear"],
  ];
  for (const [title, sub, target, icon] of screens) {
    add({
      kind: "Screens",
      title,
      sub,
      icon,
      priority: 2,
      run: () => setScreen(target),
    });
  }

  const tabs = [
    ["Accounts", "account", "i-profile"],
    ["Skins", "skin", "i-skin"],
    ["Game settings", "game", "i-play"],
    ["Appearance settings", "appearance", "i-palette"],
    ["Network settings", "network", "i-network"],
    ["Logs", "logs", "i-logs"],
    ["Launcher settings", "launcher", "i-gear"],
    ["Plugins", "plugins", "i-layers"],
  ];
  for (const [title, tab, icon] of tabs) {
    add({
      kind: "Settings",
      title,
      sub: "Open this Settings tab",
      icon,
      priority: 2,
      run: () => {
        setScreen("settings");
        setSettingsTab(tab);
      },
    });
  }

  const contents = detail.contents;
  if (contents && S.instance && detail.slug === S.instance.slug
      && Array.isArray(contents.mods)) {
    for (const mod of contents.mods) {
      add({
        kind: "Installed mods",
        title: mod.title || mod.filename,
        sub: [mod.version, mod.enabled === false ? "disabled" : ""]
          .filter(Boolean).join(" · ") || mod.filename,
        icon: "i-mods",
        letter: profileLetter(mod.title || mod.filename),
        images: [mod.icon_url, mod.icon].filter(Boolean),
        priority: 3,
        run: () => openSearchMod(mod),
      });
    }
  }

  if (versions.loaded) {
    for (const version of versions.all || []) {
      add({
        kind: "Minecraft versions",
        title: `Minecraft ${version.id}`,
        sub: version.type === "release" ? "Release"
          : (version.type || "version"),
        icon: "i-layers",
        priority: 4,
        run: () => {
          resetCreateMode();
          versions.selected = version.id;
          setScreen("create");
        },
      });
    }
  }
  return items;
}

function searchScore(item, query) {
  if (!query) return item.priority ?? 3;
  const title = String(item.title || "").toLowerCase();
  if (title === query) return 0;
  if (title.startsWith(query)) return 1;
  if (title.includes(query)) return 2;
  if (String(item.sub || "").toLowerCase().includes(query)) return 3;
  if (String(item.kind || "").toLowerCase().includes(query)) return 4;
  return 99;
}

const SEARCH_GROUP_ICONS = {
  "Builds": "i-builds",
  "Actions": "i-spark",
  "Screens": "i-home",
  "Settings": "i-gear",
  "Installed mods": "i-mods",
  "Minecraft versions": "i-layers",
  "Commands": "i-gear",
  "Update mod": "i-refresh",
  "Run": "i-play",
  "Themes": "i-palette",
};

/* Builds show their own profile icon and mods their Modrinth/jar artwork;
   everything else keeps its category glyph. The glyph stays underneath as a
   fallback while the image loads or if it fails. */
function searchItemIcon(item) {
  const badge = elem("span", "search-item-icon");
  if (item.letter) {
    badge.appendChild(elem("span", "search-item-letter", item.letter));
  } else {
    badge.appendChild(iconNode(item.icon || "i-search"));
  }
  const sources = (item.images || []).filter(Boolean);
  if (!sources.length) return badge;
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  img.loading = "lazy";
  img.className = "search-item-img";
  let index = 0;
  img.addEventListener("error", () => {
    index += 1;
    if (index < sources.length) img.src = sources[index];
    else img.remove();
  });
  img.addEventListener("load", () => badge.classList.add("has-photo"));
  img.src = sources[0];
  badge.appendChild(img);
  return badge;
}

function searchKindSlug(kind) {
  return String(kind || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/* ------------------------------------------------------------- commands */

const UPDATE_FLAG_DEFS = {
  build: {
    names: ["--build", "-b"], flag: "--build", label: "--build <name>",
    hint: "Target build", takesValue: true,
  },
};

const CREATE_FLAG_DEFS = {
  version: {
    names: ["--version", "-v"], flag: "--version", label: "--version <mc>",
    hint: "Minecraft version", takesValue: true,
  },
  loader: {
    names: ["--loader", "-l"], flag: "--loader", label: "--loader <name>",
    hint: "Mod loader", takesValue: true,
  },
};

const SEARCH_SETTINGS_TABS = [
  ["Accounts", "account", "i-profile"],
  ["Game settings", "game", "i-play"],
  ["Appearance settings", "appearance", "i-palette"],
  ["Network settings", "network", "i-network"],
  ["Logs", "logs", "i-logs"],
  ["Plugins", "plugins", "i-layers"],
  ["Launcher settings", "launcher", "i-gear"],
];

const commandModsCache = {
  key: "", list: null, loading: false, error: "",
};

function tokenizeCommand(text) {
  const tokens = [];
  let cur = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\" && i + 1 < text.length && text[i + 1] === quote) {
        i += 1;
        cur += text[i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        tokens.push(cur);
        cur = "";
        started = false;
      }
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) tokens.push(cur);
  return { tokens, openQuote: !!quote };
}

function commandQuote(token) {
  const text = String(token);
  if (!text) return '""';
  if (/[\s"']/.test(text)) {
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return text;
}

function commandText(parts, endSpace = false) {
  const text = "/" + parts.map(commandQuote).join(" ");
  return endSpace ? `${text} ` : text;
}

function completeSearchCommand(text) {
  const input = $("#search-input");
  if (!input) return;
  input.value = text;
  input.focus({ preventScroll: true });
  input.setSelectionRange(text.length, text.length);
  renderSearchResults(text);
}

function commandNoteItem(title, sub) {
  return { kind: "Commands", title, sub, icon: "i-search", noAction: true };
}

function commandRunItem(title, sub, icon, run, extra = {}) {
  return Object.assign({ kind: "Run", title, sub, icon, run }, extra);
}

function commandFillItem(title, sub, icon, fill) {
  return {
    kind: "Commands",
    title,
    sub,
    icon,
    keepOpen: true,
    complete: fill,
    run: () => completeSearchCommand(fill),
  };
}

function searchCommandSuggestionItem(def) {
  return commandFillItem(
    `/${def.name}${def.args ? ` ${def.args}` : ""}`,
    def.summary,
    def.icon,
    `/${def.name} `,
  );
}

function parseCommandFlags(tokens, defs, trailing) {
  const values = {};
  const rest = [];
  const pending = [];
  let typing = null;
  const names = [];
  for (const key of Object.keys(defs)) {
    for (const name of defs[key].names) names.push({ key, name });
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    let matched = null;
    let inline = null;
    for (const entry of names) {
      if (lower === entry.name) {
        matched = entry;
        break;
      }
      if (lower.startsWith(`${entry.name}=`)) {
        matched = entry;
        inline = token.slice(entry.name.length + 1);
        break;
      }
    }
    if (!matched) {
      const isLast = i === tokens.length - 1;
      if (isLast && !trailing && lower.startsWith("-")
          && lower !== "-" && lower !== "--" && !lower.includes("=")) {
        const options = names.filter((entry) => entry.name.startsWith(lower));
        if (options.length) {
          typing = {
            token,
            keys: [...new Set(options.map((entry) => entry.key))],
          };
          continue;
        }
      }
      rest.push(token);
      continue;
    }
    const def = defs[matched.key];
    if (!def.takesValue) {
      values[matched.key] = true;
      continue;
    }
    if (inline !== null) {
      values[matched.key] = inline;
    } else if (i + 1 < tokens.length) {
      values[matched.key] = tokens[i + 1];
      i += 1;
    } else {
      pending.push(matched.key);
    }
  }
  return { values, rest, pending, typing };
}

function commandFlagHintItems(commandParts, defs, typing) {
  const base = commandParts.slice(0, -1);
  return typing.keys.map((key) => {
    const def = defs[key];
    const fill = commandText([...base, def.flag], true);
    return commandFillItem(def.label, def.hint, "i-gear", fill);
  });
}

function commandFlagValueText(commandName, args, defs, key, value) {
  const def = defs[key];
  const names = def.names.map((name) => name.toLowerCase());
  const out = [];
  let replaced = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    const lower = token.toLowerCase();
    if (names.includes(lower)) {
      if (i + 1 < args.length) i += 1;
      out.push(def.flag, String(value));
      replaced = true;
      continue;
    }
    if (names.some((name) => lower.startsWith(`${name}=`))) {
      out.push(def.flag, String(value));
      replaced = true;
      continue;
    }
    out.push(token);
  }
  if (!replaced) out.push(def.flag, String(value));
  return commandText([commandName, ...out], true);
}

/* ---------------------------------------------------------- build helpers */

function commandBuilds() {
  return Array.isArray(S.instances) ? S.instances : [];
}

function selectedBuild() {
  if (!S.instance) return null;
  const slug = S.instance.slug;
  return commandBuilds().find((build) => build.slug === slug) || S.instance;
}

function buildMeta(build) {
  const mc = build.base || "";
  const raw = build.loader || "any";
  const loader = raw === "any"
    ? "Vanilla"
    : ((typeof LOADER_LABELS !== "undefined" && LOADER_LABELS[raw]) || raw);
  return `Minecraft ${mc || "?"} · ${loader}`;
}

function findBuildMatches(query) {
  const q = String(query || "").trim().toLowerCase();
  const list = commandBuilds();
  if (!q) return { list, exact: null };
  const exact = list.find((build) => (build.slug || "").toLowerCase() === q
    || (build.name || "").toLowerCase() === q);
  if (exact) return { list: [exact], exact };
  const starts = list.filter((build) => (build.slug || "").toLowerCase().startsWith(q)
    || (build.name || "").toLowerCase().startsWith(q));
  if (starts.length) {
    return { list: starts, exact: starts.length === 1 ? starts[0] : null };
  }
  const terms = q.split(/\s+/).filter(Boolean);
  const partial = list.filter((build) => {
    const hay = `${build.name || ""} ${build.slug || ""}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
  return { list: partial, exact: partial.length === 1 ? partial[0] : null };
}

function buildFillItems(args, defs, key, commandName) {
  const builds = commandBuilds();
  if (!builds.length) {
    return [commandNoteItem("No builds yet", "Create one with /create build <name>.")];
  }
  return builds.map((build) => {
    const value = build.name || build.slug;
    const fill = commandFlagValueText(commandName, args, defs, key, value);
    return {
      kind: "Builds",
      title: value,
      sub: `Use as target build · ${buildMeta(build)}`,
      icon: "i-world",
      images: build.icon ? [build.icon] : [],
      keepOpen: true,
      complete: fill,
      run: () => completeSearchCommand(fill),
    };
  });
}

function buildRunItem(build, action, run) {
  return {
    kind: "Run",
    title: `${action} in ${build.name || build.slug}`,
    sub: buildMeta(build),
    icon: "i-world",
    images: build.icon ? [build.icon] : [],
    run,
  };
}

function buildListItems(builds, action, runFor, kind = "Builds") {
  return builds.map((build) => ({
    kind,
    title: build.name || build.slug,
    sub: `${action} · ${buildMeta(build)}`,
    icon: "i-world",
    images: build.icon ? [build.icon] : [],
    selected: S.instance && S.instance.slug === build.slug,
    complete: runFor.complete ? runFor.complete(build) : null,
    run: () => runFor.run(build),
  }));
}

function normalizeLoaderToken(token) {
  const key = String(token || "").trim().toLowerCase();
  if (!key) return "";
  if (key === "vanilla" || key === "none") return "Vanilla";
  if (key === "fabric") return "Fabric";
  if (key === "quilt") return "Quilt";
  if (key === "forge") return "Forge";
  if (key === "neoforge" || key === "neo-forge" || key === "neo") {
    return "NeoForge";
  }
  return "";
}

function commandLoaderOptions() {
  const keys = (typeof LOADER_KEYS !== "undefined" && LOADER_KEYS)
    ? Object.keys(LOADER_KEYS) : ["Fabric", "Quilt", "Forge", "NeoForge"];
  const options = [{ token: "vanilla", label: "Vanilla" }];
  for (const label of keys) {
    if (!label || label === "Vanilla") continue;
    options.push({ token: label.toLowerCase(), label });
  }
  return options;
}

function commandReleaseVersions(limit = 14) {
  if (typeof versions === "undefined" || !versions || !versions.loaded) return [];
  const releases = (versions.all || []).filter((entry) => entry && entry.type === "release");
  return releases.slice(0, limit);
}

/* ----------------------------------------------------------- mod helpers */

function commandModsFor(slug) {
  if (commandModsCache.key === slug) {
    if (commandModsCache.loading) return { loading: true };
    if (commandModsCache.error) return { error: commandModsCache.error };
    if (commandModsCache.list) return { list: commandModsCache.list };
  }
  return { loading: true };
}

function requestCommandBuildMods(slug) {
  if (commandModsCache.key === slug && commandModsCache.loading) return;
  commandModsCache.key = slug;
  commandModsCache.list = null;
  commandModsCache.error = "";
  commandModsCache.loading = true;
  call("profile_contents", slug).then((result) => {
    if (commandModsCache.key !== slug) return;
    commandModsCache.loading = false;
    if (result && result.ok) {
      commandModsCache.list = Array.isArray(result.mods) ? result.mods : [];
    } else {
      commandModsCache.error = (result && result.error) || "Could not load installed mods.";
    }
  }, (error) => {
    if (commandModsCache.key !== slug) return;
    commandModsCache.loading = false;
    commandModsCache.error = String((error && error.message) || error);
  }).then(() => {
    if (!searchIsOpen()) return;
    const input = $("#search-input");
    if (input && input.value.trimStart().startsWith("/")) {
      renderSearchResults(input.value);
    }
  });
}

function modMatchesTerms(mod, terms) {
  if (!terms.length) return true;
  const hay = [mod.title, mod.filename, mod.slug, mod.mod_id, mod.project_id]
    .filter(Boolean).join(" ").toLowerCase();
  return terms.every((term) => hay.includes(term));
}

function modMatchScore(mod, terms) {
  if (!terms.length) return 0;
  const title = String(mod.title || mod.filename || "").toLowerCase();
  if (title === terms.join(" ")) return 0;
  if (title.startsWith(terms[0])) return 1;
  if (terms.every((term) => title.includes(term))) return 2;
  return 3;
}

async function commandRefreshAfterMods(slugs) {
  if (typeof refreshState === "function") {
    try {
      await refreshState();
    } catch (error) {
      // Keep the update result visible even if the state refresh fails.
    }
  }
  if (!S.instance) return;
  const slug = S.instance.slug;
  const list = Array.isArray(slugs) ? slugs : (slugs ? [slugs] : []);
  if (!list.includes(slug)) return;
  if (typeof detail === "undefined" || !detail || detail.slug !== slug) return;
  if (typeof loadProfileContents !== "function") return;
  try {
    await loadProfileContents(true, true);
    if (typeof refreshModUpdates === "function") {
      const pending = refreshModUpdates(slug);
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    }
  } catch (error) {
    // The list is reloaded on the next fetch; nothing else to do here.
  }
}

async function commandUpdateMods(build, mod) {
  if (!build) return;
  const slug = build.slug || "";
  const name = build.name || slug || "build";
  const modName = mod ? (mod.title || mod.filename || "mod") : "";
  setStatus(mod ? `Updating ${modName} in ${name}…` : `Updating mods in ${name}…`);
  const notice = typeof showNotice === "function"
    ? showNotice(mod ? modName : name, {
        title: mod ? "Updating mod…" : "Updating mods…",
        icon: "i-refresh",
        duration: 600000,
      })
    : null;
  if (notice) notice.classList.add("notice-busy");
  let result;
  try {
    if (mod) {
      result = await call("mods_update", mod.project_id || "",
                          build.loader || "any", mod.slug || "", "",
                          mod.source || "modrinth", slug);
    } else {
      result = await call("mods_update_all", build.loader || "any", slug);
    }
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  } finally {
    if (notice && notice.isConnected) notice.remove();
  }
  commandModsCache.key = "";
  if (result && result.ok) {
    const detailText = result.message || "Done.";
    setStatus(detailText);
    if (typeof showNotice === "function") {
      showNotice(mod ? `${modName} — ${detailText}` : `${name}: ${detailText}`, {
        title: mod ? "Mod updated" : "Mods updated",
        icon: "i-refresh",
        duration: 5200,
      });
    }
  } else {
    const message = (result && (result.error || result.message)) || "Update failed.";
    setStatus(message, true);
    if (typeof showNotice === "function") {
      showNotice(message, { title: "Update failed", icon: "i-alert", duration: 6000 });
    }
  }
  await commandRefreshAfterMods(slug);
}

async function commandUpdateAllBuilds(builds) {
  const list = (builds || []).filter((build) => build && build.loader && build.loader !== "any");
  if (!list.length) {
    setStatus("No modded builds to update. Only Fabric, Quilt, Forge or NeoForge builds have mods.", true);
    return;
  }
  const notice = typeof showNotice === "function"
    ? showNotice(`Updating mods in ${list.length} build${list.length === 1 ? "" : "s"}…`, {
        title: "Updating mods", icon: "i-refresh", duration: 1800000,
      })
    : null;
  if (notice) notice.classList.add("notice-busy");
  const summaries = [];
  const touched = [];
  let failed = false;
  let index = 0;
  for (const build of list) {
    index += 1;
    const name = build.name || build.slug;
    setStatus(`Updating mods in ${name} (${index}/${list.length})…`);
    touched.push(build.slug);
    let result;
    try {
      result = await call("mods_update_all", build.loader || "any", build.slug || "");
    } catch (error) {
      result = { ok: false, error: String((error && error.message) || error) };
    }
    commandModsCache.key = "";
    if (result && result.ok) {
      const bits = [];
      if (result.updated) bits.push(`updated ${result.updated}`);
      if (result.skipped) bits.push(`${result.skipped} up to date`);
      if (result.failed) bits.push(`${result.failed} failed`);
      summaries.push(`${name}: ${bits.join(", ") || "done"}`);
      if (result.failed) failed = true;
    } else {
      const message = String((result && (result.error || result.message)) || "failed");
      if (/no tracked mods/i.test(message)) {
        summaries.push(`${name}: no mods`);
      } else {
        summaries.push(`${name}: ${message}`);
        failed = true;
      }
    }
  }
  if (notice && notice.isConnected) notice.remove();
  const text = summaries.join(" · ");
  setStatus(text, failed);
  if (typeof showNotice === "function") {
    showNotice(text, {
      title: failed ? "Mods updated with issues" : "Mods updated",
      icon: failed ? "i-alert" : "i-refresh",
      duration: 9000,
    });
  }
  await commandRefreshAfterMods(touched);
}

/* ------------------------------------------------------------ /update */

function updateSubcommandItem(sub) {
  const info = {
    mods: ["/update mods [build]", "Update every mod in the selected build or a named build", "/update mods "],
    mod: ["/update mod [build] <mod>", "Update one installed mod: build first, then the mod name", "/update mod "],
    all: ["/update all [filter]", "Update mods across every build (optionally matching build filter)", "/update all "],
  }[sub];
  return commandFillItem(info[0], info[1], "i-refresh", info[2]);
}

function updateOverviewItems() {
  const items = [];
  const build = selectedBuild();
  if (build) {
    items.push({
      kind: "Run",
      title: `Update all mods in ${build.name || build.slug}`,
      sub: `Selected build · ${buildMeta(build)}`,
      icon: "i-refresh",
      images: build.icon ? [build.icon] : [],
      run: () => commandUpdateMods(build, null),
    });
  } else {
    items.push(commandNoteItem("No build selected",
      "Pick a build with /update all, or /update mods <build>."));
  }
  items.push(updateSubcommandItem("mods"));
  items.push(updateSubcommandItem("mod"));
  items.push(updateSubcommandItem("all"));
  return items;
}

function updateModsItems(args, trailing) {
  const tokens = args.slice(1);
  const parsed = parseCommandFlags(tokens, UPDATE_FLAG_DEFS, trailing);
  if (parsed.typing) {
    return commandFlagHintItems(["update", ...args], UPDATE_FLAG_DEFS, parsed.typing);
  }
  if (parsed.pending.includes("build")) {
    return buildFillItems(args, UPDATE_FLAG_DEFS, "build", "update");
  }
  const query = (parsed.rest.join(" ") || String(parsed.values.build || "")).trim();
  const all = commandBuilds();
  if (!all.length) {
    return [commandNoteItem("No builds yet", "Create one with /create build <name>.")];
  }
  if (query) {
    const found = findBuildMatches(query);
    if (!found.list.length) {
      return [commandNoteItem(`No build matches “${query}”`, "Type /build to see your builds.")];
    }
    return found.list.map((build) => buildRunItem(build, "Update all mods",
      () => commandUpdateMods(build, null)));
  }
  const items = [];
  const selected = selectedBuild();
  const others = all.filter((build) => !selected || build.slug !== selected.slug);
  if (selected) {
    items.push({
      kind: "Run",
      title: `Update all mods in ${selected.name || selected.slug}`,
      sub: `Selected build · ${buildMeta(selected)}`,
      icon: "i-refresh",
      images: selected.icon ? [selected.icon] : [],
      run: () => commandUpdateMods(selected, null),
    });
  }
  for (const build of others) {
    items.push(buildListItems([build], "Update all mods", {
      run: (target) => commandUpdateMods(target, null),
    })[0]);
  }
  return items;
}

/* `/update mod <build> <mod>` — the build goes first, like the mod name in
   `/update mods <build>`. A leading token that exactly matches a build name
   or slug (or is an unambiguous prefix of one) is consumed as the build;
   everything after it is the mod query. Without a build token the selected
   build is used. */
function findLeadingBuild(tokens) {
  const builds = commandBuilds();
  const lower = tokens.map((token) => String(token).toLowerCase());
  for (let len = lower.length; len >= 1; len -= 1) {
    const candidate = lower.slice(0, len).join(" ");
    const exact = builds.find((build) =>
      String(build.name || "").toLowerCase() === candidate
      || String(build.slug || "").toLowerCase() === candidate);
    if (exact) return { build: exact, used: len };
  }
  if (lower.length >= 2) {
    const found = findBuildMatches(tokens[0]);
    if (found.exact) return { build: found.exact, used: 1 };
  }
  return null;
}

function updateModBuildPickItems(excludeSlug) {
  return commandBuilds()
    .filter((build) => build.slug !== excludeSlug)
    .map((build) => {
      const value = build.name || build.slug;
      const fill = commandText(["update", "mod", value], true);
      return {
        kind: "Builds",
        title: value,
        sub: `Pick a build to update a mod in · ${buildMeta(build)}`,
        icon: "i-world",
        images: build.icon ? [build.icon] : [],
        keepOpen: true,
        complete: fill,
        run: () => completeSearchCommand(fill),
      };
    });
}

function updateModItems(args, trailing) {
  const tokens = args.slice(1);
  const parsed = parseCommandFlags(tokens, UPDATE_FLAG_DEFS, trailing);
  if (parsed.typing) {
    return commandFlagHintItems(["update", ...args], UPDATE_FLAG_DEFS, parsed.typing);
  }
  if (parsed.pending.includes("build")) {
    return buildFillItems(args, UPDATE_FLAG_DEFS, "build", "update");
  }
  let target = null;
  let query = "";
  if (parsed.values.build !== undefined) {
    const raw = String(parsed.values.build || "").trim();
    if (!raw) {
      return buildFillItems(args, UPDATE_FLAG_DEFS, "build", "update");
    }
    const found = findBuildMatches(raw);
    if (!found.list.length) {
      return [commandNoteItem(`No build matches “${raw}”`, "Type /build to see your builds.")];
    }
    if (!found.exact) {
      return found.list.map((build) => {
        const value = build.name || build.slug;
        const fill = commandFlagValueText("update", args, UPDATE_FLAG_DEFS,
                                          "build", value);
        return {
          kind: "Builds",
          title: value,
          sub: `Use as target build · ${buildMeta(build)}`,
          icon: "i-world",
          images: build.icon ? [build.icon] : [],
          keepOpen: true,
          complete: fill,
          run: () => completeSearchCommand(fill),
        };
      });
    }
    target = found.exact;
    query = parsed.rest.join(" ").trim();
  } else {
    const lead = findLeadingBuild(parsed.rest);
    if (lead) {
      target = lead.build;
      query = parsed.rest.slice(lead.used).join(" ").trim();
    } else {
      target = selectedBuild();
      query = parsed.rest.join(" ").trim();
      if (!target) {
        if (!parsed.rest.length) {
          return [commandNoteItem("No build selected",
            "Pick a build first: /update mod <build> <mod>."),
            ...updateModBuildPickItems("")];
        }
        return [commandNoteItem("No build selected",
          "Pick a build: /update mod <build> <mod>. Type /update mod to list builds.")];
      }
    }
  }
  const targetName = target.name || target.slug;
  const selected = selectedBuild();
  const sameAsSelected = !!selected && selected.slug === target.slug;
  const pickItems = !parsed.values.build && !parsed.rest.length
    ? updateModBuildPickItems(target.slug) : [];
  if (!target.loader || target.loader === "any") {
    return [commandNoteItem(`“${targetName}” has no mod loader`,
      "Only Fabric, Quilt, Forge or NeoForge builds have mods.")];
  }
  const mods = commandModsFor(target.slug);
  if (mods.loading) {
    requestCommandBuildMods(target.slug);
    return [commandNoteItem(`Loading mods in ${targetName}…`,
      query ? `Looking for “${query}”` : "One moment"), ...pickItems];
  }
  if (mods.error) {
    return [commandNoteItem(`Could not load mods in ${targetName}`, mods.error), ...pickItems];
  }
  const updatable = mods.list.filter((mod) => mod.project_id || mod.slug);
  if (!updatable.length) {
    return [commandNoteItem(`No updatable mods in ${targetName}`,
      "Only mods linked to Modrinth can be updated."), ...pickItems];
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = updatable.filter((mod) => modMatchesTerms(mod, terms));
  matches.sort((a, b) => modMatchScore(a, terms) - modMatchScore(b, terms)
    || String(a.title || a.filename || "")
      .localeCompare(String(b.title || b.filename || "")));
  if (!matches.length) {
    return [commandNoteItem(`No installed mod matches “${query}” in ${targetName}`,
      `Try fewer words, or /update mods ${targetName}`), ...pickItems];
  }
  const modItems = matches.slice(0, 40).map((mod) => {
    const parts = ["update", "mod"];
    if (!sameAsSelected) parts.push(targetName);
    parts.push(mod.title || mod.filename);
    return {
      kind: "Installed mods",
      title: mod.title || mod.filename,
      sub: `Update in ${targetName}${mod.version ? ` · ${mod.version}` : ""}`,
      icon: "i-mods",
      letter: profileLetter(mod.title || mod.filename),
      images: [mod.icon_url, mod.icon].filter(Boolean),
      complete: commandText(parts, true),
      run: () => commandUpdateMods(target, mod),
    };
  });
  return [...pickItems, ...modItems];
}

function updateAllItems(args) {
  const filter = args.slice(1).join(" ").trim();
  const all = commandBuilds();
  if (!all.length) {
    return [commandNoteItem("No builds yet", "Create one with /create build <name>.")];
  }
  let targets = all;
  if (filter) {
    const terms = filter.toLowerCase().split(/\s+/).filter(Boolean);
    targets = all.filter((build) => {
      const hay = `${build.name || ""} ${build.slug || ""}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
    if (!targets.length) {
      return [commandNoteItem(`No builds match “${filter}”`,
        "Type /build to see your builds.")];
    }
  }
  const modded = targets.filter((build) => build.loader && build.loader !== "any");
  const skipped = targets.length - modded.length;
  const items = [];
  if (!modded.length) {
    items.push(commandNoteItem("No modded builds to update",
      "Only Fabric, Quilt, Forge or NeoForge builds have mods."));
  } else {
    const names = modded.map((build) => build.name || build.slug);
    const title = !filter && targets.length === all.length
      ? `Update mods in all ${modded.length} build${modded.length === 1 ? "" : "s"}`
      : (modded.length === 1
        ? `Update all mods in ${modded[0].name || modded[0].slug}`
        : `Update mods in ${modded.length} matching builds`);
    const subParts = [];
    if (modded.length === 1) {
      subParts.push(buildMeta(modded[0]));
    } else {
      subParts.push(names.length > 4
        ? `${names.slice(0, 4).join(", ")} +${names.length - 4}` : names.join(", "));
    }
    if (skipped) subParts.push(`${skipped} vanilla skipped`);
    items.push(commandRunItem(title, subParts.join(" · "), "i-refresh",
      () => commandUpdateAllBuilds(modded)));
    if (modded.length > 1) {
      for (const build of modded) {
        items.push(buildListItems([build], "Update all mods", {
          run: (target) => commandUpdateMods(target, null),
        })[0]);
      }
    }
  }
  return items;
}

function renderUpdateCommand(args, trailing) {
  if (!args.length) return updateOverviewItems();
  const first = args[0].toLowerCase();
  if (first === "mods") return updateModsItems(args, trailing);
  if (first === "mod") return updateModItems(args, trailing);
  if (first === "all") return updateAllItems(args);
  const subcommands = ["mods", "mod", "all"].filter((sub) => sub.startsWith(first));
  if (subcommands.length && first !== "all") {
    return subcommands.map(updateSubcommandItem);
  }
  // Legacy shortcut: /update <mod name> updates that mod in the selected build.
  return updateModItems(["mod", ...args], trailing);
}

/* ------------------------------------------------------------ /create */

function createSuggestionItem() {
  return commandFillItem(
    "/create build <name> [--version <v>] [--loader <l>]",
    "Example: /create build banan --version 1.21.4 --loader fabric",
    "i-plus",
    "/create build ",
  );
}

function createCommandText(nameTokens, version, loaderToken, tail = []) {
  const parts = ["create", "build", ...nameTokens];
  if (version) parts.push("--version", String(version));
  if (loaderToken) parts.push("--loader", String(loaderToken));
  return commandText(parts.concat(tail), true);
}

function renderCreateCommand(args, trailing) {
  if (!args.length) return [createSuggestionItem()];
  const target = args[0].toLowerCase();
  if (target !== "build") {
    if ("build".startsWith(target)) return [createSuggestionItem()];
    return [
      commandNoteItem(`Unknown create target “${args[0]}”`,
        "Usage: /create build <name> [--version <v>] [--loader <l>]"),
      createSuggestionItem(),
    ];
  }
  const tokens = args.slice(1);
  const parsed = parseCommandFlags(tokens, CREATE_FLAG_DEFS, trailing);
  const nameTokens = parsed.rest;
  const name = nameTokens.join(" ").trim();
  const version = parsed.values.version !== undefined
    ? String(parsed.values.version || "").trim() : "";
  const loaderRaw = parsed.values.loader !== undefined
    ? String(parsed.values.loader || "").trim() : "";

  if (parsed.typing) {
    const items = [];
    for (const key of parsed.typing.keys) {
      const def = CREATE_FLAG_DEFS[key];
      const tail = [def.flag];
      const fill = createCommandText(nameTokens, version,
        key === "loader" ? "" : loaderRaw, tail);
      items.push(commandFillItem(def.label, def.hint, "i-gear", fill));
    }
    return items;
  }

  if (parsed.pending.includes("loader")) {
    return commandLoaderOptions().map((option) => {
      const fill = createCommandText(nameTokens, version, option.token);
      return commandFillItem(option.label, `Use the ${option.label} loader`,
        "i-layers", fill);
    });
  }
  if (parsed.pending.includes("version")) {
    const releases = commandReleaseVersions();
    const items = [];
    if (!releases.length) {
      items.push(commandNoteItem("Type a Minecraft version",
        "Example: /create build banan --version 1.21.4"));
      return items;
    }
    for (const release of releases) {
      const fill = createCommandText(nameTokens, release.id, loaderRaw);
      items.push(commandFillItem(`Minecraft ${release.id}`,
        "Use this release", "i-layers", fill));
    }
    return items;
  }

  let loaderLabel = "Vanilla";
  if (loaderRaw) {
    const normalized = normalizeLoaderToken(loaderRaw);
    if (normalized) {
      loaderLabel = normalized;
    } else {
      const lower = loaderRaw.toLowerCase();
      const partial = commandLoaderOptions().filter((option) =>
        option.token.startsWith(lower) || option.label.toLowerCase().startsWith(lower));
      if (partial.length) {
        return partial.map((option) => {
          const fill = createCommandText(nameTokens, version, option.token);
          return commandFillItem(option.label, `Use the ${option.label} loader`,
            "i-layers", fill);
        });
      }
      return [commandNoteItem(`Unknown loader “${loaderRaw}”`,
        "Use Vanilla, Fabric, Quilt, Forge or NeoForge.")];
    }
  }

  if (!name) {
    const fill = createCommandText([], version, loaderRaw || undefined);
    return [commandFillItem(
      "/create build <name> [--version <v>] [--loader <l>]",
      "Type a name for the new build",
      "i-plus",
      fill,
    )];
  }

  const versionLabel = version || defaultCreateVersionLabel();
  const items = [{
    kind: "Run",
    title: `Create build “${name}”`,
    sub: `Minecraft ${versionLabel} · ${loaderLabel}`,
    icon: "i-plus",
    run: () => runCreateBuildCommand({ name, version, loader: loaderLabel }),
  }];
  if (!version) {
    items.push(commandFillItem("--version <mc>",
      "Optional: choose a Minecraft version", "i-gear",
      createCommandText(nameTokens, "", loaderRaw || undefined, ["--version"])));
  }
  if (!loaderRaw) {
    items.push(commandFillItem("--loader <name>",
      "Optional: Vanilla, Fabric, Quilt, Forge or NeoForge", "i-gear",
      createCommandText(nameTokens, version, undefined, ["--loader"])));
  }
  return items;
}

function defaultCreateVersionLabel() {
  if (typeof latestReleaseId === "function" && versions.loaded) {
    const id = latestReleaseId();
    if (id) return id;
  }
  return "latest release";
}

async function runCreateBuildCommand(args) {
  const name = String(args.name || "").trim();
  if (!name) {
    setStatus("Type a build name: /create build <name>", true);
    return;
  }
  if (S.busy === "create") {
    setStatus("A profile is already being created.", true);
    return;
  }
  const loaderLabel = normalizeLoaderToken(args.loader) || "Vanilla";
  if (loaderLabel !== "Vanilla" && !LOADER_KEYS[loaderLabel]) {
    setStatus(`Unknown loader “${args.loader}”. Use Vanilla, Fabric, Quilt, Forge or NeoForge.`, true);
    return;
  }
  let version = String(args.version || "").trim();
  const notice = typeof showNotice === "function"
    ? showNotice(name, { title: "Creating build…", icon: "i-plus", duration: 600000 })
    : null;
  if (notice) notice.classList.add("notice-busy");
  let result;
  try {
    if (!version) {
      if (versions.loaded && (versions.all || []).length) {
        const release = versions.all.find((entry) => entry.type === "release");
        version = release ? release.id : "";
      } else {
        setStatus("Loading Minecraft versions…");
        const listed = await call("versions", false);
        if (listed && listed.error) {
          setStatus(listed.error, true);
          return;
        }
        const releases = (listed && listed.versions) || [];
        const release = releases.find((entry) => entry.type === "release");
        version = release ? release.id : "";
      }
    }
    if (!version) {
      setStatus("Could not find a Minecraft release. Pass one: /create build <name> --version <mc>", true);
      return;
    }
    const key = LOADER_KEYS[loaderLabel] || null;
    let build = null;
    if (key) {
      setStatus(`Looking up ${loaderLabel} builds for Minecraft ${version}…`);
      const built = await call("builds", key, version);
      if (built && built.error) {
        setStatus(built.error, true);
        return;
      }
      const list = (built && built.builds) || [];
      if (!list.length) {
        setStatus(`No ${loaderLabel} builds for Minecraft ${version}.`, true);
        return;
      }
      build = list[0].version;
    }
    S.busy = "create";
    syncBusy();
    setStatus(`Creating “${name}” (Minecraft ${version}${key ? ` · ${loaderLabel}` : ""})…`);
    result = await call("create", name, version, key, build);
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  } finally {
    S.busy = "";
    syncBusy();
    if (notice && notice.isConnected) notice.remove();
  }
  if (result && result.ok) {
    if (result.message) setStatus(result.message, !!result.partial);
    if (result.state) applyState(result.state);
    else await refreshState();
    if (typeof resetCreateMode === "function") resetCreateMode();
    setScreen("profiles");
    if (!result.partial && typeof showNotice === "function") {
      showNotice(result.message || `Created “${name}”.`, { title: "Build created" });
    }
  } else {
    const message = (result && (result.error || result.message))
      || "Could not create the profile.";
    setStatus(message, true);
    if (typeof showNotice === "function") {
      showNotice(message, { title: "Could not create build" });
    }
  }
}

/* ------------------------------------------------- /build, /play, /stop */

async function commandSelectBuild(build) {
  if (!build) return;
  if (typeof commitProfileSelection !== "function") {
    const result = await call("select", build.slug);
    if (result && result.state && typeof applyState === "function") {
      applyState(result.state);
    } else {
      await refreshState();
    }
    setScreen("profiles");
    return;
  }
  setScreen("profiles");
  if (typeof selectInstance === "function") await selectInstance(build.slug);
  else await commitProfileSelection(build.slug);
}

function renderBuildCommand(args) {
  const builds = commandBuilds();
  if (!builds.length) {
    return [commandNoteItem("No builds yet", "Create one with /create build <name>.")];
  }
  const query = args.join(" ").trim();
  const matches = query ? findBuildMatches(query).list : builds;
  if (!matches.length) {
    return [commandNoteItem(`No build matches “${query}”`, "Type /build to list your builds.")];
  }
  return buildListItems(matches, "Open this build", {
    complete: (build) => commandText(["build", build.name || build.slug], true),
    run: (build) => commandSelectBuild(build),
  }, "Builds");
}

async function commandPlayBuild(build) {
  if (!build) return;
  if (!(S.instance && S.instance.slug === build.slug)) {
    if (typeof commitProfileSelection === "function") {
      await commitProfileSelection(build.slug);
    } else {
      const result = await call("select", build.slug);
      if (result && result.state && typeof applyState === "function") {
        applyState(result.state);
      } else {
        await refreshState();
      }
    }
  }
  if (!S.instance || S.instance.slug !== build.slug) {
    setStatus(`Could not select “${build.name || build.slug}”.`, true);
    return;
  }
  if (typeof play === "function") {
    await play();
    return;
  }
  const result = await call("play");
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not start the game.", true);
  }
}

function renderPlayCommand(args) {
  const builds = commandBuilds();
  if (!builds.length) {
    return [commandNoteItem("No builds yet", "Create one with /create build <name>.")];
  }
  const query = args.join(" ").trim();
  if (!query) {
    const build = selectedBuild();
    if (!build) {
      return [commandNoteItem("No build selected",
        "Pass a build name: /play <build>, or see /build.")];
    }
    return [{
      kind: "Run",
      title: `Play ${build.name || build.slug}`,
      sub: `Launch the selected build · ${buildMeta(build)}`,
      icon: "i-play",
      images: build.icon ? [build.icon] : [],
      run: () => commandPlayBuild(build),
    }];
  }
  const matches = findBuildMatches(query).list;
  if (!matches.length) {
    return [commandNoteItem(`No build matches “${query}”`, "Type /build to see your builds.")];
  }
  return matches.map((build) => ({
    kind: "Run",
    title: `Play ${build.name || build.slug}`,
    sub: `Launch this build · ${buildMeta(build)}`,
    icon: "i-play",
    images: build.icon ? [build.icon] : [],
    complete: commandText(["play", build.name || build.slug], true),
    run: () => commandPlayBuild(build),
  }));
}

async function commandStopGame() {
  if (typeof stopGame === "function") {
    await stopGame();
    return;
  }
  const result = await call("game_stop");
  setStatus((result && (result.message || result.error)) || "Done.",
    !(result && result.ok));
  if (typeof refreshState === "function") await refreshState();
}

function renderStopCommand(args) {
  if (args.length) {
    return [commandNoteItem("/stop takes no arguments", "Usage: /stop")];
  }
  const running = S.game_running
    || (Array.isArray(S.running) && S.running.length > 0)
    || (Array.isArray(S.launching_slugs) && S.launching_slugs.length > 0);
  if (!running) {
    return [commandNoteItem("No game is running", "Launch a build with /play.")];
  }
  let name = "";
  if (S.game_instance) {
    const build = commandBuilds().find((item) => item.slug === S.game_instance);
    name = (build && (build.name || build.slug)) || S.game_instance;
  }
  return [commandRunItem(name ? `Stop ${name}` : "Stop the game",
    "Stop the running game", "i-stop", () => commandStopGame())];
}

/* ----------------------------------------- /settings, /theme, /refresh */

function renderSettingsCommand(args) {
  const query = args.join(" ").trim().toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const tabs = SEARCH_SETTINGS_TABS.filter(([title, tab]) => {
    if (!terms.length) return true;
    const hay = `${title} ${tab}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
  if (!tabs.length) {
    return [commandNoteItem(`No settings tab matches “${args.join(" ")}”`,
      `Available tabs: ${SEARCH_SETTINGS_TABS.map(([, tab]) => tab).join(", ")}`)];
  }
  return tabs.map(([title, tab, icon]) => ({
    kind: "Settings",
    title,
    sub: `Open Settings → ${title}`,
    icon,
    complete: commandText(["settings", tab], true),
    run: () => {
      setScreen("settings");
      setSettingsTab(tab);
    },
  }));
}

async function commandSetTheme(name) {
  if (typeof changeTheme === "function") {
    await changeTheme(name);
    return;
  }
  const result = await call("set_theme", name);
  if (result && result.ok) {
    if (result.state && typeof applyState === "function") applyState(result.state);
    else if (typeof refreshState === "function") await refreshState();
    setStatus(`Theme: ${name}.`);
  } else {
    setStatus((result && result.error) || "Could not change the theme.", true);
  }
}

function renderThemeCommand(args) {
  const themes = (typeof THEMES !== "undefined" ? THEMES
    : ["mint", "orange", "indigo", "white", "red", "yellow", "custom"]);
  const names = (typeof THEME_NAMES !== "undefined") ? THEME_NAMES : {};
  const query = args.join(" ").trim().toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const matches = themes.filter((name) => {
    if (!terms.length) return true;
    const hay = `${name} ${names[name] || ""}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
  if (!matches.length) {
    return [commandNoteItem(`No theme matches “${query}”`,
      `Available themes: ${themes.join(", ")}`)];
  }
  return matches.map((name) => {
    const label = names[name] || name;
    return {
      kind: "Themes",
      title: label,
      sub: `Switch to the ${label} theme`,
      icon: "i-palette",
      complete: commandText(["theme", name], true),
      run: () => commandSetTheme(name),
    };
  });
}

async function commandRefresh() {
  const ok = typeof refreshState === "function" ? await refreshState() : false;
  if (ok) {
    setStatus("Refreshed.");
    if (typeof showNotice === "function") {
      showNotice("Builds, profiles and settings were reloaded.", { title: "Refreshed", icon: "i-refresh" });
    }
  } else {
    setStatus("Could not refresh launcher data.", true);
  }
}

function renderRefreshCommand(args) {
  if (args.length) {
    return [commandNoteItem("/refresh takes no arguments", "Usage: /refresh")];
  }
  return [commandRunItem("Refresh launcher data",
    "Reload builds, profiles and settings from the backend", "i-refresh",
    () => commandRefresh())];
}

function renderReloadCommand(args) {
  if (args.length) {
    return [commandNoteItem("/reload takes no arguments", "Usage: /reload")];
  }
  return [commandRunItem("Reload interface",
    "Reload the launcher UI (same as F5)", "i-reload-ui", () => {
      if (typeof reloadInterface === "function") reloadInterface();
      else window.location.reload();
    })];
}

/* -------------------------------------------------------------- /help */

function renderHelpCommand(args) {
  const query = args.join(" ").trim().replace(/^\//, "").toLowerCase();
  if (!query) {
    return SEARCH_COMMANDS.map((def) => ({
      kind: "Commands",
      title: `/${def.name}${def.args ? ` ${def.args}` : ""}`,
      sub: def.summary,
      icon: def.icon,
      noAction: true,
    }));
  }
  const word = query.split(/\s+/)[0];
  const def = findSearchCommand(word);
  if (!def) {
    return [commandNoteItem(`Unknown command “/${word}”`,
      "Type /help to see all commands.")];
  }
  const items = def.help.map(([usage, text]) => commandNoteItem(usage, text));
  if (def.aliases && def.aliases.length) {
    items.push(commandNoteItem("Aliases",
      def.aliases.map((alias) => `/${alias}`).join(", ")));
  }
  return items;
}

const SEARCH_COMMANDS = [
  {
    name: "update", aliases: ["up"], args: "[mods|mod|all] ...",
    summary: "Update mods in the selected build, another build or all builds",
    icon: "i-refresh", render: renderUpdateCommand,
    help: [
      ["/update", "Update every mod in the selected build"],
      ["/update mods [build]", "Update every mod in the selected build or a named build"],
      ["/update mod <build> <mod>", "Update one installed mod in a named build (build goes first)"],
      ["/update mod <mod>", "Update one installed mod in the selected build"],
      ["/update all [filter]", "Update mods in every build (optionally only builds matching filter)"],
      ["/update <mod>", "Shortcut for /update mod <mod> in the selected build"],
      ["Flags", "--build <name> / -b also targets a specific build"],
    ],
  },
  {
    name: "create", aliases: ["new"], args: "build <name> [--version <v>] [--loader <l>]",
    summary: "Create a new build",
    icon: "i-plus", render: renderCreateCommand,
    help: [
      ["/create build <name>", "Create a build on the latest release as Vanilla"],
      ["/create build <name> --version 1.21.4", "Pick a Minecraft version"],
      ["/create build <name> --loader fabric", "Pick a loader: vanilla, fabric, quilt, forge, neoforge"],
      ["Flags", "--version <mc> / -v and --loader <name> / -l"],
    ],
  },
  {
    name: "build", aliases: ["open"], args: "[build]",
    summary: "Switch to a build, or list all builds",
    icon: "i-world", render: renderBuildCommand,
    help: [
      ["/build", "List all builds"],
      ["/build <name>", "Open and select a build (quotes for names with spaces)"],
    ],
  },
  {
    name: "play", aliases: ["launch"], args: "[build]",
    summary: "Launch the selected build or a named one",
    icon: "i-play", render: renderPlayCommand,
    help: [
      ["/play", "Launch the selected build"],
      ["/play <build>", "Select and launch a named build"],
    ],
  },
  {
    name: "stop", aliases: [], args: "",
    summary: "Stop the running game",
    icon: "i-stop", render: renderStopCommand,
    help: [["/stop", "Stop the running game"]],
  },
  {
    name: "settings", aliases: ["tab"], args: "[tab]",
    summary: "Open a Settings tab (account, game, appearance, network, logs, plugins, launcher)",
    icon: "i-gear", render: renderSettingsCommand,
    help: [
      ["/settings", "List Settings tabs"],
      ["/settings <tab>", "Open a tab: account, game, appearance, network, logs, plugins, launcher"],
    ],
  },
  {
    name: "theme", aliases: [], args: "[name]",
    summary: "Switch the accent theme",
    icon: "i-palette", render: renderThemeCommand,
    help: [
      ["/theme", "List themes"],
      ["/theme <name>", "Switch theme: mint, orange, indigo, white, red, yellow, custom"],
    ],
  },
  {
    name: "refresh", aliases: [], args: "",
    summary: "Reload builds, profiles and settings from the backend",
    icon: "i-refresh", render: renderRefreshCommand,
    help: [["/refresh", "Reload launcher data from the backend"]],
  },
  {
    name: "reload", aliases: [], args: "",
    summary: "Reload the launcher interface (same as F5)",
    icon: "i-reload-ui", render: renderReloadCommand,
    help: [["/reload", "Reload the launcher UI"]],
  },
  {
    name: "help", aliases: ["?"], args: "[command]",
    summary: "Show all commands or help for one command",
    icon: "i-search", render: renderHelpCommand,
    help: [
      ["/help", "List every command"],
      ["/help <command>", "Show syntax and examples for one command"],
    ],
  },
];

function findSearchCommand(token) {
  const lower = String(token || "").toLowerCase();
  if (!lower) return null;
  return SEARCH_COMMANDS.find((def) => def.name === lower
    || (def.aliases || []).includes(lower)) || null;
}

function matchingSearchCommands(token) {
  const lower = String(token || "").toLowerCase();
  if (!lower) return SEARCH_COMMANDS.slice();
  const exact = findSearchCommand(lower);
  if (exact) return [exact];
  return SEARCH_COMMANDS.filter((def) => def.name.startsWith(lower)
    || (def.aliases || []).some((alias) => alias.startsWith(lower)));
}

function renderSearchCommandResults(host, rawText) {
  const text = rawText.trimStart().slice(1);
  if (!text.trim()) {
    renderSearchList(host, SEARCH_COMMANDS.map(searchCommandSuggestionItem),
      "No commands available.");
    return;
  }
  const trailing = /\s$/.test(text);
  const { tokens } = tokenizeCommand(text);
  const first = (tokens[0] || "").toLowerCase();
  if (!first) {
    renderSearchList(host, SEARCH_COMMANDS.map(searchCommandSuggestionItem),
      "No commands available.");
    return;
  }
  const exact = findSearchCommand(first);
  let items;
  if (exact) {
    items = exact.render(tokens.slice(1), trailing);
  } else {
    const matches = matchingSearchCommands(first);
    if (matches.length) {
      items = matches.map(searchCommandSuggestionItem);
    } else {
      items = [commandNoteItem(`Unknown command “/${tokens[0]}”`,
        "Type / to list all commands, or /help.")];
    }
  }
  renderSearchList(host, items, "No commands match. Type / to list commands.");
}

function appendSearchResult(host, item, index, active) {
  const button = elem("button", "search-item" + (index === active ? " on" : ""));
  button.style.setProperty("--i", String(Math.min(index, 12)));
  button.dataset.kind = searchKindSlug(item.kind || "commands");
  button.type = "button";
  button.dataset.index = String(index);
  button.setAttribute("role", "option");
  button.setAttribute("aria-selected", index === active ? "true" : "false");
  button.appendChild(searchItemIcon(item));
  const text = elem("div", "search-item-text");
  text.appendChild(elem("span", "search-item-title", item.title));
  if (item.sub) text.appendChild(elem("span", "search-item-sub", item.sub));
  button.appendChild(text);
  host.appendChild(button);
}

function renderSearchList(host, items, emptyText) {
  searchPalette.items = items;
  searchPalette.active = items.length ? 0 : -1;
  host.replaceChildren();
  const count = $("#search-count");
  if (count) {
    count.textContent = items.length ? `${items.length} results` : "";
  }
  if (!items.length) {
    host.appendChild(elem("div", "search-empty", emptyText));
    return;
  }
  let group = "";
  items.forEach((item, index) => {
    if (item.kind !== group) {
      group = item.kind;
      const heading = elem("div", "search-group");
      heading.appendChild(iconNode(SEARCH_GROUP_ICONS[group] || "i-search"));
      heading.appendChild(elem("span", null, group));
      host.appendChild(heading);
    }
    appendSearchResult(host, item, index, searchPalette.active);
  });
  setSearchActive(searchPalette.active, false);
}

function renderSearchResults(rawQuery) {
  const host = $("#search-results");
  if (!host) return;
  const rawText = String(rawQuery || "");
  if (rawText.trimStart().startsWith("/")) {
    renderSearchCommandResults(host, rawText);
    return;
  }
  const query = rawText.trim().toLowerCase();
  const scored = searchCatalog()
    .map((item) => ({ item, score: searchScore(item, query) }))
    .filter((entry) => entry.score < 99)
    .sort((a, b) => a.score - b.score
      || String(a.item.title).localeCompare(String(b.item.title)))
    .slice(0, 60);
  renderSearchList(host, scored.map((entry) => entry.item),
    "Nothing matches. Try a build, mod or setting name.");
}

function setSearchActive(index, scroll = true) {
  const host = $("#search-results");
  if (!host) return;
  const rows = $$(".search-item", host);
  if (!rows.length) {
    searchPalette.active = -1;
    return;
  }
  const next = Math.max(0, Math.min(rows.length - 1, index));
  searchPalette.active = next;
  rows.forEach((row, rowIndex) => {
    const on = rowIndex === next;
    row.classList.toggle("on", on);
    row.setAttribute("aria-selected", on ? "true" : "false");
  });
  if (scroll) rows[next].scrollIntoView({ block: "nearest" });
}

function activateSearchItem(index) {
  const item = searchPalette.items[index];
  if (!item || item.noAction || typeof item.run !== "function") return;
  if (item.keepOpen) {
    try {
      const result = item.run();
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (error) {
      setStatus(String(error && error.message || error), true);
    }
    return;
  }
  closeSearch();
  // The chosen action owns focus from here; don't hand it back to the search.
  searchPalette.lastFocus = null;
  try {
    const result = item.run();
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch (error) {
    setStatus(String(error && error.message || error), true);
  }
}

async function openSearchMod(mod) {
  if (!S.instance || !mod) return;
  setScreen("profiles");
  setDetailPane("mods");
  if (!detail.contents || detail.slug !== S.instance.slug) {
    await loadProfileContents();
  } else {
    renderDetailPanes();
  }
  const name = String(mod.filename || "");
  if (!name) return;
  const escaped = window.CSS && CSS.escape
    ? CSS.escape(name) : name.replace(/["\\]/g, "\\$&");
  const row = document.querySelector(`[data-mod-file="${escaped}"]`);
  if (!row) return;
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.classList.remove("search-flash");
  void row.offsetWidth;
  row.classList.add("search-flash");
  window.setTimeout(() => row.classList.remove("search-flash"), 2000);
}

function bindSearch() {
  const overlay = $("#search-overlay");
  const input = $("#search-input");
  if (!overlay || !input) return;

  input.addEventListener("input", () => {
    overlay.classList.remove("search-stagger");
    renderSearchResults(input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      event.preventDefault();
      if (event.shiftKey) return;
      const active = searchPalette.items[searchPalette.active];
      if (active && active.complete) {
        completeSearchCommand(active.complete);
      }
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setSearchActive(searchPalette.active + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSearchActive(searchPalette.active - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      activateSearchItem(searchPalette.active);
    }
  });

  overlay.addEventListener("pointerdown", (event) => {
    if (event.target.closest("[data-search-close]")) closeSearch();
  });
  const host = $("#search-results");
  host.addEventListener("pointermove", (event) => {
    const row = event.target.closest(".search-item");
    if (!row) return;
    const index = Number(row.dataset.index);
    if (index !== searchPalette.active) setSearchActive(index, false);
  });
  host.addEventListener("click", (event) => {
    const row = event.target.closest(".search-item");
    if (!row) return;
    const index = Number(row.dataset.index);
    setSearchActive(index, false);
    activateSearchItem(index);
  });

  document.addEventListener("keydown", (event) => {
    // Use the physical key so the shortcut works on non-Latin layouts too.
    const keyK = event.code === "KeyK"
      || String(event.key || "").toLowerCase() === "k";
    if ((event.ctrlKey || event.metaKey) && keyK) {
      event.preventDefault();
      if (searchIsOpen()) closeSearch();
      else openSearch("", document.querySelector("#topbar-search"));
      return;
    }
    if (!searchIsOpen()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    }
  });
}

bindSearch();
