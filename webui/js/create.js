"use strict";

/* ---------------------------------------------------------------- create */

/* The Mojang manifest lists versions newest first, so the first release in
   the list is the latest released version. */
function latestReleaseId() {
  const entry = (versions.all || []).find((item) => item.type === "release");
  return entry ? entry.id : "";
}

/* A new profile starts on the latest release. The version list can arrive
   after the create screen is already open, so every load path calls this. */
function applyDefaultVersion() {
  if (editSlug || versions.selected) return;
  versions.selected = latestReleaseId();
}

function resetCreateMode() {
  editSlug = "";
  // A new profile starts on the latest released version, so pressing Create
  // right away gives a current, stable game.
  versions.selected = latestReleaseId();
  $("#new-name").value = "";
  templates.selected = "";
  templates.pendingBuild = "";
  renderTemplates();
  $("#create-title").textContent = "New profile";
  $("#create-sub").textContent = "Pick any Minecraft version — missing files are downloaded from Mojang.";
  $("#btn-create").textContent = "Create profile";
  syncCreateLoaderField();
  if (createModalOpen()) renderVersions();
}

/* The create form is a modal over whichever screen is open, so the header no
   longer carries a "New" tab and closing it leaves the user where they were. */
function createModalOpen() {
  const modal = $("#screen-create");
  return !!modal && !modal.hidden;
}

let createReturnFocus = null;

function openCreateModal() {
  const modal = $("#screen-create");
  if (!modal) return;
  const wasOpen = !modal.hidden;
  if (!wasOpen) createReturnFocus = document.activeElement;
  modal.hidden = false;
  syncCreateLoaderField();
  if (!editSlug) {
    renderTemplates();
    loadTemplates();
  }
  // A new profile starts on the latest release, whether it was opened from
  // the New button, the empty state or the profile editor.
  if (!editSlug && !versions.selected) versions.selected = latestReleaseId();
  if (!versions.loaded && !versions.loading) loadVersions(false);
  // The version list can already be loaded by the profile settings pane,
  // which never renders the create list itself.
  else if (versions.loaded) renderVersions();
  if (!wasOpen) {
    requestAnimationFrame(() => {
      const name = $("#new-name");
      if (name) name.focus();
    });
  }
}

function closeCreateModal(restoreFocus = true) {
  const modal = $("#screen-create");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  $$("#screen-create .vsel-create").forEach(clearCreateMenu);
  if (typeof closeVsel === "function") {
    $$("#screen-create .vsel.open").forEach(closeVsel);
  }
  $$("#screen-create .vsel-create.open").forEach((wrap) => {
    wrap.classList.remove("open", "up");
    const button = wrap.querySelector(".vsel-btn");
    if (button) button.setAttribute("aria-expanded", "false");
  });
  syncCreateMenuState();
  if (editSlug) resetCreateMode();
  if (!restoreFocus) {
    createReturnFocus = null;
    return;
  }
  const back = createReturnFocus;
  createReturnFocus = null;
  if (back && back.isConnected && typeof back.focus === "function") {
    back.focus({ preventScroll: true });
  }
}

/* Custom dropdowns for the Minecraft version and the loader build. They share
   the .vsel look used by the native selects, but keep their own searchable
   list instead of a <select>. */
/* The create dialog never scrolls, so its dropdowns are placed as fixed
   popovers anchored to their trigger (see the .vsel-create rules in the CSS).
   The list floats over the card instead of pushing the dialog taller. */
function placeCreateMenu(wrap) {
  const menu = wrap.querySelector(".vsel-menu");
  const button = wrap.querySelector(".vsel-btn");
  if (!menu || !button) return;
  const rect = button.getBoundingClientRect();
  // Space the list can use without leaving the window.
  const edge = 12;
  const gap = 6;
  const natural = menu.offsetHeight;
  const below = window.innerHeight - rect.bottom - gap - edge;
  const above = rect.top - gap - edge;
  const up = below < Math.min(natural, 200) && above > below;
  const room = Math.max(140, Math.min(natural, up ? above : below));
  menu.style.position = "fixed";
  menu.style.left = Math.round(rect.left) + "px";
  menu.style.width = Math.round(rect.width) + "px";
  menu.style.maxHeight = Math.round(room) + "px";
  menu.style.top = up
    ? Math.round(rect.top - gap - room) + "px"
    : Math.round(rect.bottom + gap) + "px";
  menu.style.bottom = "auto";
}

function clearCreateMenu(wrap) {
  const menu = wrap.querySelector(".vsel-menu");
  if (!menu) return;
  for (const prop of ["position", "left", "top", "right", "bottom",
                      "width", "maxHeight"]) {
    menu.style[prop] = "";
  }
}

