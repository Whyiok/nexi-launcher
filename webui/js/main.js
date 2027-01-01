"use strict";

/* ---------------------------------------------------------------- wiring */

let bound = false;

/* A console is a module the user can fold away: the log stays mounted and
   keeps updating, only its body is hidden and the card shrinks to its header. */
function closeBuildMore() {
  const menu = $("#build-more-menu");
  const button = $("#btn-build-more");
  if (!menu) return;
  menu.hidden = true;
  if (button) button.setAttribute("aria-expanded", "false");
}

function toggleBuildMore() {
  const menu = $("#build-more-menu");
  const button = $("#btn-build-more");
  if (!menu || !button) return;
  const open = menu.hidden;
  menu.hidden = !open;
  button.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) resetPaneDelete();
}

function toggleConsole(button) {
  const selector = button.dataset.consoleToggle;
  const target = $(selector);
  if (!target) return;
  const hidden = !target.classList.contains("console-collapsed");
  target.classList.toggle("console-collapsed", hidden);
  const module = target.closest(".log-card, .settings-card, .detail-pane");
  if (module) module.classList.toggle("module-collapsed", hidden);
  // The same console can have a toggle in more than one place.
  $$(`[data-console-toggle="${selector}"]`).forEach((node) => {
    node.setAttribute("aria-expanded", String(!hidden));
    node.classList.toggle("on", hidden);
    node.title = hidden ? "Show console" : "Hide console";
    const label = node.querySelector("span");
    if (label) label.textContent = hidden ? "Show console" : "Hide console";
  });
}

/* The new-build chooser is a centred dialog rather than a menu hanging off the
   rail: it is a decision between two large, self-explanatory options. */
function openNewBuildModal() {
  const modal = $("#new-build-modal");
  if (!modal) return;
  modal.classList.remove("hidden");
  const first = modal.querySelector(".choice-option");
  if (first) first.focus();
}

function closeNewBuildModal() {
  const modal = $("#new-build-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  const button = $("#btn-new-profile");
  if (button) button.focus();
}

/* Typing in the mods search box searches shortly after the user stops. */
let modSearchTimer = 0;

function scheduleModSearch() {
  clearTimeout(modSearchTimer);
  modSearchTimer = setTimeout(() => {
    modSearchTimer = 0;
    mods.searchedKey = "";
    searchMods(false, true);
  }, 200);
}

function syncWindowMaximized(maximized) {
  const button = $("#btn-win-max");
  if (!button) return;
  const use = button.querySelector("use");
  if (use) setIconHref(use, maximized ? "i-restore" : "i-max");
  button.title = maximized ? "Restore" : "Maximize";
  button.setAttribute("aria-label", button.title);
}

async function toggleWindowMaximize() {
  const result = await call("window_toggle_maximize");
  if (result && result.ok) syncWindowMaximized(!!result.maximized);
}

/* Restarting is the quickest way to apply settings that are read at startup.
   The window disappears first; the backend helper starts the new process once
   this one has exited. */
async function restartLauncher() {
  const button = $("#btn-restart-launcher");
  if (button) {
    if (button.disabled) return;
    button.disabled = true;
  }
  try {
    const result = await call("launcher_restart");
    if (!result || !result.ok) {
      throw new Error((result && result.error) || "Could not restart the launcher.");
    }
  } catch (error) {
    if (button) button.disabled = false;
    setStatus(error && error.message ? error.message : String(error), true);
  }
}

/* Reloading the page re-reads style.css, scripts and plugins without stopping
   the backend or a running game. */
function reloadInterface() {
  const button = $("#btn-reload-ui");
  if (button) {
    if (button.disabled) return;
    button.disabled = true;
  }
  window.location.reload();
}

/* Maximizing through Win+Up or by dragging to the top of the screen never
   goes through our button, so the glyph is refreshed from the real window
   state whenever the window changes size. */
let maximizedSyncTimer = 0;

function queueMaximizedSync() {
  clearTimeout(maximizedSyncTimer);
  maximizedSyncTimer = setTimeout(async () => {
    const result = await call("window_state");
    if (result && result.ok) syncWindowMaximized(!!result.maximized);
  }, 120);
}

async function pickCreateIcon() {
  const result = await call("pick_image", "icon");
  if (result.cancelled) return;
  if (result.error) {
    setStatus(result.error, true);
    return;
  }
  createIconPath = result.path || "";
  setStatus("Icon selected.");
}

async function pickCreateBanner() {
  const result = await call("pick_image", "banner");
  if (result.cancelled) return;
  if (result.error) {
    setStatus(result.error, true);
    return;
  }
  createBannerPath = result.path || "";
  setStatus("Background selected.");
}

function copyLogToClipboard(selector) {
  const log = $(selector);
  if (!log) return;
  const text = log.textContent || "";
  if (!text.trim()) {
    setStatus("Log is empty.");
    return;
  }
  copyStatusText(text).then((ok) => {
    if (ok) setStatus("Logs copied to clipboard.");
  });
}

function showCreateCopyButton() {
  const btn = $("#btn-copy-create-log");
  if (btn) btn.classList.remove("hidden");
}

function hideCreateCopyButton() {
  const btn = $("#btn-copy-create-log");
  if (btn) btn.classList.add("hidden");
}

/* Drag a .mrpack/.zip onto the window to import it as a new profile, or a
   .zip world while the Worlds pane is open. WebView2 gives the page the file
   bytes but not the path, so archives are base64-encoded and handed to
   import_modpack_upload / world_import_upload. */
function bindModpackDrop() {
  const overlay = $("#drop-overlay");
  if (!overlay) return;
  const MAX_BYTES = 96 * 1024 * 1024;
  let depth = 0;
  const hasFiles = (event) => !!event.dataTransfer
    && Array.from(event.dataTransfer.types || []).includes("Files");
  const hide = () => {
    depth = 0;
    overlay.classList.add("hidden");
  };
  // While the Worlds pane is the open one, a dropped archive is a world.
  const worldTarget = () => typeof screen !== "undefined"
    && screen === "profiles" && typeof detail !== "undefined" && detail
    && detail.pane === "worlds" && typeof S !== "undefined" && !!S.instance;
  const setOverlayCopy = (world) => {
    const title = overlay.querySelector(".drop-overlay-title");
    const sub = overlay.querySelector(".drop-overlay-sub");
    if (title) title.textContent = world ? "Drop a world to import"
      : "Drop a modpack to install";
    if (sub) sub.textContent = world
      ? ".zip, .rar or .7z — it unpacks into this profile"
      : ".mrpack or .zip — it becomes a new profile";
  };

  window.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth += 1;
    setOverlayCopy(worldTarget());
    overlay.classList.remove("hidden");
  });
  window.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("dragleave", (event) => {
    if (!hasFiles(event)) return;
    depth -= 1;
    if (depth <= 0) hide();
  });
  window.addEventListener("drop", async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    hide();
    const file = event.dataTransfer.files && event.dataTransfer.files[0];
    if (!file) return;
    if (worldTarget() && /\.(zip|rar|7z)$/i.test(file.name || "")) {
      if (typeof uploadWorldArchive === "function") uploadWorldArchive(file);
      return;
    }
    const name = file.name || "";
    if (!/\.(mrpack|zip)$/i.test(name)) {
      setStatus("Drop a .mrpack or .zip modpack.", true);
      return;
    }
    if (file.size > MAX_BYTES) {
      setStatus("That pack is over 96 MB — use Import modpack instead.", true);
      return;
    }
    setStatus(`Reading ${name}…`);
    let data = "";
    try {
      const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      data = url.slice(url.indexOf(",") + 1);
    } catch (error) {
      setStatus("Could not read that file.", true);
      return;
    }
    if (!data) {
      setStatus("Could not read that file.", true);
      return;
    }
    setStatus(`Importing ${name}…`);
    let result = null;
    try {
      result = await call("import_modpack_upload", name, data);
    } catch (error) {
      result = { ok: false, error: String(error) };
    }
    if (result && result.ok) {
      setStatus(result.message || "Modpack imported.");
      if (typeof refreshState === "function") await refreshState();
      if (result.state && typeof applyState === "function") {
        applyState(result.state);
      }
    } else {
      setStatus((result && result.error) || "Could not import that modpack.",
                true);
    }
  });
}

