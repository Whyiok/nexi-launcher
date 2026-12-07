"use strict";

/* -------------------------------------------------------------- profiles */

function hideProfileTip() {
  const tip = $("#profile-tip");
  if (tip) tip.classList.remove("show");
}

function showProfileTip(card, name) {
  const tip = $("#profile-tip");
  if (!tip) return;
  tip.textContent = name;
  tip.classList.add("show");
  const rect = card.getBoundingClientRect();
  const half = tip.offsetHeight / 2;
  const left = Math.min(rect.right + 10,
                        window.innerWidth - tip.offsetWidth - 8);
  const top = Math.min(Math.max(rect.top + rect.height / 2, half + 8),
                       window.innerHeight - half - 8);
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${top}px`;
}

let menuSlug = "";

/* Per-mod update state for the Mods pane: keyed by filename, refreshed after
   the profile contents load. `signature` avoids rechecking the catalogue when
   the installed files did not change. */
const paneUpdates = { slug: "", signature: "", map: {}, checked: false,
                      busy: false };
/* Latest conflict report for the Mods pane, plus the profile it belongs to.
   `signature` lets an automatic check skip work when the jars did not change,
   `visible` keeps the report hidden while the button still shows its state,
   `pending` remembers a check requested while another one was running. */
const conflictCheck = { slug: "", result: null, busy: false, signature: "",
                        visible: false, timer: 0, pending: false,
                        ignoredOpen: false };
const modPicker = { mod: null, open: false, busy: false };

/* Switching builds is optimistic: the rail highlights the clicked card right
   away and the backend catches up in the background. Only the newest click
   may apply its state, and the select calls are serialised so the backend
   always ends on the build the user picked last. */
let profileSelectSeq = 0;
let profileSelectChain = Promise.resolve();
/* The build the backend has actually selected. The rail and S.instance move
   ahead optimistically, so Play must compare against this before launching. */
let selectionConfirmed = "";

function queueProfileSelect(slug) {
  const next = profileSelectChain.then(() => call("select", slug));
  profileSelectChain = next.then(() => {}, () => {});
  return next;
}

function paintProfileSelection(slug) {
  $$("#profile-list .profile-card").forEach((card) => {
    card.classList.toggle("selected", card.dataset.slug === slug);
  });
}

function previewProfileSelection(slug) {
  const inst = S.instances.find((item) => item.slug === slug);
  if (!inst || !S.instance) return;
  S.selected = slug;
  S.instance = inst;
  S.ram = Number(inst.ram) || S.ram;
  paintProfileSelection(slug);
  // Defer fillDetail so the selection animation stays smooth.
  if (screen === "profiles") {
    detail.loading = true;
    renderDetailPanes();
    requestAnimationFrame(() => {
      fillDetail(inst, { load: false });
    });
  }
}

async function commitProfileSelection(slug) {
  if (!slug) return;
  const seq = ++profileSelectSeq;
  previewProfileSelection(slug);
  const result = await queueProfileSelect(slug);
  if (seq !== profileSelectSeq) return;
  if (result.state) applyState(result.state);
  else await refreshState();
}

function hideProfileMenu() {
  const menu = $("#profile-menu");
  menuSlug = "";
  if (!menu || !menu.classList.contains("open")) return;
  menu.classList.remove("open");
  resetDeleteConfirm();
}

function showProfileMenu(x, y, slug) {
  const menu = $("#profile-menu");
  if (!menu || !S.instance) return;
  hideProfileTip();
  resetDeleteConfirm();
  menuSlug = slug || S.selected;
  menu.classList.add("open");
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  syncBusy();
}

async function selectProfileSilently(slug) {
  if (!slug || !S.instance) return;
  if (S.instance.slug === slug && selectionConfirmed === slug) return;
  // A select may still be in flight (or the preview may have moved ahead of
  // the backend); wait for the backend before actions such as Play.
  await commitProfileSelection(slug);
}

function runProfileMenuAction(action) {
  switch (action) {
    case "open-folder": call("open", "game"); break;
    case "mods": openBrowser("mod"); break;
    case "logs":
      setScreen("profiles");
      setDetailPane("logs");
      break;
    case "icon": setProfileIcon(); break;
    case "edit": openEditProfile(); break;
    case "duplicate": duplicateProfile(); break;
    case "backup": backupWorlds(); break;
    case "verify": verifyFiles(); break;
    case "settings":
      /* The context menu belongs to the profile card, so its “Settings”
         opens that profile's settings pane — not the launcher settings. */
      setScreen("profiles");
      setDetailPane("settings");
      break;
    default: break;
  }
}

/* The rail is only rebuilt when the builds themselves change. A selection
   change just repaints the cards, so their grow/push animation is never cut
   short by a full re-render. */
let profilesKey = "";

/* Pointer drag reorders the rail. Writes are saved once the card settles, so
   the backend receives a single final order instead of every hover slot. */
const profileDrag = { card: null, startY: 0, grab: 0, shift: 0, active: false,
                      suppressClick: false };

function profileDragStart(event) {
  if (event.button !== 0) return;
  const card = event.target.closest(".profile-card");
  if (!card || !card.dataset.slug) return;
  profileDrag.card = card;
  profileDrag.startY = event.clientY;
  profileDrag.grab = event.clientY - card.getBoundingClientRect().top;
  profileDrag.shift = 0;
  profileDrag.active = false;
  document.addEventListener("pointermove", profileDragMove);
  document.addEventListener("pointerup", profileDragEnd);
  document.addEventListener("pointercancel", profileDragEnd);
}

function reorderProfileCard(list, card, before) {
  const tops = new Map();
  for (const el of list.querySelectorAll(".profile-card")) {
    tops.set(el, el.getBoundingClientRect().top);
  }
  if (before) list.insertBefore(card, before);
  else list.appendChild(card);
  for (const [el, top] of tops) {
    if (el === card) continue;
    const delta = top - el.getBoundingClientRect().top;
    if (Math.abs(delta) < 0.5) continue;
    el.style.transition = "none";
    el.style.transform = `translateY(${delta}px)`;
    requestAnimationFrame(() => {
      el.style.transition = "";
      el.style.transform = "";
    });
  }
}

function profileDragMove(event) {
  const card = profileDrag.card;
  if (!card || !card.isConnected) return;
  if (!profileDrag.active) {
    if (Math.abs(event.clientY - profileDrag.startY) < 5) return;
    profileDrag.active = true;
    hideProfileTip();
    hideProfileMenu();
    card.classList.add("dragging");
    document.body.classList.add("profile-dragging");
  }
  event.preventDefault();
  const list = $("#profile-list");
  if (!list) return;

  // Keep the card's visual top under the pointer.
  const targetTop = event.clientY - profileDrag.grab;
  let rect = card.getBoundingClientRect();
  profileDrag.shift += targetTop - rect.top;
  card.style.transform = `translateY(${profileDrag.shift}px)`;

  const center = targetTop + rect.height / 2;
  const cards = $$(".profile-card", list).filter((item) => item !== card);
  const before = cards.find((item) => {
    const box = item.getBoundingClientRect();
    return center < box.top + box.height / 2;
  }) || null;
  if (before ? card.nextElementSibling !== before : card.nextElementSibling) {
    reorderProfileCard(list, card, before);
    // The slot changed — offset the shift so the card does not jump.
    rect = card.getBoundingClientRect();
    profileDrag.shift += targetTop - rect.top;
    card.style.transform = `translateY(${profileDrag.shift}px)`;
  }

  const box = list.getBoundingClientRect();
  if (event.clientY < box.top + 28) list.scrollTop -= 12;
  else if (event.clientY > box.bottom - 28) list.scrollTop += 12;
}

function profileDragEnd() {
  document.removeEventListener("pointermove", profileDragMove);
  document.removeEventListener("pointerup", profileDragEnd);
  document.removeEventListener("pointercancel", profileDragEnd);
  const card = profileDrag.card;
  const active = profileDrag.active;
  profileDrag.card = null;
  profileDrag.active = false;
  profileDrag.shift = 0;
  document.body.classList.remove("profile-dragging");
  if (!card) return;
  card.classList.remove("dragging");
  if (!active) return;
  // The pointerup that ends a drag is followed by a click on the card; it must
  // not also switch the selected build.
  profileDrag.suppressClick = true;
  setTimeout(() => { profileDrag.suppressClick = false; }, 0);
  const order = $$("#profile-list .profile-card")
    .map((item) => item.dataset.slug).filter(Boolean);
  card.style.transition = "transform .18s var(--ease)";
  card.style.transform = "translateY(0)";
  setTimeout(() => {
    if (card.isConnected) {
      card.style.transition = "";
      card.style.transform = "";
    }
    const current = (S.instances || []).map((inst) => inst.slug);
    if (order.join("|") !== current.join("|")) reorderProfiles(order);
  }, 180);
}

async function reorderProfiles(order) {
  const result = await call("reorder_instances", order);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not reorder builds.", true);
    if (result && result.state) applyState(result.state);
    else await refreshState();
    return;
  }
  if (result.state) applyState(result.state);
}

function profilesSignature() {
  return S.instances.map((inst) => {
    const icon = inst.icon || "";
    return [inst.slug, inst.name, inst.base, inst.loader,
            inst.loader_version || "", inst.account || "",
            icon.length, icon.slice(-24)].join("\u0000");
  }).join("\u0001");
}

function renderProfiles() {
  hideProfileTip();
  hideProfileMenu();
  const key = profilesSignature();
  if (key !== profilesKey) {
    profilesKey = key;
    const list = $("#profile-list");
    list.replaceChildren();

    for (const inst of S.instances) {
      const card = elem("button", "profile-card");
      card.type = "button";
      card.dataset.slug = inst.slug;
      card.dataset.name = inst.name;
      const loader = inst.loader === "any"
        ? "vanilla" : (LOADER_LABELS[inst.loader] || inst.loader);
      card.title = `${inst.name} — Minecraft ${inst.base} · ${loader}`;
      if (inst.icon) {
        const img = new Image();
        img.className = "profile-icon";
        img.alt = "";
        img.decoding = "async";
        img.src = inst.icon;
        img.addEventListener("error", () => {
          img.remove();
          if (!card.querySelector(".profile-default-icon")) {
            card.insertBefore(defaultBuildIcon(), card.firstChild);
          }
        });
        card.appendChild(img);
      } else {
        card.appendChild(defaultBuildIcon());
      }
      // Hidden while the rail is narrow; the expanded rail shows the build
      // name and loader/version instead of only the icon.
      const body = elem("span", "profile-card-body");
      body.appendChild(elem("span", "profile-card-name", inst.name));
      body.appendChild(elem("span", "profile-card-meta",
                            `${loader} · ${inst.base}`));
      card.appendChild(body);
      card.addEventListener("click", () => selectInstance(inst.slug));
      card.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        hideProfileTip();
        showProfileMenu(event.clientX, event.clientY, inst.slug);
      });
      card.addEventListener("mouseenter", () => {
        if (!card.closest(".rail-wide")
            && !document.body.classList.contains("side-expanded")) {
          showProfileTip(card, inst.name);
        }
      });
      card.addEventListener("mouseleave", hideProfileTip);
      card.addEventListener("focus", () => {
        if (!card.closest(".rail-wide")
            && !document.body.classList.contains("side-expanded")) {
          showProfileTip(card, inst.name);
        }
      });
      card.addEventListener("blur", hideProfileTip);
      list.appendChild(card);
    }
  }
  paintProfileSelection(S.selected);

  const has = !!S.instance;
  $("#profile-empty").classList.toggle("hidden", has);
  $("#profile-detail").classList.toggle("hidden", !has);
  if (has) fillDetail(S.instance);
}

function fillDetailBanner(inst) {
  const banner = $("#detail-banner");
  const video = $("#detail-banner-video");
  const head = $("#detail-head");
  const showVideo = !!inst.banner && inst.banner_kind === "video";
  const showImage = !!inst.banner && !showVideo;
  if (banner) {
    if (showImage) {
      if (banner.getAttribute("src") !== inst.banner) banner.src = inst.banner;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
      banner.removeAttribute("src");
    }
  }
  if (video) {
    if (showVideo) {
      if (video.getAttribute("src") !== inst.banner) video.src = inst.banner;
      video.classList.remove("hidden");
      if (video.paused) video.play().catch(() => {});
    } else {
      video.classList.add("hidden");
      video.pause();
      video.removeAttribute("src");
    }
  }
  if (head) head.classList.toggle("has-banner", !!inst.banner);
  const clear = $("#btn-pane-clear-banner");
  if (clear) clear.disabled = !inst.banner;
}

function fillDetail(inst, options = {}) {
  $("#detail-name").textContent = inst.name;
  const loader = inst.loader === "any"
    ? "vanilla" : (LOADER_LABELS[inst.loader] || inst.loader);
  const loaderText = inst.loader_version
    ? `${loader} ${inst.loader_version}` : loader;
  $("#detail-meta").textContent = `Minecraft ${inst.base} · ${loaderText}`;
  $("#detail-path").textContent = inst.path;
  $("#detail-path").title = inst.path;
  $("#detail-badge").textContent = loader;
  fillDetailBanner(inst);
  $("#detail-playtime-text").textContent = formatPlaytime(inst.playtime);

  renderPaneAccount(inst);
  renderPaneJavaArgs(inst);
  $("#pane-ram-value").textContent = `${S.ram} GB`;
  $("#pane-java").textContent = S.java ? S.java.split(/[\\/]/).pop() : "Automatic";
  $("#pane-java").title = S.java || "Downloaded automatically for each version";
  $("#pane-java-hint").textContent = S.java
    ? "Custom executable from Settings" : "Downloaded automatically";
  $("#pane-version").textContent = `Minecraft ${inst.base} · ${loaderText}`;
  $("#pane-version-hint").textContent = inst.version;
  $("#pane-settings-sub").textContent = inst.name;
  $("#pane-path").textContent = inst.path;
  $("#pane-path").title = inst.path;

  const changed = detail.slug !== inst.slug;
  if (changed) {
    if (typeof resetPaneDelete === "function") resetPaneDelete();
    detail.slug = inst.slug;
    detail.contents = null;
    detail.loading = false;
    detail.pane = "mods";
    shots.key = "";
    conflictCheck.slug = "";
    conflictCheck.result = null;
    conflictCheck.signature = "";
    conflictCheck.visible = false;
    conflictCheck.pending = false;
    conflictCheck.ignoredOpen = false;
    if (conflictCheck.timer) {
      window.clearTimeout(conflictCheck.timer);
      conflictCheck.timer = 0;
    }
  }
  syncDetailTabs();
  fillVersionEditor();
  if (options.load !== false) {
    loadProfileContents();
    if (detail.pane === "screenshots") pollShots();
  }
  syncPlay();
}

const ACCOUNT_KINDS = {
  microsoft: "Microsoft", nexi: "Nexi",
};

/* The account select in Profile settings: one entry per account plus the
   launcher-wide active account as the default. */
function renderPaneAccount(inst) {
  const select = $("#pane-account");
  if (!select) return;
  const accounts = S.accounts || [];
  const active = accounts.find((account) => account.active)
    || accounts.find((account) => account.id === S.active_account) || null;
  select.replaceChildren();
  const fallback = document.createElement("option");
  fallback.value = "";
  fallback.textContent = active
    ? `Launcher default · ${active.name}` : "Launcher default";
  select.appendChild(fallback);
  for (const account of accounts) {
    const option = document.createElement("option");
    option.value = account.id;
    option.textContent =
      `${account.name} · ${ACCOUNT_KINDS[account.type] || account.type}`;
    select.appendChild(option);
  }
  const chosen = accounts.find((account) => account.id === inst.account);
  select.value = chosen ? chosen.id : "";
  select.disabled = !accounts.length;
  select.title = chosen
    ? `${chosen.name} · ${ACCOUNT_KINDS[chosen.type] || chosen.type}`
    : (active ? `Uses the active account: ${active.name}` : "");
}

/* The Java arguments field in Profile settings: per-build JVM arguments,
   stored in instance.json and added to the launch command after -Xmx/-Xms. */
const JVM_PRESET_HINTS = {
  aikar: "Aikar's flags — the usual G1GC tuning for modded Minecraft. Good for most builds.",
  g1: "A light G1GC setup for vanilla and lightly modded builds.",
  none: "No extra JVM flags; only the memory limits are passed to Java.",
  custom: "Custom arguments from the field above.",
};

function renderPaneJavaArgs(inst) {
  const field = $("#pane-java-args");
  if (!field) return;
  const stored = Array.isArray(inst.java_args)
    ? inst.java_args.join(" ") : "";
  if (document.activeElement !== field) field.value = stored;
  field.title = stored || "Extra JVM arguments for this build only.";
  const preset = $("#pane-jvm-preset");
  if (preset) {
    const key = inst.jvm_preset || "custom";
    preset.value = key;
    const hint = $("#pane-jvm-hint");
    if (hint) hint.textContent = JVM_PRESET_HINTS[key] || "";
    preset.title = JVM_PRESET_HINTS[key] || "";
  }
  const backup = $("#pane-auto-backup");
  if (backup) backup.checked = !!inst.auto_backup;
}

async function setPaneJvmPreset(value) {
  if (!S.instance || !value || value === "custom") return;
  const result = await call("instance_apply_jvm", value);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not apply the JVM preset.",
              true);
    if (S.instance) renderPaneJavaArgs(S.instance);
    return;
  }
  setStatus(result.message || "JVM preset applied.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function optimizeProfile() {
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  if (S.busy) {
    setStatus("Wait for the current task to finish.", true);
    return;
  }
  setStatus("Choosing memory and JVM flags…");
  const result = await call("instance_optimize");
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not optimize this profile.",
              true);
    return;
  }
  setStatus(result.message || "Profile optimized.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function exportProfile() {
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  if (S.busy) {
    setStatus("Wait for the current task to finish.", true);
    return;
  }
  setStatus("Collecting the profile…");
  const result = await call("export_profile");
  if (!result || !result.ok) {
    if (result && result.cancelled) {
      setStatus("Export cancelled.");
      return;
    }
    setStatus((result && result.error) || "Could not export the profile.",
              true);
    return;
  }
  setStatus(result.message || "Profile exported.");
  if (result.path) setStatus(`${result.message || "Profile exported"} ${result.path}`);
}

async function setPaneAutoBackup(enabled) {
  if (!S.instance) return;
  const result = await call("instance_set_auto_backup", !!enabled);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the backup option.",
              true);
    if (S.instance) renderPaneJavaArgs(S.instance);
    return;
  }
  setStatus(result.message || "Backup option saved.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

let paneJavaArgsTimer = 0;
function queuePaneJavaArgs() {
  if (!S.instance) return;
  clearTimeout(paneJavaArgsTimer);
  paneJavaArgsTimer = setTimeout(() => savePaneJavaArgs(), 800);
}

async function savePaneJavaArgs() {
  if (!S.instance) return;
  const field = $("#pane-java-args");
  if (!field) return;
  clearTimeout(paneJavaArgsTimer);
  const result = await call("instance_set_java_args", field.value || "");
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save Java arguments.",
              true);
    return;
  }
  setStatus(result.message || "Java arguments saved.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

function initPaneJavaArgs() {
  const field = $("#pane-java-args");
  if (!field) return;
  field.addEventListener("input", queuePaneJavaArgs);
  field.addEventListener("blur", () => {
    clearTimeout(paneJavaArgsTimer);
    savePaneJavaArgs();
  });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      field.blur();
    }
  });
  const backup = $("#pane-auto-backup");
  if (backup) {
    backup.addEventListener("change", () => setPaneAutoBackup(backup.checked));
  }
}

function syncDetailTabs() {
  $$("#detail-tabs .detail-tab").forEach((tab) => {
    tab.classList.toggle("on", tab.dataset.pane === detail.pane);
  });
  $$(".detail-pane").forEach((pane) => {
    pane.classList.toggle("on", pane.dataset.pane === detail.pane);
  });
  updateSegFill($("#detail-tabs"));
}

function setDetailPane(name) {
  detail.pane = name;
  syncDetailTabs();
  // Segmented controls inside the pane were hidden before this switch, so
  // their fills have to be measured again now. The pane rail itself keeps its
  // slide instead of snapping to the clicked item.
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") {
      updateAllSegFills(true, "#detail-tabs");
    }
  });
  if (name === "settings" && typeof loadSharedCard === "function") {
    setTimeout(() => loadSharedCard(), 200);
  }
  if (name === "settings" && typeof loadModpackBlock === "function") {
    setTimeout(() => loadModpackBlock(), 120);
  }
  if (name === "servers" && typeof loadServers === "function") {
    loadServers(true);
  }
  if (name === "logs") setTimeout(() => openGameLogs(), 200);
  else stopGameLogsTimer();
  if (name === "files" && typeof openFilesPane === "function") {
    openFilesPane();
  }
  if (name === "screenshots") {
    startShotsTimer();
    setTimeout(() => pollShots(), 200);
  } else {
    stopShotsTimer();
  }
  if (name === "versions" && typeof loadBuildVersions === "function") {
    loadBuildVersions(true);
  }
  if (name === "mods") scheduleConflictCheck();
  // Defer API call until after the pane transition finishes (200ms).
  if (!detail.contents) setTimeout(() => loadProfileContents(), 200);
}

async function loadProfileContents(force = false) {
  if (!S.instance) {
    detail.slug = "";
    detail.contents = null;
    detail.loading = false;
    renderDetailPanes();
    return;
  }
  const slug = S.instance.slug;
  if (paneUpdates.slug && paneUpdates.slug !== slug) {
    paneUpdates.slug = "";
    paneUpdates.signature = "";
    paneUpdates.map = {};
    paneUpdates.checked = false;
  }
  
  // Show cached contents immediately if available
  if (!force && uiCache.profileContents[slug]) {
    detail.slug = slug;
    detail.contents = uiCache.profileContents[slug];
    detail.loading = false;
    renderDetailPanes();
    resolveModIcons(slug);
    resolvePackIcons(slug);
    scheduleConflictCheck();
    // Still refresh in background
  } else if (!force && detail.contents && detail.slug === slug) {
    renderDetailPanes();
    refreshModUpdates(slug);
    scheduleConflictCheck();
    return;
  }
  
  detail.slug = slug;
  detail.loading = true;
  if (force) detail.contents = null;
  const seq = ++detail.request;
  renderDetailPanes();
  const result = await call("profile_contents", slug);
  if (seq !== detail.request || detail.slug !== slug) return;
  detail.loading = false;
  if (result && result.ok) {
    detail.contents = result;
    uiCache.profileContents[slug] = result;  // Update cache
    resolveModIcons(slug);
    resolvePackIcons(slug);
  } else {
    detail.contents = null;
    if (result && result.error) setStatus(result.error, true);
  }
  renderDetailPanes();
  refreshModUpdates(slug);
  scheduleConflictCheck();
}

function paneEmpty(text) {
  return elem("div", "pane-empty", text);
}

/* --------------------------------------------------------- screenshots */

function shotsSignature(items) {
  return (items || []).map((shot) =>
    `${shot.name}|${shot.size}|${shot.modified}|${shot.url}`).join("\n");
}

function renderShots() {
  const data = detail.contents;
  const loading = detail.loading && !data;
  const items = (data && data.screenshots) || [];
  const key = `${detail.slug}|${loading}|${shotsSignature(items)}`;
  if (key === shots.key) return;
  shots.key = key;
  const list = $("#pane-shots-list");
  $("#pane-shots-sub").textContent = data
    ? paneSub(items.length, "screenshot") : (loading ? "Loading…" : "—");
  list.replaceChildren();
  if (loading) {
    list.appendChild(paneEmpty("Reading the profile folder…"));
    return;
  }
  if (!items.length) {
    list.appendChild(paneEmpty(
      "No screenshots yet. Press F2 in game to take one."));
    return;
  }
  for (const shot of items) list.appendChild(shotCard(shot));
}

function shotCard(shot) {
  const card = elem("div", "shot");
  const open = elem("button", "shot-open");
  open.type = "button";
  open.title = `${shot.name}\n${fmtSize(shot.size)} · ${shot.modified}`;
  if (shot.url) {
    const img = new Image();
    img.className = "shot-thumb";
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.src = shot.url;
    img.addEventListener("error", () => {
      const placeholder = elem("div", "shot-thumb");
      img.replaceWith(placeholder);
    });
    open.appendChild(img);
  } else {
    open.appendChild(elem("div", "shot-thumb"));
  }
  open.appendChild(elem("span", "shot-name", shot.name));
  open.addEventListener("click", () => showShotViewer(shot));
  card.appendChild(open);
  const copy = elem("button", "shot-copy");
  copy.type = "button";
  copy.title = "Copy screenshot";
  copy.setAttribute("aria-label", "Copy screenshot");
  copy.appendChild(iconNode("i-copy"));
  copy.addEventListener("click", (event) => {
    event.stopPropagation();
    copyShot(shot);
  });
  card.appendChild(copy);
  return card;
}

function showShotViewer(shot) {
  shots.open = shot;
  const img = $("#shot-viewer-img");
  img.src = shot.url || "";
  img.alt = shot.name;
  $("#shot-viewer-name").textContent =
    `${shot.name} · ${fmtSize(shot.size)} · ${shot.modified}`;
  $("#btn-shot-open").disabled = !shot.url;
  $("#shot-viewer").classList.remove("hidden");
}

function hideShotViewer() {
  shots.open = null;
  $("#shot-viewer").classList.add("hidden");
  $("#shot-viewer-img").removeAttribute("src");
}

async function copyShot(shot) {
  if (!shot) return;
  const result = await call("screenshot_copy", shot.name);
  setStatus(result && result.ok
    ? (result.message || "Screenshot copied to the clipboard.")
    : ((result && result.error) || "Could not copy the screenshot."),
  !(result && result.ok));
}

/* New screenshots must appear right away, so the pane rechecks the folder
   while it is open. Only a changed list re-renders the grid, which keeps
   hovering, copying and scrolling untouched. */
function startShotsTimer() {
  stopShotsTimer();
  shots.timer = setInterval(pollShots, 1500);
}

function stopShotsTimer() {
  if (shots.timer) {
    clearInterval(shots.timer);
    shots.timer = null;
  }
}

async function pollShots() {
  if (screen !== "profiles" || detail.pane !== "screenshots" || !S.instance) {
    stopShotsTimer();
    return;
  }
  const slug = S.instance.slug;
  const result = await call("screenshot_list");
  if (!result || !result.ok) return;
  if (slug !== detail.slug || !detail.contents) return;
  const items = result.screenshots || [];
  const key = `${detail.slug}|false|${shotsSignature(items)}`;
  if (key === shots.key) return;
  detail.contents.screenshots = items;
  detail.contents.counts = Object.assign({}, detail.contents.counts, {
    screenshots: items.length,
  });
  renderShots();
}

async function resolvePackIcons(slug) {
  const result = await call("resolve_pack_icons", slug);
  if (!result || !result.ok || detail.slug !== slug || !detail.contents) return;
  const packs = result.packs || {};
  let changed = false;
  for (const key of ["resourcepacks", "shaderpacks"]) {
    for (const entry of detail.contents[key] || []) {
      const info = packs[entry.filename];
      if (!info) continue;
      if (info.title && info.title !== entry.title) entry.title = info.title;
      if (info.icon_url && info.icon_url !== entry.icon_url) {
        entry.icon_url = info.icon_url;
      }
      changed = true;
    }
  }
  if (changed) renderDetailPanes();
}

/* Modrinth knows the names and icons of installed mods; ask once per profile. */
async function resolveModIcons(slug) {
  if (!slug || iconsKey === slug) return;
  iconsKey = slug;
  const result = await call("resolve_mod_icons");
  if (!result.ok) {
    iconsKey = "";
    return;
  }
  if (detail.slug !== slug || !detail.contents) return;
  const map = result.projects || {};
  let changed = false;
  for (const mod of detail.contents.mods || []) {
    const info = map[mod.filename];
    if (!info) continue;
    if (info.title && info.title !== mod.title) mod.title = info.title;
    if (info.icon_url && !mod.icon_url) mod.icon_url = info.icon_url;
    if (!mod.project_id && info.project_id) mod.project_id = info.project_id;
    if (!mod.slug && info.slug) mod.slug = info.slug;
    changed = true;
  }
  if (changed) renderDetailPanes();
}

function paneSub(count, label) {
  return `${count} ${label}${count === 1 ? "" : "s"} in this profile`;
}

/* One line of facts under a mod name; rebuilt when the mod is switched. */
function modMetaText(mod, update) {
  const filename = String(mod.filename || "").replace(/\.disabled$/i, "");
  return [mod.version || filename,
          mod.enabled === false ? "switched off" : "",
          update && update.update_available
            ? `update available${update.latest_version
                ? ` (${update.latest_version})` : ""}` : "",
          mod.tracked ? "" : "untracked",
          fmtSize(mod.size)].filter(Boolean).join(" · ");
}

function syncModsSub() {
  const node = $("#pane-mods-sub");
  if (!node) return;
  const list = (detail.contents && detail.contents.mods) || [];
  if (!detail.contents) {
    node.textContent = detail.loading ? "Loading…" : "—";
    return;
  }
  const offCount = list.filter((mod) => mod.enabled === false).length;
  node.textContent = paneSub(list.length, "mod")
    + (offCount ? ` · ${offCount} off` : "");
}

/* Repaint a single mod row in place: the switch knob slides, the title and
   icon fade, and the pane keeps its scroll position. */
function paintModRow(mod) {
  const off = mod.enabled === false;
  if (mod._row) mod._row.classList.toggle("off", off);
  if (mod._switch) {
    const toggle = mod._switch;
    toggle.classList.toggle("on", !off);
    toggle.setAttribute("aria-checked", off ? "false" : "true");
    toggle.title = off ? "Enable this mod" : "Disable this mod";
    toggle.disabled = !!mods.busy;
  }
  if (mod._meta) {
    const text = modMetaText(mod, paneUpdates.map[mod.filename]);
    if (mod._meta.textContent !== text) mod._meta.textContent = text;
  }
  syncModsSub();
}

/* Compact icon action for a pane row: the icon alone, with its name shown
   underneath on hover (the same label the file toolbar uses). */
function rowActionButton(icon, title, onClick, danger = false) {
  const button = elem("button", "btn ghost pane-icon-btn quick files-tool row-act"
    + (danger ? " danger" : ""));
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.appendChild(iconNode(icon));
  button.appendChild(elem("span", "files-tool-label", title));
  button.addEventListener("click", onClick);
  return button;
}

function renderDetailPanes() {
  const data = detail.contents;
  const counts = (data && data.counts) || {};
  for (const key of ["mods", "resourcepacks", "shaderpacks", "worlds",
                     "screenshots"]) {
    const node = $("#count-" + key);
    if (node) node.textContent = data ? String(counts[key] || 0) : "–";
  }

  const loading = detail.loading && !data;

  const modsList = $("#pane-mods-list");
  modsList.replaceChildren();
  syncModsSub();
  renderConflictReport();
  syncConflictButton();
  if (loading) {
    modsList.appendChild(paneEmpty("Reading the profile folder…"));
  } else if (!counts.mods) {
    modsList.appendChild(paneEmpty(
      "No mods yet. Use Browse mods to install one."));
  } else {
    for (const mod of data.mods) {
      const row = elem("div", "pane-row");
      row.dataset.modFile = mod.filename;
      if (mod.enabled === false) row.classList.add("off");
      row.appendChild(modAvatar(mod));
      const update = paneUpdates.map[mod.filename];
      const text = elem("div", "pane-row-text");
      text.appendChild(elem("span", "pane-row-title", mod.title));
      const metaLine = elem("span", "pane-row-meta",
                            modMetaText(mod, update));
      text.appendChild(metaLine);
      row.appendChild(text);
      const actions = elem("div", "pane-row-actions");
      if (update && update.update_available && mod.enabled !== false) {
        const updateTitle = update.latest_version
          ? `Update to ${update.latest_version}` : "Update this mod";
        const updateButton = rowActionButton("i-refresh", updateTitle,
          () => updatePaneMod(mod));
        updateButton.classList.add("pane-row-update");
        updateButton.disabled = !!mods.busy;
        actions.appendChild(updateButton);
      }
      const change = rowActionButton("i-edit", "Choose version",
        () => openModVersions(mod));
      change.disabled = !!mods.busy;
      actions.appendChild(change);
      const button = rowActionButton("i-trash", "Uninstall",
        () => uninstallPaneMod(mod), true);
      button.disabled = !!mods.busy;
      actions.appendChild(button);
      const toggle = elem("button",
        "mod-switch" + (mod.enabled === false ? "" : " on"));
      toggle.type = "button";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked",
                          mod.enabled === false ? "false" : "true");
      toggle.title = mod.enabled === false
        ? "Enable this mod" : "Disable this mod";
      toggle.disabled = !!mods.busy;
      toggle.addEventListener("click", () => togglePaneMod(mod));
      actions.appendChild(toggle);
      row.appendChild(actions);
      // Keep live references so switching a mod off can repaint just this
      // row — rebuilding the list would skip the switch animation entirely.
      mod._row = row;
      mod._switch = toggle;
      mod._meta = metaLine;
      modsList.appendChild(row);
    }
  }

  renderPackPane("resourcepacks", "pane-rp-list", "pane-rp-sub",
                 data, loading, "No resource packs installed.");
  renderPackPane("shaderpacks", "pane-shaders-list", "pane-shaders-sub",
                 data, loading, "No shader packs installed.");
  renderPackPane("datapacks", "pane-datapacks-list", "pane-datapacks-sub",
                 data, loading, "No datapacks installed.");

  const worldsList = $("#pane-worlds-list");
  worldsList.replaceChildren();
  $("#pane-worlds-sub").textContent = data
    ? paneSub(counts.worlds || 0, "world") : (loading ? "Loading…" : "—");
  if (loading) {
    worldsList.appendChild(paneEmpty("Reading the profile folder…"));
  } else if (!counts.worlds) {
    worldsList.appendChild(paneEmpty(
      "No worlds yet. Start the game to create one."));
  } else if (typeof renderWorldRows === "function") {
    renderWorldRows(worldsList, data.worlds);
  } else {
    for (const world of data.worlds) {
      const row = elem("button", "pane-row");
      row.type = "button";
      row.title = "Open the world folder";
      const text = elem("div", "pane-row-text");
      text.appendChild(elem("span", "pane-row-title", world.name));
      text.appendChild(elem("span", "pane-row-meta",
        [fmtSize(world.size), world.modified].filter(Boolean).join(" · ")));
      row.appendChild(text);
      row.addEventListener("click", () =>
        call("open_instance", "worlds", world.name));
      worldsList.appendChild(row);
    }
  }

  renderShots();

  if (typeof renderServerPane === "function") renderServerPane();

  $("#btn-pane-clear-icon").disabled = !S.instance || !S.instance.icon;
  const browseMods = $("#btn-pane-browse-mods");
  if (browseMods) {
    browseMods.disabled = false;
    browseMods.title = "";
  }
  syncBusy();
}

function renderPackPane(kind, listId, subId, data, loading, emptyText) {
  const list = $("#" + listId);
  const entries = (data && data[kind]) || [];
  list.replaceChildren();
  $(`#${subId}`).textContent = data
    ? paneSub(entries.length, kind === "resourcepacks"
              ? "resource pack" : "shader pack")
    : (loading ? "Loading…" : "—");
  if (loading) {
    list.appendChild(paneEmpty("Reading the profile folder…"));
    return;
  }
  if (!entries.length) {
    list.appendChild(paneEmpty(emptyText));
    return;
  }
  if ((kind === "resourcepacks" || kind === "shaderpacks")
      && typeof renderPackManager === "function") {
    renderPackManager(kind, list, entries, data);
    return;
  }
  for (const entry of entries) {
    const row = elem("div", "pane-row");
    const title = entry.title || entry.name || "Pack";
    row.appendChild(avatarNode(entry.icon_url || "", title, "pane-icon"));
    const text = elem("div", "pane-row-text");
    text.appendChild(elem("span", "pane-row-title", title));
    text.appendChild(elem("span", "pane-row-meta",
      [entry.kind === "folder" ? "folder" : "pack",
       fmtSize(entry.size), entry.modified].filter(Boolean).join(" · ")));
    row.appendChild(text);
    list.appendChild(row);
  }
}