function syncCreateMenuState() {
  const modal = $("#screen-create");
  if (!modal) return;
  // Lock the dialog body while a list floats over it: focusing a row must
  // never nudge the body's scroll position (that flashed its scrollbar).
  modal.classList.toggle("menu-open",
    !!modal.querySelector(".vsel-create.open"));
}

function closeCreateDropdown(id) {
  const wrap = $("#" + id);
  if (!wrap || !wrap.classList.contains("open")) return;
  const button = wrap.querySelector(".vsel-btn");
  // Move focus back to the trigger *before* hiding the list, so the focused
  // row never disappears underneath the browser.
  if (button && wrap.contains(document.activeElement)) {
    button.focus({ preventScroll: true });
  }
  wrap.classList.remove("open", "up");
  clearCreateMenu(wrap);
  if (button) button.setAttribute("aria-expanded", "false");
  syncCreateMenuState();
}

function closeCreateDropdowns() {
  $$("#screen-create .vsel-create.open").forEach((wrap) => {
    const button = wrap.querySelector(".vsel-btn");
    if (button && wrap.contains(document.activeElement)) {
      button.focus({ preventScroll: true });
    }
    wrap.classList.remove("open", "up");
    clearCreateMenu(wrap);
    if (button) button.setAttribute("aria-expanded", "false");
  });
  syncCreateMenuState();
}

function toggleCreateDropdown(id, focusList = false) {
  const wrap = $("#" + id);
  if (!wrap) return;
  const button = wrap.querySelector(".vsel-btn");
  if (button && button.disabled) return;
  const wasOpen = wrap.classList.contains("open");
  closeCreateDropdowns();
  if (wasOpen) return;
  wrap.classList.add("open");
  if (button) button.setAttribute("aria-expanded", "true");
  // The dialog has no inner scrolling: the list floats over the card.
  placeCreateMenu(wrap);
  const selected = wrap.querySelector(".vsel-options .row.selected");
  // Scroll only the list itself: scrollIntoView would also scroll the dialog
  // body, flashing its scrollbar for a moment on open and close.
  const options = wrap.querySelector(".vsel-options");
  if (selected && options) {
    const optionRect = selected.getBoundingClientRect();
    const listRect = options.getBoundingClientRect();
    if (optionRect.top < listRect.top) {
      options.scrollTop -= listRect.top - optionRect.top;
    } else if (optionRect.bottom > listRect.bottom) {
      options.scrollTop += optionRect.bottom - listRect.bottom;
    }
  }
  // Only keyboard opens drop focus into the list: a pointer click leaves it
  // on the trigger like a native select, so nothing scrolls behind the menu.
  if (focusList && !wrap.querySelector("input")) {
    (selected || wrap.querySelector(".vsel-options .row"))
      ?.focus({ preventScroll: true });
  }
  syncCreateMenuState();
}

function syncCreateLoaderField() {
  const vanilla = !LOADER_KEYS[loaderSel];
  // Vanilla has no loader builds, so the version row folds away; any real
  // loader brings it back enabled.
  const frame = $("#screen-create .create-frame");
  if (frame) frame.classList.toggle("vanilla", vanilla);
  const field = $("#create-build-field");
  if (field) field.classList.toggle("vanilla", vanilla);
  const button = $("#build-select-btn");
  if (button) {
    // A list that is still loading cannot be opened: there is nothing to pick.
    button.disabled = vanilla || builds.loading;
    button.classList.toggle("loading", !vanilla && builds.loading);
    const use = button.querySelector("use");
    if (use) {
      use.setAttribute("href",
        (!vanilla && builds.loading) ? "#i-spinner" : "#i-chev");
    }
  }
  const label = $("#build-select-label");
  if (!label) return;
  if (vanilla) {
    closeCreateDropdown("build-select");
    label.textContent = "Vanilla — no loader version";
    return;
  }
  if (builds.loading) {
    label.textContent = `${loaderSel} — loading versions…`;
    return;
  }
  // Keep the button in step with the selected build; it used to be stuck on
  // the vanilla text after switching loaders.
  const build = builds.list[builds.selected];
  label.textContent = build
    ? `${loaderSel} ${build.version}`
    : `${loaderSel} loader version`;
}