function bind() {
  if (bound) return;
  bound = true;
  upgradeSelects();
  initStatusHistory();
  initCreateModal();
  // The selected build is only highlighted while the launcher window is the
  // one in front; alt-tabbing away drops the highlight.
  const setWindowActive = (active) => {
    document.documentElement.classList.toggle("window-inactive", !active);
  };
  window.addEventListener("focus", () => setWindowActive(true));
  window.addEventListener("blur", () => {
    setWindowActive(false);
    if (typeof hideProfileTip === "function") hideProfileTip();
  });
  setWindowActive(document.hasFocus());
  /* The top-bar search opens the full search palette with a morph from the
     bar itself; typing then happens in the palette. */
  const quickSearch = $("#search-quick");
  if (quickSearch) {
    const quickBar = quickSearch.closest(".topbar-search") || quickSearch;
    quickBar.addEventListener("click", () => openSearch("", quickBar));
    quickSearch.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        openSearch(quickSearch.value.trim(), quickBar);
        quickSearch.value = "";
      } else if (event.key === "Escape") {
        quickSearch.value = "";
        quickSearch.blur();
      }
    });
  }
  $("#btn-win-min").addEventListener("click", () => call("window_minimize"));
  $("#btn-win-max").addEventListener("click", toggleWindowMaximize);
  $("#btn-win-close").addEventListener("click", () => call("window_close"));
  const navBack = $("#btn-nav-back");
  const navForward = $("#btn-nav-forward");
  if (navBack) navBack.addEventListener("click", goBack);
  if (navForward) navForward.addEventListener("click", goForward);
  const dragRegion = $(".titlebar-drag");
  if (dragRegion) dragRegion.addEventListener("dblclick", toggleWindowMaximize);
  $$("[data-window-resize]").forEach((node) => {
    node.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      call("window_resize", node.dataset.windowResize);
    });
  });
  // Delegated on the document: the main tabs can live in the top bar or in
  // the left builds rail depending on Appearance → Tab position.
  document.addEventListener("click", (event) => {
    const pop = $("#account-popover");
    // composedPath is captured when the click starts: a row inside the modal
    // may re-render itself (switching accounts) before the event reaches the
    // document, leaving event.target detached from the popover.
    if (pop && !pop.classList.contains("hidden")
        && !event.composedPath().includes(pop)
        && !event.target.closest(".skin-tab")) {
      closeAccountPopover();
    }
    const tab = event.target.closest(".tab[data-screen]");
    if (tab && !tab.disabled) {
      // The account head in the rail opens a compact popover instead of
      // taking over the Settings screen.
      if (tab.classList.contains("skin-tab")) {
        event.preventDefault();
        toggleAccountPopover(tab);
        return;
      }
      if (editSlug) resetCreateMode();
      setScreen(tab.dataset.screen);
    }
  });

  $("#btn-new-profile").addEventListener("click", openNewBuildModal);
  $("#new-build-modal").addEventListener("click", (event) => {
    if (event.target.closest("[data-new-build-close]")) {
      closeNewBuildModal();
      return;
    }
    const item = event.target.closest("[data-new-build]");
    if (!item) return;
    const action = item.dataset.newBuild;
    closeNewBuildModal();
    if (action === "import") importModpack();
    else if (action === "browse") openBrowser("modpack");
    else {
      resetCreateMode();
      setScreen("create");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const popover = $("#account-popover");
    if (popover && !popover.classList.contains("hidden")) {
      event.preventDefault();
      closeAccountPopover();
      return;
    }
    const modal = $("#new-build-modal");
    if (!modal || modal.classList.contains("hidden")) return;
    event.preventDefault();
    closeNewBuildModal();
  });
  $("#home-play").addEventListener("click", homePlay);
  const homeNewBuild = $("#home-new-build");
  if (homeNewBuild) homeNewBuild.addEventListener("click", openNewBuildModal);
  const homeBuilds = $("#home-builds");
  if (homeBuilds) {
    homeBuilds.addEventListener("click", (event) => {
      const play = event.target.closest("[data-home-play]");
      if (play) {
        event.stopPropagation();
        homeStart(play.dataset.homePlay);
        return;
      }
      const row = event.target.closest("[data-slug]");
      if (row) selectHomeBuild(row.dataset.slug);
    });
    homeBuilds.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.target.closest("button")) return;
      const row = event.target.closest("[data-slug]");
      if (!row) return;
      event.preventDefault();
      selectHomeBuild(row.dataset.slug);
    });
  }
  const homeCardClick = (event) => {
    // The launch button starts the card directly; the row itself only
    // selects it, so a stray click cannot begin a launch.
    const launch = event.target.closest("[data-launch-kind]");
    if (launch) {
      if (launch.dataset.launchKind === "server") {
        homePlayServer(launch.dataset.slug, launch.dataset.server);
      } else {
        homePlayWorld(launch.dataset.slug, launch.dataset.world);
      }
      return;
    }
    const serverRow = event.target.closest(".home-pick[data-server]");
    if (serverRow) {
      selectHomeServer(serverRow.dataset.slug, serverRow.dataset.server,
                       serverRow.dataset.name);
      return;
    }
    const worldRow = event.target.closest(".home-pick[data-world]");
    if (worldRow) selectHomeWorld(worldRow.dataset.slug, worldRow.dataset.world);
  };
  for (const id of ["home-favorites", "home-servers", "home-worlds"]) {
    const box = $("#" + id);
    if (box) box.addEventListener("click", homeCardClick);
  }
  $("#btn-empty-create").addEventListener("click", () => {
    resetCreateMode();
    setScreen("create");
  });
  $("#profile-list").addEventListener("scroll", () => {
    hideProfileTip();
    hideProfileMenu();
  });
  $("#profile-list").addEventListener("pointerdown", profileDragStart);
  window.addEventListener("resize", () => {
    hideProfileTip();
    hideProfileMenu();
    updateAllSegFills(true);
    updateAllSegHovers();
    queueMaximizedSync();
    if (typeof resizeHomePanorama === "function") resizeHomePanorama();
  });

  $("#account-list").addEventListener("click", (event) => {
    const use = event.target.closest("button[data-account-use]");
    if (use) {
      selectAccount(use.dataset.accountUse);
      return;
    }
    const remove = event.target.closest("button[data-account-remove]");
    if (remove) removeAccount(remove.dataset.accountRemove);
  });
  $("#account-list").addEventListener("pointerdown", accountDragStart);

  $("#theme-grid").addEventListener("click", (event) => {
    const option = event.target.closest("[data-theme-option]");
    if (option) {
      const theme = option.dataset.themeOption;
      changeTheme(theme);
      // Show custom color picker if custom theme is selected
      const picker = $("#custom-color-picker");
      if (picker) picker.style.display = theme === "custom" ? "block" : "none";
    }
  });
  
  const applyColorBtn = $("#apply-custom-color");
  if (applyColorBtn) {
    applyColorBtn.addEventListener("click", applyCustomColor);
  }
  $("#design-grid").addEventListener("click", (event) => {
    const option = event.target.closest("[data-design-option]");
    if (option) changeDesign(option.dataset.designOption);
  });
  $("#mode-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-mode-option]");
    if (option) changeMode(option.dataset.modeOption);
  });
  $("#lang-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-lang-option]");
    if (option) changeLanguage(option.dataset.langOption);
  });
  $("#winter-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-winter-option]");
    if (option) changeWinter(option.dataset.winterOption === "on");
  });
  $("#brand-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-brand-option]");
    if (option) changeHideBrand(option.dataset.brandOption === "hide");
  });
  $("#nav-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-nav-option]");
    if (option) changeNavPosition(option.dataset.navOption);
  });
  $("#builds-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-builds-option]");
    if (option) changeBuildsPosition(option.dataset.buildsOption);
  });
  $("#header-seg").addEventListener("click", (event) => {
    const option = event.target.closest("[data-header-option]");
    if (option) changeHeaderPosition(option.dataset.headerOption);
  });
  $("#pet-switch").addEventListener("click", togglePet);
  $("#btn-pick-background").addEventListener("click", pickBackground);
  $("#btn-clear-background").addEventListener("click", clearBackground);
  $("#background-history").addEventListener("click", (event) => {
    const option = event.target.closest("[data-background-file]");
    if (option) useBackground(option.dataset.backgroundFile, "history");
  });
  $("#background-history").addEventListener("contextmenu", (event) => {
    const option = event.target.closest("[data-background-file]");
    if (!option) return;
    event.preventDefault();
    removeBackground(option.dataset.backgroundFile);
  });
  $("#background-defaults").addEventListener("click", (event) => {
    const option = event.target.closest("[data-background-file]");
    if (option) useBackground(option.dataset.backgroundFile, "default");
  });
  $("#btn-open-background-folder").addEventListener("click",
    openBackgroundDefaultsFolder);
  $("#btn-refresh-backgrounds").addEventListener("click", refreshBackgrounds);
  $("#btn-pane-banner").addEventListener("click", setProfileBanner);
  $("#btn-pane-clear-banner").addEventListener("click", clearProfileBanner);
  $("#btn-play").addEventListener("click", play);
  $("#btn-stop").addEventListener("click", () => {
    const slug = S.instance ? S.instance.slug : "";
    if (slug && isInstanceStopping(slug)) openKillConfirm();
    else stopGame();
  });
  $("#btn-restart").addEventListener("click", restartGame);
  $("#profile-menu").addEventListener("click", async (event) => {
    const item = event.target.closest("[data-profile-action]");
    if (!item || item.disabled) return;
    const action = item.dataset.profileAction;
    const slug = menuSlug;
    if (action === "delete") {
      /* Kept open: the first click arms the confirmation, the second one
         deletes. Selecting the profile here would re-render the list and close
         the menu, so deletion addresses the slug directly. */
      onDelete(slug);
      return;
    }
    hideProfileMenu();
    await selectProfileSilently(slug);
    runProfileMenuAction(action);
  });
  document.addEventListener("mousedown", (event) => {
    const menu = $("#profile-menu");
    if (!menu || !menu.classList.contains("open")) return;
    if (event.target.closest("#profile-menu")) return;
    if (event.target.closest(".profile-card")) return;
    // Clicking anywhere else in the UI (Home panel, sidebar, etc.) closes the menu.
    hideProfileMenu();
  });
  document.addEventListener("keydown", (event) => {
    const viewer = $("#shot-viewer");
    if (viewer && !viewer.classList.contains("hidden")) {
      if (event.key === "Escape") {
        hideShotViewer();
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        stepShot(-1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        stepShot(1);
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomShot(1.25);
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomShot(1 / 1.25);
        return;
      }
      if (event.key === "0") {
        event.preventDefault();
        resetShotZoom();
      }
      return;
    }
    if (event.key !== "Escape") return;
    closeNewBuildModal();
    hideProfileMenu();
  });
  window.addEventListener("blur", hideProfileMenu);

  $("#detail-tabs").addEventListener("click", (event) => {
    const tab = event.target.closest(".detail-tab");
    if (tab) setDetailPane(tab.dataset.pane);
  });
  $("#btn-pane-update-all").addEventListener("click", updatePaneMods);
  $("#pane-mods-select-all").addEventListener("change", toggleAllPaneMods);
  $("#btn-pane-conflicts").addEventListener("click",
    () => checkModConflicts({ manual: true }));
  $("#btn-pane-browse-mods").addEventListener("click", () => openBrowser("mod"));
  $("#btn-pane-browse-rp").addEventListener("click",
    () => openBrowser("resourcepack"));
  $("#btn-pane-browse-shaders").addEventListener("click",
    () => openBrowser("shader"));
  $("#btn-pane-browse-datapacks").addEventListener("click",
    () => openBrowser("datapack"));
  $("#btn-pane-open-mods").addEventListener("click", () =>
    call("open_instance", "mods"));
  $("#btn-pane-open-rp").addEventListener("click", () =>
    call("open_instance", "resourcepacks"));
  $("#btn-pane-open-shaders").addEventListener("click", () =>
    call("open_instance", "shaderpacks"));
  $("#btn-pane-open-datapacks").addEventListener("click", () =>
    call("open_instance", "datapacks"));
  $("#btn-pane-backup").addEventListener("click", backupWorlds);
  $("#btn-pane-open-worlds").addEventListener("click", () =>
    call("open_instance", "worlds"));
  $("#btn-pane-restore").addEventListener("click", openWorldBackups);
  $("#btn-pane-import-world").addEventListener("click", importWorld);
  $("#btn-pane-add-server").addEventListener("click", addServer);
  $("#btn-pane-ping").addEventListener("click", refreshServerPings);
  $("#btn-pane-modpack-update").addEventListener("click",
    confirmModpackUpdate);
  $("#btn-pane-open-shots").addEventListener("click", () =>
    call("open_instance", "screenshots"));
  $("#shot-viewer").addEventListener("click", (event) => {
    if (event.target.closest("[data-shot-close]")) hideShotViewer();
  });
  $("#btn-pane-open-game").addEventListener("click", () => call("open", "game"));
  $("#btn-pane-edit").addEventListener("click", openEditProfile);
  $("#btn-apply-version").addEventListener("click", applyVersionChange);
  $("#edit-version").addEventListener("change", () => {
    vedit.mc = $("#edit-version").value;
    loadEditBuilds();
    syncVersionEditor();
  });
  $("#edit-loader").addEventListener("change", () => {
    vedit.loader = $("#edit-loader").value;
    vedit.build = "";
    loadEditBuilds();
  });
  $("#edit-build").addEventListener("change", () => {
    vedit.build = $("#edit-build").value;
    syncVersionEditor();
  });
  $("#btn-pane-optimize").addEventListener("click", optimizeProfile);
  $("#pane-jvm-preset").addEventListener("change", (event) => {
    setPaneJvmPreset(event.target.value);
  });
  $("#btn-pane-settings").addEventListener("click", () => setScreen("settings"));
  $("#btn-pane-mods").addEventListener("click", () => openBrowser("mod"));
  $("#btn-pane-logs").addEventListener("click", () => setDetailPane("logs"));
  $("#btn-pane-duplicate").addEventListener("click", duplicateProfile);
  $("#btn-pane-template").addEventListener("click", saveBuildTemplate);
  $("#btn-pane-shortcut").addEventListener("click", createProfileShortcut);
  $("#btn-more-shortcut").addEventListener("click", createProfileShortcut);
  const settingsTemplateSave = $("#btn-template-save");
  if (settingsTemplateSave) {
    settingsTemplateSave.addEventListener("click", saveSettingsTemplate);
  }
  const settingsTemplateInput = $("#template-save-input");
  if (settingsTemplateInput) {
    settingsTemplateInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveSettingsTemplate();
      }
    });
  }
  if (typeof bindInstanceFolderControls === "function") {
    bindInstanceFolderControls();
  }
  $("#btn-pane-backup-worlds").addEventListener("click", backupWorlds);
  $("#btn-pane-verify").addEventListener("click", verifyFiles);
  $("#btn-pane-delete").addEventListener("click", paneDeleteProfile);
  $("#btn-side-settings").addEventListener("click", () => {
    setScreen("profiles");
    setDetailPane("settings");
  });
  $("#btn-side-open-folder").addEventListener("click", () => call("open", "game"));
  $("#btn-side-copy").addEventListener("click", duplicateProfile);
  $("#btn-side-delete").addEventListener("click", () => {
    paneDeleteProfile();
    if (!paneDeleteSlug) closeBuildMore();
  });
  $("#btn-build-more").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleBuildMore();
  });
  $("#build-more-menu").addEventListener("click", (event) => {
    if (event.target.closest("#btn-more-shortcut")) closeBuildMore();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest("#build-more")) closeBuildMore();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeBuildMore();
  });
  $("#btn-pane-icon").addEventListener("click", setProfileIcon);
  $("#btn-pane-clear-icon").addEventListener("click", clearProfileIcon);
  $("#pane-ram-down").addEventListener("click", () => changePaneRam(-1));
  $("#pane-ram-up").addEventListener("click", () => changePaneRam(1));
  $("#pane-account").addEventListener("change", (event) => {
    changePaneAccount(event.target.value || "");
  });

  $("#btn-pick-java").addEventListener("click", pickJava);
  $("#btn-auto-java").addEventListener("click", useAutoJava);
  const downloadJavaBtn = $("#btn-download-java");
  if (downloadJavaBtn) {
    downloadJavaBtn.addEventListener("click", openJavaDownloadModal);
  }
  const javaModal = $("#java-download-modal");
  if (javaModal) {
    javaModal.addEventListener("click", (event) => {
      if (event.target.closest("[data-java-modal-close]")) {
        closeJavaDownloadModal();
      }
    });
    const javaModalClose = $("#btn-java-modal-close");
    if (javaModalClose) {
      javaModalClose.addEventListener("click", closeJavaDownloadModal);
    }
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && javaDownloadState.open) {
        event.preventDefault();
        closeJavaDownloadModal();
      }
    });
  }
  $("#java-path").addEventListener("keydown", (event) => {
    if (event.key === "Enter") applyJavaPath();
  });
  $("#java-path").addEventListener("change", applyJavaPath);
  for (const id of ["default-gui-scale", "default-particles", "default-fps",
                    "default-language", "default-apply-on-launch"]) {
    $("#" + id).addEventListener("change", queueGameDefaultsSave);
  }
  for (const id of ["default-fov", "default-distance",
                    "default-brightness", "default-sensitivity"]) {
    const input = $("#" + id);
    input.addEventListener("input", renderDefaultsValues);
    input.addEventListener("change", queueGameDefaultsSave);
  }
  $("#btn-apply-defaults").addEventListener("click", applyGameDefaults);
  $("#btn-open-shared").addEventListener("click", () => call("open_shared"));

  $("#btn-ms-cancel").addEventListener("click", msCancel);
  const msCopy = $("#btn-ms-copy");
  if (msCopy) msCopy.addEventListener("click", copyMsCode);
  $("#btn-ms-open").addEventListener("click", openMsLoginModal);
  $("#ms-login-modal").addEventListener("click", (event) => {
    if (event.target.closest("[data-ms-close]")) closeMsLoginModal();
  });
  $("#btn-account-popover-manage").addEventListener("click", () => {
    closeAccountPopover();
    setScreen("settings");
    setSettingsTab("account", true);
  });
  const closeFromPopover = $("#btn-account-popover-close");
  if (closeFromPopover) closeFromPopover.addEventListener("click", closeAccountPopover);
  const addFromPopover = $("#btn-account-popover-add");
  if (addFromPopover) {
    addFromPopover.addEventListener("click", () => {
      closeAccountPopover();
      openMsLoginModal();
    });
  }
  // Skins page and the skin editor dialog.
  const skinEdit = $("#btn-skin-edit");
  if (skinEdit) skinEdit.addEventListener("click", openSkinEditModal);
  const skinEditModal = $("#skin-edit-modal");
  if (skinEditModal) {
    skinEditModal.addEventListener("click", (event) => {
      if (event.target.closest("[data-skin-edit-close]")
          || event.target === skinEditModal) {
        closeSkinEditModal();
      }
    });
  }
  const skinTexture = $("#btn-skin-texture");
  if (skinTexture) {
    skinTexture.addEventListener("click", async () => {
      await chooseSkin();
      renderSkinEditor();
    });
  }
  const skinArms = $("#skin-edit-arms");
  if (skinArms) {
    skinArms.addEventListener("click", async (event) => {
      const button = event.target.closest("button[data-skin-variant]");
      if (!button) return;
      await changeSkinVariant(button.dataset.skinVariant);
      renderSkinEditor();
    });
  }
  const skinSave = $("#btn-skin-save");
  if (skinSave) {
    skinSave.addEventListener("click", async () => {
      skinSave.classList.add("busy");
      try {
        await saveSkinFromEditor();
      } finally {
        skinSave.classList.remove("busy");
      }
    });
  }
  $("#skin-library-seg")?.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-skin-variant]");
    if (!button) return;
    await changeSkinVariant(button.dataset.skinVariant);
    renderSkinEditor();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    closeSkinAccountMenu();
    const modal = $("#skin-edit-modal");
    if (modal && !modal.classList.contains("hidden")) {
      event.preventDefault();
      closeSkinEditModal();
      event.stopImmediatePropagation();
      return;
    }
    closeAccountPopover();
  });
  document.addEventListener("keydown", (event) => {
    const modal = $("#ms-login-modal");
    if (event.key !== "Escape" || !modal || modal.classList.contains("hidden")) {
      return;
    }
    event.preventDefault();
    closeMsLoginModal();
  });
  // Sign-in with the Nexi site, the site profile, friends and shared builds
  // are wired by the site module; the flag there turns all of it on or off.
  initSiteModule();

  $("#version-search").addEventListener("input", () => {
    clearTimeout(versions.searchTimer);
    versions.searchTimer = setTimeout(renderVersions, 160);
  });
  $("#btn-show-all-versions").addEventListener("click", () => {
    versions.showAll = !versions.showAll;
    renderVersions();
    const count = versions.rows.length;
    screenStatus("create", count
      ? `${count} versions — pick one`
      : "No versions match the search.", !count);
  });
  $("#btn-refresh-versions").addEventListener("click", () => loadVersions(true));
  $("#loader-seg").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-loader]");
    if (button) setLoader(button.dataset.loader);
  });
  $("#btn-refresh-builds").addEventListener("click", () => {
    if (loaderSel === "Vanilla") {
      screenStatus("create", "Choose a mod loader first.", true);
      return;
    }
    if (versions.selected) loadBuilds();
  });
  $("#btn-create").addEventListener("click", createProfile);
  $("#btn-cancel-create").addEventListener("click", () => {
    call("cancel");
    screenStatus("create", "Cancelling — stopping downloads…");
  });
  const clearCreateBtn = $("#btn-clear-create-log");
  if (clearCreateBtn) clearCreateBtn.addEventListener("click", clearCreateLog);

  $("#source-seg").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-source]");
    if (button) setBrowserSource(button.dataset.source);
  });
  $("#mods-loader").addEventListener("change", () => {
    setBrowserLoader($("#mods-loader").value);
  });
  $("#mods-version").addEventListener("change", () => {
    const game = $("#mods-version").value || "";
    if (mods.game === game) return;
    mods.viewSeq += 1;
    mods.searchSeq += 1;
    mods.busy = false;
    mods.searchActive = false;
    mods.pendingSearch = null;
    mods.loadingMore = false;
    mods.game = game;
    resetRowStatusState();
    updateScreenHeads();
    mods.searchedKey = "";
    searchMods();
  });
  document.addEventListener("mousedown", (event) => {
    const open = $(".vsel.open");
    if (!open || event.target.closest(".vsel")) return;
    closeVsel(open);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    closeVsel($(".vsel.open"));
  });
  $("#kind-seg").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-kind]");
    if (button) setBrowserKind(button.dataset.kind);
  });
  $("#btn-mod-search").addEventListener("click", () => {
    clearTimeout(modSearchTimer);
    modSearchTimer = 0;
    mods.searchedKey = "";
    searchMods(false, true);
  });
  $("#mods-query").addEventListener("input", scheduleModSearch);
  $("#mods-query").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      clearTimeout(modSearchTimer);
      modSearchTimer = 0;
      mods.searchedKey = "";
      searchMods(false, true);
    }
  });
  $("#btn-mod-install").addEventListener("click", installMod);
  const pickVersion = $("#btn-mod-select-version");
  if (pickVersion) {
    pickVersion.addEventListener("click", () => {
      const hit = mods.selected >= 0 ? mods.hits[mods.selected] : null;
      if (hit) openInstallVersionPicker(hit);
    });
  }
  $("#btn-mod-uninstall").addEventListener("click", uninstallMod);
  $("#btn-mod-open-page").addEventListener("click", openModPage);
  $("#btn-mod-page-close").addEventListener("click", () => closeModPage());
  $("#btn-mod-page-close-x").addEventListener("click", () => closeModPage());
  $("#mod-page-overlay").addEventListener("click", (event) => {
    if (event.target.closest("[data-mod-page-close]")) closeModPage();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && mods.fullOpen) {
      event.preventDefault();
      closeModPage();
    }
  });
  $("#mod-list").addEventListener("scroll", maybeLoadMore);
  $("#btn-open-mods-folder").addEventListener("click", () => {
    const tpl = typeof modsTemplateTarget === "function"
      ? modsTemplateTarget() : null;
    if (tpl) {
      call("template_open_folder", tpl.id);
      return;
    }
    if (mods.kind === "resourcepack") call("open_instance", "resourcepacks");
    else if (mods.kind === "shader") call("open_instance", "shaderpacks");
    else call("open", "mods");
  });
  const backTemplate = $("#btn-mods-back-template");
  if (backTemplate) {
    backTemplate.addEventListener("click", () => {
      if (typeof returnToTemplateBrowser === "function") {
        returnToTemplateBrowser();
      }
    });
  }

  $("#loaders-seg").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-loader]");
    if (!button || S.busy === "loaders") return;
    if (button.dataset.loader === lb.label) return;
    lb.label = button.dataset.loader;
    setSeg("#loaders-seg", lb.label);
    lb.key = "";
    loadLoaderBuilds();
  });
  $("#btn-refresh-loader-builds").addEventListener("click", () => {
    lb.key = "";
    loadLoaderBuilds();
  });
  $("#btn-install-loader").addEventListener("click", installLoader);
  $("#btn-cancel-loader").addEventListener("click", () => {
    call("cancel");
    screenStatus("loaders", "Cancelling…");
  });
  const clearLoaderBtn = $("#btn-clear-loader-log");
  if (clearLoaderBtn) clearLoaderBtn.addEventListener("click", clearLoaderLog);
  $("#btn-open-loader-folder").addEventListener("click", () => call("open", "game"));

  $$("[data-console-toggle]").forEach((button) => {
    button.addEventListener("click", () => toggleConsole(button));
  });
  // "Copy logs" buttons mark their target log with data-copy-log; the click is
  // delegated because the consoles are rebuilt and the same button also lives
  // in several panes.
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-copy-log]");
    if (button) copyLogToClipboard(button.dataset.copyLog);
  });
  $("#btn-open-logs-folder").addEventListener("click", () =>
    call("open", "launcher_logs"));
  $("#btn-open-log-file").addEventListener("click", () =>
    call("open", "launcher_log"));

  $("#btn-net-check").addEventListener("click", runNetworkCheck);
  $("#btn-net-copy").addEventListener("click", copyNetReport);

  $("#btn-create-icon").addEventListener("click", pickCreateIcon);
  $("#btn-create-banner").addEventListener("click", pickCreateBanner);


  if (typeof bindCrashScreen === "function") bindCrashScreen();
  if (typeof bindFiles === "function") bindFiles();
  bindModpackDrop();
  if (typeof bindWorldDrop === "function") bindWorldDrop();
  bindNetworkSettings();
  if (typeof bindUpdate === "function") bindUpdate();

  $("#btn-open-game-log-folder").addEventListener("click", () =>
    call("open_instance", "logs"));
  const shareGameLogs = $("#btn-share-game-logs");
  if (shareGameLogs) shareGameLogs.addEventListener("click", () =>
    shareLogOnMclogs("game", shareGameLogs));
  const shareLauncherLogs = $("#btn-share-launcher-logs");
  if (shareLauncherLogs) shareLauncherLogs.addEventListener("click", () =>
    shareLogOnMclogs("launcher", shareLauncherLogs));
  $("#game-log-console").addEventListener("scroll", () => {
    const el = $("#game-log-console");
    gameLogs.stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
  });
  $("#log-console").addEventListener("scroll", () => {
    const el = $("#log-console");
    logs.stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
  });

  const skinAccount = $("#skin-account-toggle");
  if (skinAccount) {
    skinAccount.addEventListener("click", toggleSkinAccountMenu);
  }
  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest(".skin-name-pick")) closeSkinAccountMenu();
  });
  document.addEventListener("pointermove", trackSkinPointer);
  const resetSkinAim = () => {
    skinView.targetYaw = 0;
    skinView.targetPitch = 0;
    kickSkinView();
  };
  document.addEventListener("mouseleave", resetSkinAim);
  document.addEventListener("pointerleave", resetSkinAim);
  const skinCanvas = $("#skin-canvas");
  if (skinCanvas) {
    skinCanvas.addEventListener("pointerdown", skinDragStart);
    skinCanvas.addEventListener("pointermove", skinDragMove);
    skinCanvas.addEventListener("pointerup", skinDragEnd);
    skinCanvas.addEventListener("pointercancel", skinDragEnd);
  }
  const skinHistoryClear = $("#btn-skin-history-clear");
  if (skinHistoryClear) {
    skinHistoryClear.addEventListener("click", clearSkinHistory);
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    closeAccountPopover();
    if (screen !== "profiles") setScreen("profiles");
  });

  window.__go = setScreen;
}