/* Drop one installed file from the cached profile contents and redraw only the
   panes. Removing a mod must not clear the screen and read the whole folder
   again — that looked like the page was refreshing and lost the scroll. */
function dropProfileContent(kind, filename) {
  const data = detail.contents;
  if (!data || !filename) return false;
  const key = kind === "resourcepack" || kind === "resourcepacks"
    ? "resourcepacks"
    : kind === "shader" || kind === "shaderpack" || kind === "shaderpacks"
      ? "shaderpacks" : "mods";
  const list = Array.isArray(data[key]) ? data[key] : null;
  if (!list) return false;
  const next = list.filter((item) => item.filename !== filename);
  if (next.length === list.length) return false;
  data[key] = next;
  if (data.counts) data.counts[key] = next.length;
  if (key === "mods") delete paneUpdates.map[filename];
  renderDetailPanes();
  return true;
}

async function uninstallPaneMod(mod) {
  if (!S.instance || mods.busy) return;
  const result = await call("mods_uninstall", mod.project_id || "",
                            mod.filename || "");
  if (!result.ok) {
    setStatus(result.error || "Could not remove the mod.", true);
    return;
  }
  setStatus(result.message || "Mod removed.");
  showNotice(mod.title || mod.filename, {
    title: contentNoticeTitle("mod", "removed"),
  });
  // Keep the open pane exactly where it was: remove just this row locally
  // instead of re-reading the folder (that reset the scroll and flashed the
  // empty "reading the profile folder" placeholders).
  const removed = dropProfileContent("mod", mod.filename);
  await refreshState();
  if (!removed) await loadProfileContents(true);
}