function initCreateModal() {
  const modal = $("#screen-create");
  if (!modal || modal.dataset.wired) return;
  modal.dataset.wired = "1";

  const versionButton = $("#version-select-btn");
  if (versionButton) {
    versionButton.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCreateDropdown("version-select", event.detail === 0);
    });
  }
  const buildButton = $("#build-select-btn");
  if (buildButton) {
    buildButton.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCreateDropdown("build-select", event.detail === 0);
    });
  }
  const templateButton = $("#template-select-btn");
  if (templateButton) {
    templateButton.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCreateDropdown("template-select", event.detail === 0);
    });
  }
  document.addEventListener("pointerdown", (event) => {
    if (modal.hidden) return;
    if (event.target.closest("#version-select, #build-select, #template-select")) return;
    closeCreateDropdowns();
  });
  // The lists are placed against the window, so a resize closes them rather
  // than leaving them pinned to a stale position.
  window.addEventListener("resize", () => {
    if (modal.hidden) return;
    closeCreateDropdowns();
  });

  const close = $("#btn-close-create");
  if (close) close.addEventListener("click", () => closeCreateModal());
  const backdrop = modal.querySelector(".create-backdrop");
  if (backdrop) backdrop.addEventListener("click", () => closeCreateModal());

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || modal.hidden || event.defaultPrevented) return;
    if ($("#screen-create .vsel-create.open")) {
      event.preventDefault();
      closeCreateDropdowns();
      return;
    }
    event.preventDefault();
    closeCreateModal();
  });

  /* Keep Tab inside the dialog; it floats over the whole application. */
  modal.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      const nodes = [...modal.querySelectorAll(
        "button, input, select, textarea, [href], [tabindex]:not([tabindex='-1'])")]
        .filter((node) => !node.disabled && !node.hidden
          && node.offsetParent !== null);
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    // Arrow keys walk the open version/build list; Enter on a focused row
    // activates it like a native <select>.
    const wrap = $("#screen-create .vsel-create.open");
    if (!wrap) return;
    const rows = [...wrap.querySelectorAll(".vsel-options .row")];
    if (!rows.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = rows.indexOf(document.activeElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = index < 0
        ? rows[0]
        : rows[(index + step + rows.length) % rows.length];
      next.focus({ preventScroll: true });
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      (event.key === "Home" ? rows[0] : rows[rows.length - 1])
        .focus({ preventScroll: true });
    }
  });
}

function openEditProfile() {
  if (!S.instance) return;
  editSlug = S.instance.slug;
  $("#create-title").textContent = "Edit profile";
  $("#create-sub").textContent = "Change the name, Minecraft version or mod loader. Worlds, mods and configs stay in place.";
  $("#btn-create").textContent = "Save changes";
  $("#new-name").value = S.instance.name || "";
  $("#version-search").value = "";
  loaderSel = LOADER_LABELS[S.instance.loader] || "Vanilla";
  setSeg("#loader-seg", loaderSel);
  versions.selected = S.instance.base || "";
  builds.request += 1;
  builds.loading = false;
  builds.list = [];
  builds.selected = -1;
  renderBuilds();
  setScreen("create");
  syncCreateLoaderField();
  if (!versions.loaded) loadVersions(false);
  else renderVersions();
  if (loaderSel !== "Vanilla") loadBuilds();
}

/* --------------------------------------- version & loader (profile pane) */

function versionOptions(current) {
  const installed = versions.installed || new Set();
  let rows = (versions.all || []).filter(
    (entry) => entry.type === "release" || installed.has(entry.id));
  if (current && !rows.some((entry) => entry.id === current)) {
    rows = [{ id: current, type: "installed" }, ...rows];
  }
  return rows;
}

function fillVersionSelect(preferred) {
  const select = $("#edit-version");
  if (!select) return;
  // `preferred` wins when the profile just changed: the <select> still holds
  // the previous profile's version at that moment, so trusting select.value
  // would show another build's version.
  const current = preferred || select.value || vedit.mc
    || (S.instance ? S.instance.base : "") || "";
  const rows = versionOptions(current);
  const signature = rows.length
    ? `${rows.length}|${rows[0].id}|${rows[rows.length - 1].id}`
    : "0";
  if (signature !== vedit.optionsFor) {
    vedit.optionsFor = signature;
    select.replaceChildren();
    for (const entry of rows) {
      const option = elem("option", "", entry.id);
      option.value = entry.id;
      select.appendChild(option);
    }
  }
  if (current && rows.some((entry) => entry.id === current)) {
    select.value = current;
  }
  if (S.instance) vedit.mc = select.value || vedit.mc;
}

function ensureVersionOptions() {
  if (versions.loaded || versions.loading) return;
  versions.loading = true;
  call("versions", false).then((result) => {
    versions.loading = false;
    versions.loaded = true;
    versions.all = result.versions || [];
    versions.installed = new Set(result.installed || []);
    fillVersionSelect();
    fillModsVersionFilter();
    applyDefaultVersion();
    renderVersions();
  });
}

