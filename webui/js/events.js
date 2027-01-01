"use strict";

/* --------------------------------------------------------------- events */

/* The backend watches the mods folder. Coalesce its events so a burst of
   file writes causes one reload, and wait for the launcher's own download to
   finish before reading the folder back. */
let modsReloadTimer = 0;
function queueModsReload(slug) {
  window.clearTimeout(modsReloadTimer);
  modsReloadTimer = window.setTimeout(() => {
    if (!S.instance || String(slug || "") !== String(S.instance.slug || "")) {
      return;
    }
    if (S.busy === "mods") {
      queueModsReload(slug);
      return;
    }
    if (typeof loadProfileContents === "function") {
      loadProfileContents(true, true);
    }
  }, 280);
}

function handleEvent(ev) {
  switch (ev.t) {
    case "status":
      if (typeof launchTaskMessage === "function" && !ev.screen && ev.text) {
        launchTaskMessage(ev.text);
      }
      if (typeof optimizeHandleStatus === "function") {
        optimizeHandleStatus(ev);
      }
      if (ev.screen === "create") screenStatus("create", ev.text, ev.error);
      else if (ev.screen === "loaders") setLoaderStatus(ev.text, ev.error);
      else if (ev.screen === "mods") screenStatus("mods", ev.text, ev.error);
      else if (ev.screen === "update") setUpdateStatus(ev.text, ev.error);
      else setStatus(ev.text, ev.error);
      break;
    case "mods_changed":
      queueModsReload(ev.slug);
      break;
    case "log":
      if (ev.channel === "create") appendCreateLog(ev.line);
      else if (ev.channel === "loaders") appendLoaderLog(ev.line);
      break;
    case "progress":
      if (S.busy === "update") setUpdateProgress(ev.value, ev.total);
      else setProgress(ev.value, ev.total);
      if (typeof noteLauncherBusy === "function") {
        noteLauncherBusy(S.busy, "");
        noteLauncherProgress(ev.value, ev.total);
      }
      if (typeof renderLauncherActivity === "function") renderLauncherActivity();
      break;
    case "busy":
      S.busy = Array.isArray(ev.active) ? (ev.active.at(-1) || "")
        : (ev.on ? ev.task : "");
      if (typeof noteLauncherBusy === "function") {
        noteLauncherBusy(S.busy, Array.isArray(ev.active) ? "" : (ev.label || ""));
      }
      movingProgress("#loader-progress", S.busy === "loaders");
      movingProgress("#create-progress",
        !!S.busy && S.busy !== "loaders" && S.busy !== "update");
      // The file counter belongs to the task that is running right now.
      const createFiles = $("#create-progress-files");
      if (createFiles && S.busy !== "create") createFiles.textContent = "";
      const loaderFiles = $("#loader-progress-files");
      if (loaderFiles && S.busy !== "loaders") loaderFiles.textContent = "";
      if (S.busy === "update") setUpdateProgress(0, 0);
      else if (!S.busy) hideUpdateProgress();
      syncBusy();
      syncMods();
      syncLoaders();
      break;
    case "refresh":
      refreshState();
      if (typeof maybeReloadHome === "function") maybeReloadHome();
      break;
    case "msauth":
      if (ev.status === "device") {
        if (typeof showMsDevice === "function") {
          showMsDevice(ev.user_code, ev.verification_uri);
        }
        setStatus("Waiting for Microsoft sign-in…");
      } else if (ev.status === "ok") {
        msFlow.active = false;
        msFlow.pending = false;
        setStatus(`Signed in as ${ev.name}.`);
        fillAccount();
        if (typeof closeMsLoginModal === "function") closeMsLoginModal();
        refreshState();
      } else if (ev.status === "error") {
        msFlow.active = false;
        msFlow.pending = false;
        setStatus(ev.message || "Microsoft sign-in failed.", true);
        fillAccount();
        if (typeof closeMsLoginModal === "function") closeMsLoginModal();
      } else if (ev.status === "cancelled" || ev.status === "signed_out") {
        msFlow.active = false;
        msFlow.pending = false;
        fillAccount();
        if (typeof closeMsLoginModal === "function") closeMsLoginModal();
        setStatus(ev.status === "signed_out"
          ? "Microsoft account removed."
          : "Microsoft sign-in cancelled.");
      }
      break;
    case "nexi_link":
      if (typeof siteModuleEnabled === "function" && !siteModuleEnabled()) break;
      if (ev.ok) {
        if (typeof showNexiLinkPrompt === "function") showNexiLinkPrompt(ev);
      } else {
        showErrorToast(ev.error || "The link from the site has expired.",
          "Nexi link");
      }
      break;
    case "nexi_skin":
      if (typeof siteModuleEnabled === "function" && !siteModuleEnabled()) break;
      if (ev.ok) {
        if (typeof openSkinFromSite === "function") openSkinFromSite(ev);
      } else {
        showErrorToast(ev.error || "Could not load the skin from the site.",
          "Nexi skin");
      }
      break;
    case "nexi_login":
      if (ev.status !== "waiting") {
        const browserBtn = document.getElementById("btn-nexi-browser");
        if (browserBtn) browserBtn.disabled = false;
      }
      if (ev.status === "waiting") {
        friendsState.waiting = true;
        friendsStatus("Waiting for you to sign in in the browser…");
        renderFriendsGate();
      } else if (ev.status === "ok") {
        friendsState.waiting = false;
        friendsStatus("");
        if (ev.state) applyState(ev.state);
        else refreshState();
        if (screen === "home") loadFriends();
        if (typeof loadSharedAvailable === "function") loadSharedAvailable();
        setStatus(`Signed in to Nexi as ${ev.name || "your account"}.`);
      } else if (ev.status === "error") {
        friendsState.waiting = false;
        renderFriendsGate();
        friendsStatus(ev.message || "Browser sign-in failed.", true);
        setStatus(ev.message || "Browser sign-in failed.", true);
      } else if (ev.status === "cancelled") {
        friendsState.waiting = false;
        renderFriendsGate();
        friendsStatus("");
        setStatus("Nexi sign-in cancelled.");
      }
      break;
    case "launch_stage":
      if (typeof setLaunchStage === "function") {
        setLaunchStage(ev.slug, ev.stage);
      }
      break;
    case "play": {
      const slug = ev.slug || (S.instance ? S.instance.slug : "");
      clearStarting(slug);
      if (ev.ok) {
        if (ev.starting) {
          markStarting(slug);
          if (typeof startLaunchTask === "function") startLaunchTask(slug);
        } else {
          markRunning(slug);
          if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
        }
        setStatus(ev.message || "Game started.");
      } else if (ev.cancelled) {
        clearStarting(slug);
        if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
        setStatus(ev.message || "Launch cancelled.");
      } else {
        clearRunning(slug);
        if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
        setStatus(ev.message || "Could not start the game.", true);
      }
      syncPlay();
      break;
    }
    case "gameproc": {
      const slug = ev.slug || (S.instance ? S.instance.slug : "");
      if (!ev.running) {
        clearRunning(slug);
        clearStarting(slug);
        if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
        syncPlay();
        // The save was written while playing, so the world order changes.
        if (typeof maybeReloadHome === "function") maybeReloadHome();
        if (ev.crashed) {
          if (ev.crash && typeof showCrashScreen === "function") {
            showCrashScreen(ev);
          } else {
            showErrorToast(ev.message || "Minecraft closed unexpectedly.",
                           "Game crash");
          }
        }
        if (ev.message) setStatus(ev.message, !!ev.crashed);
      }
      break;
    }
    default:
      break;
  }
  if (typeof dispatchPluginEvent === "function") dispatchPluginEvent(ev);
}