/* ------------------------------------------------- mod on/off & conflicts */

async function togglePaneMod(mod) {
  if (!S.instance || mods.busy || mod._toggling) return;
  const slug = S.instance.slug || "";
  const wasEnabled = mod.enabled !== false;
  const enabled = !wasEnabled;
  // Move the knob right away; the rename is a single cheap file operation,
  // so this only rolls back if the disk says no.
  mod._toggling = true;
  mod.enabled = enabled;
  paintModRow(mod);
  setStatus(`${enabled ? "Enabling" : "Disabling"} `
            + `${mod.title || mod.filename}…`);
  let result;
  try {
    result = await call("mods_toggle", mod.filename, enabled, slug);
  } finally {
    mod._toggling = false;
  }
  if (!S.instance || (S.instance.slug || "") !== slug) return;
  if (!result || !result.ok) {
    mod.enabled = wasEnabled;
    paintModRow(mod);
    setStatus((result && result.error) || "Could not switch the mod.", true);
    return;
  }
  const oldName = mod.filename;
  mod.enabled = result.enabled !== false;
  if (result.filename) mod.filename = result.filename;
  if (mod.filename !== oldName && paneUpdates.map[oldName]) {
    paneUpdates.map[mod.filename] = paneUpdates.map[oldName];
    delete paneUpdates.map[oldName];
  }
  if (mod.filename !== oldName || mod.enabled !== enabled) paintModRow(mod);
  setStatus(result.message || "Done.");
  scheduleConflictCheck();
}