function loadEditBuilds() {
  const select = $("#edit-build");
  if (!select) return;
  const loaderKey = vedit.loader;
  const mc = vedit.mc;
  vedit.req += 1;
  const request = vedit.req;
  select.replaceChildren();
  if (loaderKey === "any") {
    const option = elem("option", "", "No loader");
    option.value = "";
    select.appendChild(option);
    vedit.build = "";
    syncVersionEditor();
    return;
  }
  const loading = elem("option", "", "Loading builds…");
  loading.value = "";
  select.appendChild(loading);
  call("builds", loaderKey, mc).then((result) => {
    if (request !== vedit.req) return;
    if (result.note) appendCreateLog(result.note);
    const builds = result.builds || [];
    select.replaceChildren();
    if (!builds.length) {
      const option = elem("option", "",
        result.error || "No builds for this version");
      option.value = "";
      select.appendChild(option);
      vedit.build = "";
      syncVersionEditor();
      return;
    }
    for (const build of builds) {
      const option = elem("option", "", build.label || build.version);
      option.value = build.version;
      select.appendChild(option);
    }
    const keep = mc === vedit.origMc && vedit.build
      && builds.some((build) => String(build.version).toLowerCase()
        === vedit.build.toLowerCase());
    select.value = keep ? vedit.build : builds[0].version;
    vedit.build = select.value;
    syncVersionEditor();
  });
}

function syncVersionEditor() {
  const mc = $("#edit-version");
  if (!mc) return;
  // Only this editor's own save locks it; background downloads elsewhere
  // must not freeze the profile settings.
  const busy = vedit.busy;
  mc.disabled = busy;
  $("#edit-loader").disabled = busy;
  $("#edit-build").disabled = busy || vedit.loader === "any";
  $("#btn-apply-version").disabled = busy;
}

function fillVersionEditor(force = false) {
  if (!S.instance) return;
  const inst = S.instance;
  const key = `${inst.slug}|${inst.version}`;
  if (force || vedit.key !== key) {
    vedit.key = key;
    vedit.mc = inst.base || "";
    vedit.loader = LOADER_LABELS[inst.loader] ? inst.loader : "any";
    vedit.build = String(inst.loader_version || "");
    vedit.origMc = inst.base || "";
    $("#edit-loader").value = vedit.loader;
    fillVersionSelect(inst.base || "");
    loadEditBuilds();
  } else {
    fillVersionSelect();
  }
  ensureVersionOptions();
  syncVersionEditor();
}

async function applyVersionChange() {
  if (!S.instance || vedit.busy) return;
  const mc = $("#edit-version").value || vedit.mc;
  const loaderKey = vedit.loader === "any" ? null : vedit.loader;
  const build = loaderKey ? ($("#edit-build").value || "") : null;
  if (!mc) {
    setStatus("Pick a Minecraft version first.", true);
    return;
  }
  if (loaderKey && !build) {
    setStatus("Pick a loader version first.", true);
    return;
  }
  vedit.busy = true;
  syncVersionEditor();
  setStatus("Updating the profile — files may be downloaded…");
  const result = await call("update_instance", S.instance.name || "",
                            mc, loaderKey, build);
  vedit.busy = false;
  if (result.state) {
    vedit.key = "";
    vedit.optionsFor = "";
    applyState(result.state);
  } else {
    syncVersionEditor();
  }
  setStatus(result.message || result.error || "Done.", !result.ok);
}

function loadVersions(force) {
  if (versions.loading) return;
  versions.loading = true;
  screenStatus("create", force
    ? "Refreshing the Mojang version list…"
    : "Loading the Minecraft version list from Mojang…");
  syncBusy();
  call("versions", !!force).then((result) => {
    versions.loading = false;
    versions.loaded = true;
    versions.all = result.versions || [];
    versions.installed = new Set(result.installed || []);
    // First load of a new-profile screen: preselect the latest release.
    if (!editSlug && !versions.selected) {
      versions.selected = latestReleaseId();
    }
    fillModsVersionFilter();
    renderVersions();
    if (result.error) {
      screenStatus("create", `Could not load the Mojang version list: ${result.error}`, true);
    } else if (versions.rows.length) {
      screenStatus("create", `${versions.rows.length} versions — pick one`);
      if (loaderSel !== "Vanilla" && versions.selected && !builds.list.length) {
        loadBuilds();
      }
    } else {
      screenStatus("create", "No versions found — refresh the list.", true);
    }
    fillVersionSelect();
    syncBusy();
  });
}

function syncVersionFilterButton() {
  const button = $("#btn-show-all-versions");
  if (!button) return;
  const mode = versions.showAll ? "all" : "release";
  if (button.dataset.mode === mode) return;
  button.dataset.mode = mode;
  button.textContent = versions.showAll ? "Releases only" : "Show all versions";
  button.classList.toggle("primary", versions.showAll);
  button.classList.toggle("ghost", !versions.showAll);
}

