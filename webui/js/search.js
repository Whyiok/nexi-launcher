"use strict";

/* Quick search over everything the launcher already knows: builds, installed
   mods of the selected build, Minecraft versions, screens and settings.
   The catalog is rebuilt from the live state each time the field changes, so
   it never needs its own cache to invalidate. */

const searchPalette = { items: [], active: -1, lastFocus: null };

function searchIsOpen() {
  const overlay = $("#search-overlay");
  return !!overlay && !overlay.classList.contains("hidden");
}

function openSearch(query = "") {
  const overlay = $("#search-overlay");
  if (!overlay || searchIsOpen()) return;
  searchPalette.lastFocus = document.activeElement;
  overlay.classList.remove("hidden");
  const input = $("#search-input");
  input.value = query;
  searchPalette.items = [];
  searchPalette.active = -1;
  renderSearchResults(query);
  window.setTimeout(() => {
    if (!searchIsOpen()) return;
    input.focus();
    if (query) input.setSelectionRange(query.length, query.length);
    else input.select();
  }, 20);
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
  overlay.classList.add("hidden");
  searchPalette.items = [];
  searchPalette.active = -1;
  const last = searchPalette.lastFocus;
  searchPalette.lastFocus = null;
  if (last && typeof last.focus === "function") last.focus();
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
      icon: "i-builds",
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
      ["Export profile", "Save this build as a .mrpack", "i-archive",
        () => exportProfile()],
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

function renderSearchResults(rawQuery) {
  const host = $("#search-results");
  if (!host) return;
  const query = String(rawQuery || "").trim().toLowerCase();
  const scored = searchCatalog()
    .map((item) => ({ item, score: searchScore(item, query) }))
    .filter((entry) => entry.score < 99)
    .sort((a, b) => a.score - b.score
      || String(a.item.title).localeCompare(String(b.item.title)))
    .slice(0, 60);
  searchPalette.items = scored.map((entry) => entry.item);
  searchPalette.active = searchPalette.items.length ? 0 : -1;

  host.replaceChildren();
  const count = $("#search-count");
  if (count) {
    count.textContent = searchPalette.items.length
      ? `${searchPalette.items.length} results` : "";
  }
  if (!searchPalette.items.length) {
    host.appendChild(elem("div", "search-empty",
      "Nothing matches. Try a build, mod or setting name."));
    return;
  }

  let group = "";
  searchPalette.items.forEach((item, index) => {
    if (item.kind !== group) {
      group = item.kind;
      host.appendChild(elem("div", "search-group", group));
    }
    const button = elem("button", "search-item"
      + (index === searchPalette.active ? " on" : ""));
    button.type = "button";
    button.dataset.index = String(index);
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected",
      index === searchPalette.active ? "true" : "false");
    button.appendChild(iconNode(item.icon || "i-search"));
    const text = elem("div", "search-item-text");
    text.appendChild(elem("span", "search-item-title", item.title));
    if (item.sub) text.appendChild(elem("span", "search-item-sub", item.sub));
    button.appendChild(text);
    host.appendChild(button);
  });
  setSearchActive(searchPalette.active, false);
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
  if (!item) return;
  closeSearch();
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

  input.addEventListener("input", () => renderSearchResults(input.value));
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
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
      else openSearch();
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