function conflictSlug() {
  return S.instance ? String(S.instance.slug || "") : "";
}

function conflictSignature() {
  const mods = (detail.contents && detail.contents.mods) || [];
  return mods.map((mod) => [
    mod.filename, mod.enabled !== false ? 1 : 0, mod.size, mod.mtime,
    mod.mod_id, mod.loader, (mod.minecraft || []).join(","),
  ].join(":")).join("|");
}

function conflictProblems() {
  if (!conflictCheck.result || conflictCheck.slug !== conflictSlug()) {
    return [];
  }
  return conflictCheck.result.problems || [];
}

/* Keep the toolbar button in sync with the latest report: red with a count
   when something is wrong, neutral when the profile is clean. */
function syncConflictButton() {
  const button = $("#btn-pane-conflicts");
  if (!button) return;
  const problems = conflictProblems();
  const count = problems.length;
  const errors = problems.filter((problem) =>
    problem.severity === "error").length;
  const clean = !conflictCheck.busy && !!conflictCheck.result
    && conflictCheck.slug === conflictSlug() && count === 0;
  button.classList.toggle("danger", count > 0);
  button.classList.toggle("ghost", count === 0 && !clean);
  button.classList.toggle("clean", clean);
  button.classList.toggle("checking", !!conflictCheck.busy);
  const use = button.querySelector("use");
  if (use) use.setAttribute("href", clean ? "#i-check" : "#i-alert");
  const badge = $("#btn-pane-conflicts-count");
  if (badge) {
    badge.textContent = String(count);
    badge.classList.toggle("hidden", count === 0);
    badge.classList.toggle("error", errors > 0);
    badge.classList.toggle("warn", count > 0 && errors === 0);
  }
}