function renderVersions() {
  const list = $("#version-list");
  list.replaceChildren();
  syncVersionFilterButton();
  versions.query = $("#version-search").value.trim().toLowerCase();

  const rows = versions.all.filter((entry) => {
    if (versions.query) return entry.id.toLowerCase().includes(versions.query);
    if (versions.showAll) return true;
    // Keep an edited profile's base visible even when it is a snapshot, so
    // Edit never silently changes that version.
    if (editSlug && entry.id === versions.selected) return true;
    return entry.type === "release";
  }).slice(0, 600);

  versions.rows = rows;
  // A new profile starts on the latest release; if a search or the filter
  // hides it, the selection is dropped like any other hidden row.
  if (versions.selected && !rows.some((row) => row.id === versions.selected)) {
    versions.selected = "";
  }
  const label = $("#version-select-label");
  if (label) {
    label.textContent = versions.selected
      ? `Minecraft ${versions.selected}` : "Pick a version";
  }

  if (!rows.length) {
    list.appendChild(elem("div", "empty-row",
      versions.loading ? "Loading…"
        : "Nothing matches — clear the search or show all versions."));
    return;
  }

  for (const entry of rows) {
    const row = makeRow({
      title: entry.id,
      side: versions.installed.has(entry.id) ? "installed" : "download",
      selected: entry.id === versions.selected,
      cls: "version-row",
      onClick: () => {
        if (versions.selected === entry.id) {
          closeCreateDropdown("version-select");
          return;
        }
        versions.selected = entry.id;
        closeCreateDropdown("version-select");
        renderVersions();
        if (loaderSel !== "Vanilla") loadBuilds();
      },
    });
    list.appendChild(row);
  }
}

function setLoader(label) {
  if (S.busy === "create" || label === loaderSel) return;
  loaderSel = label;
  setSeg("#loader-seg", label);
  syncCreateLoaderField();
  if (label === "Vanilla") {
    builds.request += 1;
    builds.loading = false;
    builds.list = [];
    builds.selected = -1;
    renderBuilds();
    screenStatus("create", "Vanilla profile — no mod loader will be installed.");
    return;
  }
  loadBuilds();
}

function loadBuilds() {
  const key = LOADER_KEYS[loaderSel];
  if (!key || builds.loading || S.busy === "create") return;
  if (!versions.selected) {
    screenStatus("create", "Pick a Minecraft version first.", true);
    return;
  }
  builds.loading = true;
  builds.request += 1;
  const request = builds.request;
  builds.list = [];
  builds.selected = -1;
  closeCreateDropdown("build-select");
  renderBuilds();
  screenStatus("create", `Looking up ${loaderSel} builds for ${versions.selected}…`);
  call("builds", key, versions.selected).then((result) => {
    if (request !== builds.request) return;
    if (result.note) appendCreateLog(result.note);
    builds.loading = false;
    builds.list = result.builds || [];
    builds.selected = builds.list.length ? 0 : -1;
    const wanted = templates.pendingBuild || (editSlug && S.instance && versions.selected === S.instance.base
      ? String(S.instance.loader_version || "") : "");
    if (templates.pendingBuild) templates.pendingBuild = "";
    if (wanted) {
      const index = builds.list.findIndex(
        (build) => String(build.version).toLowerCase() === wanted.toLowerCase());
      if (index >= 0) builds.selected = index;
    }
    renderBuilds();
    if (result.error) {
      screenStatus("create", `Could not list builds: ${result.error}`, true);
    } else if (!builds.list.length) {
      screenStatus("create", `No ${loaderSel} builds for ${versions.selected} — try another loader.`, true);
    } else {
      screenStatus("create", `${builds.list.length} ${loaderSel} builds found.`);
    }
    syncBusy();
  });
}

function renderBuilds() {
  const list = $("#build-list");
  list.replaceChildren();
  syncCreateLoaderField();
  if (!builds.list.length) {
    if (builds.loading) {
      const skeleton = elem("div", "build-skeleton");
      for (let i = 0; i < 4; i += 1) {
        skeleton.appendChild(elem("div", "skeleton-row"));
      }
      list.appendChild(skeleton);
      return;
    }
    let text = "Pick a loader above.";
    if (loaderSel === "None") text = "No loader — vanilla profile.";
    else if (builds.loading) text = "Loading…";
    list.appendChild(elem("div", "empty-row", text));
    return;
  }
  builds.list.forEach((build, index) => {
    list.appendChild(makeRow({
      title: build.label,
      side: "",
      selected: index === builds.selected,
      onClick: () => {
        builds.selected = index;
        closeCreateDropdown("build-select");
        renderBuilds();
      },
    }));
  });
}