let pollBusy = false;

async function pollOnce() {
  if (pollBusy) return;
  pollBusy = true;
  const result = await call("poll");
  pollBusy = false;
  if (!result || !result.events) return;
  for (const event of result.events) handleEvent(event);
  if (typeof result.busy === "string" && result.busy !== S.busy) {
    S.busy = result.busy;
    syncBusy();
    syncMods();
    syncLoaders();
  }
}

/* Callbacks queued until the splash has fully faded out. The heavy first-paint
   work (warming every tab) runs from here instead of during the fade, which is
   what made the end of the loading animation stutter. */
const bootSplashWaiters = [];
let bootSplashGone = false;
let bootSplashHiding = false;
/* The panorama and the pet are paused while the splash is on screen: starting
   them during the fade made the end of the launch animation stutter. */
let bootSplashBlocking = true;

function flushBootSplashWaiters() {
  for (const fn of bootSplashWaiters.splice(0)) {
    try {
      fn();
    } catch (err) {
      console.error(err);
    }
  }
}

function whenBootSplashHidden(fn) {
  if (bootSplashGone || !document.querySelector("#boot-splash")) {
    fn();
    return;
  }
  bootSplashWaiters.push(fn);
}

/* The splash stays until the home screen has its data, with a short minimum so
   it reads as a launch animation instead of a flash.

   The fade must not depend on timers alone: WebView2 can sit on the first
   frames while the window is being created, so a fixed timeout used to remove
   the overlay before the animation ever painted. The fade therefore waits for
   the document to be visible and for a real animation frame, and only a late
   safety timer (after the animation started) removes the overlay outright. */