/* Repaint only the conflict surfaces: the toolbar button and the report box.
   The mods list itself is deliberately left alone — rebuilding it in the
   middle of a background scan made the pane flash and dropped the scroll
   position. */
function refreshConflictView() {
  syncConflictButton();
  renderConflictReport();
}

function scheduleConflictCheck(delay = 180) {
  if (!S.instance || !detail.contents) return;
  if (conflictCheck.timer) window.clearTimeout(conflictCheck.timer);
  conflictCheck.timer = window.setTimeout(() => {
    conflictCheck.timer = 0;
    if (conflictCheck.busy) {
      // A scan is already running. Run once more when it settles, so a mod
      // switched off mid-scan still ends up with a fresh report.
      conflictCheck.pending = true;
      return;
    }
    checkModConflicts();
  }, delay);
}

function renderConflictReport() {
  const box = $("#pane-conflicts");
  if (!box) return;
  const result = conflictCheck.result;
  if (!result || conflictCheck.slug !== conflictSlug()
      || !conflictCheck.visible) {
    box.classList.add("hidden");
    box.replaceChildren();
    return;
  }
  box.classList.remove("hidden");
  box.replaceChildren();
  const problems = result.problems || [];
  const ignored = result.ignored || [];
  const checked = Number(result.checked) || 0;
  const head = elem("div", "conflict-head " + (problems.length ? "bad" : "ok"));
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("class", "icon");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", problems.length ? "#i-alert" : "#i-check");
  icon.appendChild(use);
  head.appendChild(icon);
  head.appendChild(elem("span", "", problems.length
    ? `${problems.length} conflict${problems.length === 1 ? "" : "s"} `
      + `among ${checked} enabled mod${checked === 1 ? "" : "s"}`
    : `No conflicts in ${checked} enabled mod${checked === 1 ? "" : "s"}`));
  const headActions = elem("div", "pane-row-actions");
  const fixable = problems.some((problem) =>
    problem.disable && problem.disable.length
    && ["duplicate", "loader"].includes(problem.kind));
  if (fixable) {
    const fix = elem("button", "btn primary sm", "Fix duplicates & loaders");
    fix.type = "button";
    fix.disabled = conflictCheck.busy || !!mods.busy;
    fix.addEventListener("click", () => fixAllConflicts());
    headActions.appendChild(fix);
  }
  if (ignored.length) {
    const toggle = elem("button",
      "btn ghost sm conflict-ignored-toggle"
      + (conflictCheck.ignoredOpen ? " on" : ""),
      `Ignored (${ignored.length})`);
    toggle.type = "button";
    toggle.setAttribute("aria-expanded",
                        conflictCheck.ignoredOpen ? "true" : "false");
    toggle.title = "Show or hide ignored conflicts";
    toggle.addEventListener("click", () => {
      conflictCheck.ignoredOpen = !conflictCheck.ignoredOpen;
      renderConflictReport();
    });
    headActions.appendChild(toggle);
  }
  const close = elem("button",
    "btn ghost pane-icon-btn quick files-tool conflict-collapse");
  close.type = "button";
  close.title = "Hide";
  close.setAttribute("aria-label", "Hide");
  close.appendChild(iconNode("i-chev"));
  close.appendChild(elem("span", "files-tool-label", "Hide"));
  close.addEventListener("click", () => {
    conflictCheck.visible = false;
    renderConflictReport();
  });
  headActions.appendChild(close);
  head.appendChild(headActions);
  box.appendChild(head);

  const paintCard = (problem, muted) => {
    const card = elem("div", "conflict-card"
      + (problem.severity === "warning" ? " warning" : "")
      + (muted ? " ignored" : ""));
    const cardHead = elem("div", "conflict-card-head");
    cardHead.appendChild(elem("span", "conflict-card-title", problem.title));
    const cardActions = elem("div", "pane-row-actions");
    const locked = conflictCheck.busy || !!mods.busy;
    if (muted) {
      const restore = elem("button", "btn ghost sm", "Restore");
      restore.type = "button";
      restore.disabled = locked;
      restore.addEventListener("click", () => ignoreProblem(problem, false));
      cardActions.appendChild(restore);
    } else {
      if (problem.kind === "dependency") {
        const deps = elem("button", "btn primary sm", "Install dependencies");
        deps.type = "button";
        deps.disabled = locked;
        deps.addEventListener("click", () => installProblemDeps(problem));
        cardActions.appendChild(deps);
      } else if (problem.kind === "loader" || problem.kind === "version") {
        const change = elem("button", "btn primary sm", "Change version");
        change.type = "button";
        change.disabled = locked;
        change.addEventListener("click", () => changeProblemVersion(problem));
        cardActions.appendChild(change);
      }
      if (problem.disable && problem.disable.length) {
        const label = problem.kind === "duplicate"
          ? "Disable copies"
          : problem.kind === "dependency" ? "Disable mod" : "Disable";
        const button = elem("button", "btn ghost sm", label);
        button.type = "button";
        button.disabled = locked;
        button.addEventListener("click", () => fixConflictProblem(problem));
        cardActions.appendChild(button);
      }
      const ignore = elem("button", "btn ghost sm", "Ignore");
      ignore.type = "button";
      ignore.disabled = locked;
      ignore.title = "Hide this conflict until you restore it";
      ignore.addEventListener("click", () => ignoreProblem(problem, true));
      cardActions.appendChild(ignore);
    }
    if (cardActions.childNodes.length) cardHead.appendChild(cardActions);
    card.appendChild(cardHead);
    card.appendChild(elem("div", "conflict-card-detail", problem.detail || ""));
    const files = elem("div", "conflict-files");
    for (const name of problem.files || []) {
      files.appendChild(elem("span", "conflict-file"
        + (name === problem.keep ? " keep" : ""), name));
    }
    if (files.childNodes.length) card.appendChild(files);
    box.appendChild(card);
  };

  for (const problem of problems) paintCard(problem, false);
  if (conflictCheck.ignoredOpen) {
    for (const problem of ignored) paintCard(problem, true);
  }
}