function setProgress(done, total) {
  const loader = S.busy === "loaders" || lb.busy;
  const count = loader ? $("#loader-progress-files") : $("#create-progress-files");
  if (!total) {
    movingProgress("#create-progress", false);
    movingProgress("#loader-progress", false);
    if (count) count.textContent = "";
    // A phase without a byte count (or a finished download) falls back to the
    // moving stripe while the task is still running.
    if (S.busy === "loaders" || lb.busy) movingProgress("#loader-progress", true);
    else if (S.busy) movingProgress("#create-progress", true);
    return;
  }
  const bar = loader ? $("#loader-progress") : $("#create-progress");
  bar.classList.remove("indeterminate");
  bar.style.width = `${Math.round((done / total) * 100)}%`;
  // Version downloads and loader installs report file counts, so the number
  // next to the bar is "how many files", not bytes.
  if (count) count.textContent = `${done} / ${total} files`;
}

function syncBusy() {
  const creating = S.busy === "create";
  const installing = S.busy === "loaders";
  // Downloads and installs run in the background. Lock only the control
  // that started the task, so browsing, edits, settings and launching stay
  // usable while something is being fetched.
  $("#btn-create").disabled = creating;
  $("#btn-refresh-versions").disabled = versions.loading;
  $("#btn-refresh-builds").disabled = builds.loading;
  $("#btn-cancel-create").classList.toggle("hidden", !creating);
  $("#btn-cancel-loader").classList.toggle("hidden", !installing);
  const installLoader = $("#btn-install-loader");
  installLoader.disabled = installing || lb.loading;
  gateControl(installLoader, lb.selected < 0
    ? "Choose a loader build first." : "");
  for (const id of ["btn-new-profile", "btn-empty-create",
                    "btn-import-modpack", "btn-pane-icon", "btn-pane-banner",
                    "btn-pane-edit", "btn-pick-background",
                    "btn-shared-publish", "btn-shared-save",
                    "btn-shared-sync", "btn-shared-unpublish"]) {
    const node = $("#" + id);
    if (node) node.disabled = false;
  }
  const updateMods = $("#btn-pane-update-all");
  if (updateMods) {
    updateMods.disabled = S.busy === "mods";
  }
  const ownTask = { duplicate: "duplicate", backup: "backup",
                    verify: "verify" };
  $$("#profile-menu [data-profile-action]").forEach((node) => {
    // Only an action that owns a running task is locked; everything else
    // stays clickable while the launcher is idle.
    const task = ownTask[node.dataset.profileAction];
    node.disabled = !!task && S.busy === task;
  });
  const clearIcon = $("#btn-pane-clear-icon");
  if (clearIcon) clearIcon.disabled = !S.instance || !S.instance.icon;
  const clearBanner = $("#btn-pane-clear-banner");
  if (clearBanner) {
    clearBanner.disabled = !S.instance || !S.instance.banner;
  }
  syncVersionEditor();
  syncPlay();
  if (typeof syncUpdate === "function") syncUpdate();
  if (typeof renderLauncherActivity === "function") renderLauncherActivity();
}