async function createProfile() {
  if (S.busy === "create") return;
  const name = $("#new-name").value.trim();
  if (!versions.selected) {
    screenStatus("create", "Select a Minecraft version first.", true);
    return;
  }
  const key = LOADER_KEYS[loaderSel] || null;
  if (key && builds.selected < 0) {
    screenStatus("create", "Pick a loader build, or set the loader to Vanilla.", true);
    return;
  }
  const build = key ? builds.list[builds.selected].version : null;
  const editing = editSlug;
  clearCreateLog();
  screenStatus("create", editing ? "Saving changes…" : "Creating…");
  S.busy = "create";
  syncBusy();
  const result = editing
    ? await call("update_instance", name, versions.selected, key, build)
    : await call("create", name, versions.selected, key, build, "", "", templates.selected || "");
  S.busy = "";
  syncBusy();
  if (result.cancelled) {
    screenStatus("create", editing
      ? "Cancelled — the profile was not changed."
      : "Cancelled — no profile was created.");
    return;
  }
  if (result.ok) {
    if (result.message) setStatus(result.message);
    if (result.state) applyState(result.state);
    else await refreshState();
    resetCreateMode();
    setScreen("profiles");
    if (result.partial) screenStatus("create", result.message, true);
  } else {
    screenStatus("create", result.error || (editing
      ? "Could not update the profile." : "Could not create the profile."), true);
  }
}

/* ------------------------------------------------ build templates */

function loadTemplates() {
  if (templates.loading) return;
  templates.loading = true;
  call("build_templates").then((result) => {
    templates.loading = false;
    templates.loaded = true;
    templates.list = result.templates || [];
    if (templates.selected
        && !templates.list.some((item) => item.id === templates.selected)) {
      templates.selected = "";
    }
    renderTemplates();
  });
}

function templateSide(tpl) {
  const parts = [tpl.base || "any version"];
  parts.push(tpl.loader_label || "Vanilla");
  if (tpl.mods) parts.push(`${tpl.mods} mods`);
  return parts.join(" · ");
}

function renderTemplates() {
  const list = $("#template-list");
  if (!list) return;
  list.replaceChildren();
  const none = makeRow({
    title: "None — start from scratch",
    selected: !templates.selected,
    onClick: () => chooseTemplate(""),
  });
  list.appendChild(none);
  if (templates.loading && !templates.list.length) {
    list.appendChild(elem("div", "empty-row", "Loading templates…"));
  } else if (!templates.loading && !templates.list.length) {
    list.appendChild(elem("div", "empty-row",
      "No templates yet — save one from a build's Settings."));
  }
  for (const tpl of templates.list) {
    const row = elem("div", "row template-row" +
      (tpl.id === templates.selected ? " selected" : ""));
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.appendChild(elem("span", "row-title", tpl.name || "Template"));
    row.appendChild(elem("span", "row-side", templateSide(tpl)));
    const del = elem("button", "template-del");
    del.type = "button";
    del.title = "Delete template";
    del.setAttribute("aria-label", "Delete template");
    del.innerHTML = '<svg class="icon"><use href="#i-x"/></svg>';
    del.addEventListener("click", async (event) => {
      event.stopPropagation();
      const result = await call("delete_build_template", tpl.id);
      if (result.ok) {
        templates.list = templates.list.filter((item) => item.id !== tpl.id);
        if (templates.selected === tpl.id) chooseTemplate("");
        else renderTemplates();
        if (result.message) screenStatus("create", result.message);
      } else {
        screenStatus("create", result.error || "Could not delete the template.", true);
      }
    });
    row.appendChild(del);
    const choose = () => chooseTemplate(tpl.id);
    row.addEventListener("click", choose);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        choose();
      }
    });
    list.appendChild(row);
  }
  const label = $("#template-select-label");
  const current = templates.list.find((item) => item.id === templates.selected);
  if (label) {
    label.textContent = current
      ? `Template — ${current.name}` : "Build template — none";
  }
}

function chooseTemplate(id) {
  templates.selected = id || "";
  closeCreateDropdown("template-select");
  const tpl = templates.list.find((item) => item.id === templates.selected);
  renderTemplates();
  if (!tpl) return;
  const name = $("#new-name");
  if (name && !name.value.trim()) name.value = tpl.name || "";
  if (tpl.base) {
    versions.selected = tpl.base;
    if (versions.loaded) renderVersions();
    else if (!versions.loading) loadVersions(false);
  }
  const label = LOADER_LABELS[tpl.loader] || tpl.loader_label || "Vanilla";
  loaderSel = label;
  setSeg("#loader-seg", label);
  templates.pendingBuild = String(tpl.loader_version || "");
  builds.request += 1;
  builds.loading = false;
  builds.list = [];
  builds.selected = -1;
  renderBuilds();
  syncCreateLoaderField();
  if (label !== "Vanilla") loadBuilds();
  else screenStatus("create", "Vanilla profile — no mod loader will be installed.");
}