async function checkModConflicts(options = {}) {
  const manual = options.manual === true;
  const force = options.force === true;
  if (!S.instance) return;
  if (conflictCheck.busy) {
    // A scan is already in flight. Do not cancel it, but remember that the
    // result will be stale by the time it lands.
    conflictCheck.pending = true;
    return;
  }
  const slug = conflictSlug();
  const signature = conflictSignature();
  if (!manual && !force && conflictCheck.result
      && conflictCheck.slug === slug
      && conflictCheck.signature === signature) {
    syncConflictButton();
    return;
  }
  conflictCheck.busy = true;
  // This scan computes a fresh signature now, so any queued request from
  // before it started is already covered.
  conflictCheck.pending = false;
  if (manual) setStatus("Checking installed mods for conflicts…");
  refreshConflictView();
  try {
    const result = await call("mods_conflicts", slug);
    if (!S.instance || conflictSlug() !== slug) return;
    if (!result || !result.ok) {
      conflictCheck.result = null;
      conflictCheck.slug = slug;
      conflictCheck.signature = "";
      conflictCheck.visible = false;
      if (manual) {
        setStatus((result && result.error) || "Could not check the mods.",
                  true);
      }
      return;
    }
    const problems = result.problems || [];
    const ignored = result.ignored || [];
    conflictCheck.slug = slug;
    conflictCheck.result = result;
    conflictCheck.signature = signature;
    // Background scans never open the report on their own: the toolbar icon
    // shows the state (red with a count, or green when clean). Only an
    // explicit click on that icon opens the list.
    if (manual) {
      conflictCheck.visible = problems.length > 0 || ignored.length > 0;
    }
    if (manual) {
      const count = problems.length;
      setStatus(count
        ? `Found ${count} conflict${count === 1 ? "" : "s"} in this profile.`
        : "No mod conflicts found.");
    }
  } finally {
    conflictCheck.busy = false;
    if (S.instance && conflictSlug() === slug) refreshConflictView();
    const again = conflictCheck.pending;
    conflictCheck.pending = false;
    if (again) scheduleConflictCheck(0);
  }
}