function finishBootSplash() {
  if (bootSplashGone) return;
  bootSplashGone = true;
  bootSplashBlocking = false;
  const splash = $("#boot-splash");
  if (splash) splash.remove();
  flushBootSplashWaiters();
  // Home was rendered behind the splash without its animations; start them
  // now that the overlay is gone.
  if (screen === "home" && typeof startHomePanorama === "function") {
    startHomePanorama();
  }
}

function hideBootSplash() {
  if (bootSplashGone || bootSplashHiding) return;
  bootSplashHiding = true;
  const splash = $("#boot-splash");
  if (!splash) {
    finishBootSplash();
    return;
  }
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    finishBootSplash();
  };
  // The CSS transition is the source of truth; `transitionend` removes the
  // layer as soon as the fade is done, and a timer covers the case where the
  // transition never fires (occluded window, reduced motion, WebView quirk).
  splash.addEventListener("transitionend", (event) => {
    if (event.target === splash && event.propertyName === "opacity") remove();
  });
  const startFade = () => {
    if (removed) return;
    splash.classList.add("done");
    window.setTimeout(remove, 650);
  };
  /* WebView2 may not paint frames while the window is being created. Wait for
     a real frame so the fade starts on screen, but never wait long: a hidden
     window still has to get rid of the overlay. */
  const hold = Math.max(0, 250 - performance.now());
  window.setTimeout(() => {
    let started = false;
    const run = () => {
      if (started) return;
      started = true;
      startFade();
    };
    requestAnimationFrame(() => requestAnimationFrame(run));
    window.setTimeout(run, 350);
  }, hold);
}