async function saveBuildTemplate() {
  if (!S.instance || S.busy === "template") return;
  S.busy = "template";
  syncBusy();
  setStatus("Saving the build as a template…");
  const result = await call("save_build_template", S.instance.name || "");
  S.busy = "";
  syncBusy();
  templates.loaded = false;
  setStatus(result.message || result.error || "Done.", !result.ok);
}

async function createProfileShortcut() {
  if (!S.instance || S.busy === "shortcut") return;
  S.busy = "shortcut";
  syncBusy();
  setStatus("Creating a desktop shortcut…");
  const result = await call("create_shortcut");
  S.busy = "";
  syncBusy();
  setStatus(result.message || result.error || "Done.", !result.ok);
}

async function duplicateProfile() {
  if (!S.instance || S.busy === "duplicate") return;
  S.busy = "duplicate";
  syncBusy();
  setStatus("Copying the profile — worlds and logs are skipped…");
  const result = await call("duplicate_profile");
  S.busy = "";
  syncBusy();
  if (result.state) applyState(result.state);
  setStatus(result.message || result.error || "Done.", !result.ok);
}

async function backupWorlds() {
  if (!S.instance || S.busy === "backup") return;
  S.busy = "backup";
  syncBusy();
  setStatus("Packing the worlds…");
  const result = await call("backup_worlds");
  S.busy = "";
  syncBusy();
  setStatus(result.message || result.error || "Done.", !result.ok);
}

async function verifyFiles() {
  if (!S.instance || S.busy === "verify") return;
  S.busy = "verify";
  syncBusy();
  setStatus("Checking game files — this can take a minute…");
  const result = await call("verify_files");
  S.busy = "";
  syncBusy();
  setStatus(result.message || result.error || "Done.", !result.ok);
}

/* Delete from the profile settings pane. Uses its own two-click confirmation
   so it never arms the copy inside the context menu. */
let paneDeleteSlug = "";
let paneDeleteTimer = null;

function setPaneDeleteConfirm(armed) {
  for (const button of [$("#btn-pane-delete"), $("#btn-side-delete")]) {
    if (button) button.classList.toggle("confirm", armed);
  }
  for (const label of [$("#pane-delete-label"), $("#side-delete-label")]) {
    if (label) label.textContent = armed ? "Confirm delete" : "Delete profile";
  }
}

function resetPaneDelete() {
  clearTimeout(paneDeleteTimer);
  paneDeleteTimer = null;
  paneDeleteSlug = "";
  setPaneDeleteConfirm(false);
}

function paneDeleteProfile() {
  if (!S.instance) return;
  const target = S.instance.slug;
  const armed = paneDeleteSlug === target;
  const name = S.instance.name || target;
  resetPaneDelete();
  if (!armed) {
    paneDeleteSlug = target;
    setPaneDeleteConfirm(true);
    paneDeleteTimer = setTimeout(resetPaneDelete, 5000);
    setStatus(`Press "Confirm delete" again to permanently remove "${name}" — its worlds, mods and configs are deleted, shared versions stay.`);
    return;
  }
  call("delete", target).then(async (result) => {
    resetPaneDelete();
    if (result.state) applyState(result.state);
    else await refreshState();
    if (result.message) setStatus(result.message);
  });
}

const importState = { scan: null, path: "", picker: null,
                      fallbackVersion: "", loaderKey: null,
                      loaderVersion: null };

function syncImportSelectAll() {
  const button = $("#btn-import-all");
  if (!button) return;
  const picker = importState.picker;
  const all = picker && picker.total > 0
    && picker.selected.size === picker.total;
  button.textContent = all ? "Clear all" : "Select all";
  button.disabled = !picker || picker.total === 0;
}