async function fixAllConflicts() {
  if (!S.instance || conflictCheck.busy) return;
  const slug = conflictSlug();
  conflictCheck.busy = true;
  refreshConflictView();
  try {
    const result = await call("mods_fix_conflicts",
                              ["duplicate", "loader"], slug);
    if (!S.instance || conflictSlug() !== slug) return;
    setStatus(result.message || result.error || "Done.", !result.ok);
  } finally {
    conflictCheck.busy = false;
  }
  await loadProfileContents(true);
  await checkModConflicts();
}

async function fixConflictProblem(problem) {
  if (!S.instance || conflictCheck.busy) return;
  const slug = conflictSlug();
  const names = (problem.disable || []).slice();
  if (!names.length) return;
  conflictCheck.busy = true;
  refreshConflictView();
  try {
    let message = "";
    for (const name of names) {
      const result = await call("mods_toggle", name, false, slug);
      if (!S.instance || conflictSlug() !== slug) return;
      if (!result.ok) {
        setStatus(result.error || "Could not switch the mod off.", true);
        return;
      }
      message = result.message || message;
    }
    setStatus(message || "Done.");
  } finally {
    conflictCheck.busy = false;
  }
  await loadProfileContents(true);
  await checkModConflicts();
}

async function ignoreProblem(problem, ignored) {
  if (!S.instance || conflictCheck.busy) return;
  const slug = conflictSlug();
  if (!problem || !problem.id) return;
  conflictCheck.busy = true;
  refreshConflictView();
  try {
    const result = await call("mods_ignore_conflict", problem.id, ignored, slug);
    if (!S.instance || conflictSlug() !== slug) return;
    setStatus(result.message || result.error || "Done.", !result.ok);
  } finally {
    conflictCheck.busy = false;
  }
  await checkModConflicts({ force: true });
}

function findModByFilename(filename) {
  const list = (detail.contents && detail.contents.mods) || [];
  return list.find((mod) => mod.filename === filename) || null;
}

async function installProblemDeps(problem) {
  if (!S.instance || conflictCheck.busy) return;
  const slug = conflictSlug();
  const filename = (problem.files || [])[0];
  if (!filename) return;
  const mod = findModByFilename(filename);
  conflictCheck.busy = true;
  refreshConflictView();
  setStatus(`Installing dependencies for `
            + `${(mod && mod.title) || filename}…`);
  try {
    const result = await call("mods_install_missing", filename,
                              S.instance.loader || "any", slug);
    if (!S.instance || conflictSlug() !== slug) return;
    setStatus(result.message || result.error || "Done.", !result.ok);
    if (result.ok) {
      showNotice((mod && mod.title) || filename,
        { title: "Dependencies installed" });
    }
  } finally {
    conflictCheck.busy = false;
  }
  await refreshState();
  await loadProfileContents(true);
  await checkModConflicts();
}

async function changeProblemVersion(problem) {
  if (!S.instance || conflictCheck.busy) return;
  const mod = findModByFilename((problem.files || [])[0]);
  if (!mod) {
    setStatus("This mod is no longer installed.", true);
    return;
  }
  if (mod.project_id && mod.tracked) {
    openModVersions(mod);
    return;
  }
  setStatus("Looking this mod up in the catalogue…");
  const result = await call("mods_find_source", mod.filename,
                            S.instance.slug || "");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not find this mod in the catalogue.", true);
    return;
  }
  openModVersions({
    ...mod,
    project_id: result.project_id,
    slug: result.slug || mod.slug || "",
    source: result.source || "modrinth",
    tracked: true,
  });
}

async function updatePaneMods() {
  if (!S.instance || mods.busy) return;
  setStatus("Checking installed mods…");
  const result = await call("mods_update_all", S.instance.loader,
                            S.instance.slug || "");
  setStatus(result.message || result.error || "Done.", !result.ok);
  if (result.ok && !result.failed) {
    showNotice(result.message || "Done.", { title: "Mods updated" });
  }
  await refreshState();
  if (result.ok) await loadProfileContents(true);
}

/* ------------------------------------------------- per-mod update / version */

function modsSignature(list) {
  return (list || [])
    .map((mod) => `${mod.filename}|${mod.version_id || ""}`)
    .join("\n");
}

/* Ask the catalogue once per installed-file signature whether newer versions
   exist. Tracked mods only: a hand-copied jar has no project to compare. */
async function refreshModUpdates(slug) {
  if (!S.instance || S.instance.slug !== slug || detail.slug !== slug) return;
  if (!detail.contents) return;
  const tracked = (detail.contents.mods || [])
    .filter((mod) => mod.tracked && mod.project_id);
  const signature = modsSignature(tracked);
  if (paneUpdates.slug === slug && paneUpdates.signature === signature
      && paneUpdates.checked) return;
  if (paneUpdates.busy) return;
  if (!tracked.length) {
    paneUpdates.slug = slug;
    paneUpdates.signature = signature;
    paneUpdates.map = {};
    paneUpdates.checked = true;
    return;
  }
  paneUpdates.busy = true;
  paneUpdates.slug = slug;
  paneUpdates.signature = signature;
  paneUpdates.map = {};
  paneUpdates.checked = false;
  renderDetailPanes();
  try {
    const result = await call("mods_check_updates",
                              S.instance.loader || "any", slug);
    if (detail.slug !== slug || !S.instance || S.instance.slug !== slug) return;
    if (!result || !result.ok) return;
    const map = {};
    for (const row of result.mods || []) map[row.filename] = row;
    paneUpdates.map = map;
    paneUpdates.checked = true;
  } finally {
    paneUpdates.busy = false;
    if (detail.slug === slug) renderDetailPanes();
  }
}