/* The splash must never wait on one slow bridge call forever: the UI can show
   cached data and receive the real state when the call eventually resolves. */
function bootTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch((err) => {
      console.error(err);
      return false;
    }),
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
}

async function boot() {
  if (booted) return;
  if (!api()) return;
  booted = true;
  try {
    bind();
    bindSettingsTabs();
    setSettingsTab(settingsTab, true);
    bindLogsTabs();
    setLogsTab(logsTab, true);
    initSegHover();
    initSegResize();
    initSideResize();
    initPanelResizers();
    // Start with the compact sidebar navigation before saved settings arrive;
    // a user who chose the top bar or a wider rail is moved once state loads.
    applyNavPosition("left");
    applySideWidth(SIDE_MIN_WIDTH, { sync: false });

    // Load UI cache first so we can show cached data immediately.
    await bootTimeout(loadUICache(), 2500);
    await bootTimeout(refreshState(), 5000);
    // Mount the plugin UI before the splash fades: their tabs, pet and panel
    // roots are then already in the DOM the moment the interface is visible,
    // instead of popping in a moment after the launcher opens.
    if (typeof initPlugins === "function") {
      await bootTimeout(initPlugins(), 5000);
    }
    setScreen("home");

    if (!S.instances.length) {
      setStatus("Create a profile to get started.");
    } else {
      setStatus("Ready.");
    }
  } catch (err) {
    console.error(err);
  } finally {
    hideBootSplash();
  }

  // Warm the other tabs and start polling only once the splash is gone, so the
  // fade stays smooth.
  whenBootSplashHidden(() => {
    preloadScreens();
    queueMaximizedSync();
    if (typeof maybeShowWelcome === "function") maybeShowWelcome();
    setInterval(pollOnce, 160);
  });

  // Network check runs even later (only if no results cached).
  if (typeof autoNetworkCheck === "function") {
    setTimeout(autoNetworkCheck, 2000);
  }
}

bind();
// Never let the splash trap the UI if a boot step stalls.
window.setTimeout(hideBootSplash, 12000);
if (window.pywebview && window.pywebview.api) boot();
window.addEventListener("pywebviewready", boot);