function openImportModal(path, scan, fallbackVersion, loaderKey, loaderVersion) {
  const modal = $("#import-modal");
  if (!modal) {
    runImport(path, scan.name, null, fallbackVersion, loaderKey, loaderVersion);
    return;
  }
  importState.scan = scan;
  importState.path = path;
  importState.picker = null;
  importState.fallbackVersion = fallbackVersion;
  importState.loaderKey = loaderKey;
  importState.loaderVersion = loaderVersion;
  const fileLabel = String(path || "").split(/[\\/]/).pop() || "modpack";
  const formatLabel = {
    modrinth: "Modrinth modpack",
    curseforge: "CurseForge modpack",
    prism: "Prism instance",
    zip: "Zip archive",
  }[scan.format] || "Modpack";
  const sub = $("#import-subtitle");
  if (sub) sub.textContent = `${fileLabel} · ${formatLabel}`;
  const nameInput = $("#import-name");
  if (nameInput) {
    nameInput.value = scan.name
      || fileLabel.replace(/\.(mrpack|zip)$/i, "");
  }
  const meta = $("#import-meta");
  if (meta) {
    meta.replaceChildren();
    const addChip = (label, value) => {
      if (!value) return;
      const chip = document.createElement("span");
      chip.className = "pack-chip";
      const strong = document.createElement("strong");
      strong.textContent = label;
      chip.append(strong, document.createTextNode(String(value)));
      meta.appendChild(chip);
    };
    const mc = scan.minecraft || fallbackVersion || "";
    addChip("Minecraft", mc || "?");
    if (scan.loader) {
      const label = LOADER_LABELS[scan.loader] || scan.loader;
      addChip(label, scan.loader_version || "");
    }
  }
  const list = $("#import-files");
  list.replaceChildren();
  const entries = (scan.files || []).map((entry) => ({ ...entry }));
  importState.picker = createPackFileList(list, entries, {
    countEl: $("#import-count"),
    onChange: syncImportSelectAll,
    emptyText: "This archive has no extra files.",
  });
  syncImportSelectAll();
  const submit = $("#btn-import-submit");
  if (submit) submit.disabled = false;
  modal.classList.remove("hidden");
  document.body.classList.add("optimize-open");
  nameInput?.focus({ preventScroll: true });
}

function closeImportModal() {
  const modal = $("#import-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  const optimizeOpen = $("#optimize-modal")
    && !$("#optimize-modal").classList.contains("hidden");
  const exportOpen = $("#export-modal")
    && !$("#export-modal").classList.contains("hidden");
  if (!optimizeOpen && !exportOpen) {
    document.body.classList.remove("optimize-open");
  }
}

async function importModpack() {
  if (S.busy === "import") return;
  const picked = await call("pick_modpack");
  if (picked.cancelled) {
    setStatus("Import cancelled.");
    return;
  }
  if (!picked.ok) {
    setStatus(picked.error || "Could not open the file picker.", true);
    return;
  }
  if (editSlug) resetCreateMode();
  const fallbackVersion = versions.selected
    || (S.instance ? S.instance.base : "");
  const key = LOADER_KEYS[loaderSel] || null;
  const build = key && builds.selected >= 0
    ? builds.list[builds.selected].version : null;
  setStatus("Reading the modpack…");
  const scan = await call("scan_modpack", picked.path);
  if (!scan || !scan.ok) {
    setStatus((scan && scan.error) || "Could not read the modpack.", true);
    return;
  }
  openImportModal(picked.path, scan, fallbackVersion, key, build);
}

async function runImport(path, name, files, fallbackVersion, loaderKey,
                         loaderVersion) {
  if (S.busy === "import") return;
  S.busy = "import";
  syncBusy();
  setStatus("Importing the modpack — this can take a few minutes…");
  const options = { name: name || "", files: files };
  const result = await call("import_modpack", path,
                            fallbackVersion, loaderKey, loaderVersion,
                            null, null, options);
  S.busy = "";
  syncBusy();
  if (result && result.ok) {
    if (result.state) applyState(result.state);
    else await refreshState();
    setStatus(result.message || "Modpack imported.");
    setScreen("profiles");
  } else {
    setStatus((result && result.error) || "Could not import the modpack.",
              true);
  }
}

function submitImport() {
  const state = importState;
  if (!state.scan || S.busy === "import") return;
  const name = ($("#import-name")?.value || "").trim();
  const files = state.picker ? Array.from(state.picker.selected) : null;
  closeImportModal();
  runImport(state.path, name, files, state.fallbackVersion,
            state.loaderKey, state.loaderVersion);
}

(function initImportUi() {
  const modal = $("#import-modal");
  if (!modal) return;
  $("#btn-import-close")?.addEventListener("click", closeImportModal);
  $("#btn-import-cancel")?.addEventListener("click", closeImportModal);
  modal.querySelectorAll("[data-import-close]")
    .forEach((node) => node.addEventListener("click", closeImportModal));
  $("#btn-import-submit")?.addEventListener("click", submitImport);
  $("#btn-import-all")?.addEventListener("click", () => {
    const picker = importState.picker;
    if (!picker) return;
    const all = picker.total > 0 && picker.selected.size === picker.total;
    picker.setAll(!all);
    syncImportSelectAll();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) {
      closeImportModal();
    }
  });
})();

function appendCreateLog(line) {
  createLogLines.push(line);
  const log = $("#create-log");
  log.classList.remove("hidden");
  log.appendChild(canvasText(line));
  log.scrollTop = log.scrollHeight;
  showCreateCopyButton();
}

function clearCreateLog() {
  createLogLines.length = 0;
  const log = $("#create-log");
  if (log) {
    log.replaceChildren();
    log.classList.add("hidden");
  }
  hideCreateCopyButton();
}