async function updatePaneMod(mod) {
  if (!S.instance || mods.busy) return;
  setStatus(`Updating ${mod.title || mod.filename}…`);
  const result = await call("mods_update", mod.project_id || "",
                            S.instance.loader || "any", mod.slug || "",
                            S.instance.version || "",
                            mod.source || "modrinth",
                            S.instance.slug || "");
  setStatus(result.message || result.error || "Done.", !result.ok);
  if (!result.ok) return;
  showNotice(mod.title || mod.filename, { title: "Mod updated" });
  await refreshState();
  await loadProfileContents(true);
  await refreshModUpdates(S.instance.slug || "");
}

function versionLabel(version) {
  return version.version_number || version.name || version.filename
    || version.version_id || "Version";
}

function openModVersionModal() {
  $("#mod-version-modal").classList.remove("hidden");
  document.body.classList.add("mod-version-open");
}

function closeModVersions() {
  modPicker.open = false;
  modPicker.mod = null;
  $("#mod-version-modal").classList.add("hidden");
  document.body.classList.remove("mod-version-open");
}

function modVersionStatus(text, error = false) {
  const node = $("#mod-version-status");
  node.textContent = text || "";
  node.classList.toggle("hidden", !text);
  node.classList.toggle("error", !!error);
}

async function openModVersions(mod) {
  if (!S.instance) return;
  modPicker.mod = mod;
  modPicker.open = true;
  $("#mod-version-title").textContent = mod.title || "Mod version";
  const list = $("#mod-version-list");
  const text = $("#mod-version-text");
  list.replaceChildren();
  modVersionStatus("");
  openModVersionModal();
  if (!mod.project_id || !mod.tracked) {
    text.textContent = "This file is not linked to Modrinth or CurseForge, "
      + "so the launcher cannot list its versions. Install the mod from "
      + "Browse mods first, then its versions can be switched here.";
    list.appendChild(paneEmpty("No versions to show."));
    return;
  }
  text.textContent = "Pick another version. Only versions compatible with "
    + `${S.instance.version || "this Minecraft version"} and the profile's `
    + "mod loader are listed.";
  list.appendChild(paneEmpty("Loading versions…"));
  const result = await call("mods_versions_available", mod.project_id,
                            S.instance.loader || "any",
                            mod.source || "modrinth",
                            S.instance.slug || "");
  if (!modPicker.open || modPicker.mod !== mod) return;
  if (!result || !result.ok) {
    list.replaceChildren();
    modVersionStatus((result && result.error)
      || "Could not read the version list.", true);
    list.appendChild(paneEmpty("No versions to show."));
    return;
  }
  const versions = result.versions || [];
  list.replaceChildren();
  if (!versions.length) {
    modVersionStatus("No compatible versions were found.", true);
    list.appendChild(paneEmpty("No versions to show."));
    return;
  }
  for (const version of versions) {
    const row = elem("button",
                     `mod-version-row${version.installed ? " on" : ""}`);
    row.type = "button";
    const main = elem("div", "mod-version-row-main");
    main.appendChild(elem("span", "mod-version-row-name",
                          versionLabel(version)));
    const meta = [version.date_published
                    ? String(version.date_published).slice(0, 10) : "",
                  version.filename, version.size
                    ? fmtSize(version.size) : ""].filter(Boolean).join(" · ");
    main.appendChild(elem("span", "mod-version-row-meta", meta));
    row.appendChild(main);
    row.appendChild(elem("span", "mod-version-row-tag",
                         version.installed ? "installed"
                           : (version.version_type || "")));
    if (!version.installed) {
      row.addEventListener("click", () => applyModVersion(mod, version));
    }
    list.appendChild(row);
  }
}

async function applyModVersion(mod, version) {
  if (!S.instance || modPicker.busy) return;
  modPicker.busy = true;
  modVersionStatus(`Switching to ${versionLabel(version)}…`);
  try {
    const result = await call("mods_change_version", mod.project_id || "",
                              version.version_id || "",
                              S.instance.loader || "any", mod.slug || "",
                              mod.source || "modrinth",
                              S.instance.slug || "",
                              String(mod.filename || "")
                                .replace(/\.disabled$/i, ""));
    if (!result.ok) {
      modVersionStatus(result.error || "Could not change the version.", true);
      return;
    }
    modVersionStatus(result.message || "Version changed.");
    setStatus(result.message || "Mod version changed.");
    showNotice(mod.title || mod.filename || versionLabel(version),
      { title: "Mod updated" });
    closeModVersions();
    await refreshState();
    await loadProfileContents(true);
    if (conflictCheck.result && conflictCheck.slug === conflictSlug()) {
      await checkModConflicts();
    }
  } finally {
    modPicker.busy = false;
  }
}

function initModVersionModal() {
  if (!$("#mod-version-modal")) return;
  $("#btn-mod-version-close").addEventListener("click", closeModVersions);
  $("#mod-version-modal").addEventListener("click", (event) => {
    if (event.target.hasAttribute("data-mod-version-close")) closeModVersions();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modPicker.open) closeModVersions();
  });
}

initModVersionModal();
initPaneJavaArgs();

async function changePaneRam(delta) {
  if (!S.instance) return;
  const value = Math.max(1, Math.min(16, Number(S.ram) + delta));
  if (value === Number(S.ram)) return;
  const result = await call("set_ram", value);
  if (result.state) applyState(result.state);
}

async function changePaneAccount(accountId) {
  if (!S.instance) return;
  const result = await call("instance_set_account", accountId || "");
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not change the account.",
              true);
    if (S.instance) renderPaneAccount(S.instance);
    return;
  }
  setStatus(result.message || "Account changed.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function setProfileIcon() {
  if (!S.instance) return;
  const result = await call("set_profile_icon");
  if (result.cancelled) return;
  if (result.error) {
    setStatus(result.error, true);
    return;
  }
  setStatus("Profile icon updated.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function clearProfileIcon() {
  if (!S.instance || !S.instance.icon) return;
  const result = await call("clear_profile_icon");
  if (result.error) {
    setStatus(result.error, true);
    return;
  }
  setStatus("Profile icon removed.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function setProfileBanner() {
  if (!S.instance) return;
  const result = await call("set_profile_banner");
  if (result.cancelled) return;
  if (result.error) {
    setStatus(result.error, true);
    return;
  }
  setStatus("Build banner updated.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function clearProfileBanner() {
  if (!S.instance || !S.instance.banner) return;
  const result = await call("clear_profile_banner");
  if (result.error) {
    setStatus(result.error, true);
    return;
  }
  setStatus("Build banner removed.");
  if (result.state) applyState(result.state);
  else await refreshState();
}

async function selectInstance(slug) {
  if (!slug || profileDrag.suppressClick) return;
  // On Home a rail click chooses the build the Play button starts, exactly
  // like clicking one of the build rows there; it must not leave Home.
  if (screen === "home") {
    await selectHomeBuild(slug);
    return;
  }
  // The rail is global: a click on a build always opens its details, even
  // when another tab (Settings, Modpacks, New…) is in front.
  if (screen !== "profiles") setScreen("profiles");
  if (slug === S.selected) return;
  resetDeleteConfirm();
  await commitProfileSelection(slug);
}
