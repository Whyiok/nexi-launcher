"use strict";

/* -------------------------------------------------------------- profiles */

function hideProfileTip() {
  const tip = $("#profile-tip");
  if (tip) tip.classList.remove("show");
}

function showProfileTip(card, name) {
  const tip = $("#profile-tip");
  if (!tip) return;
  // Any pending hide belongs to the icon the pointer just left; cancel it so
  // the tip cannot vanish while a new row is already hovered.
  if (typeof railTipHideTimer !== "undefined") clearTimeout(railTipHideTimer);
  // A tip that is already visible slides to the new row; a fresh one is
  // placed instantly so it never flies in from the previous position.
  const wasShown = tip.classList.contains("show");
  tip.textContent = name;
  if (!wasShown) tip.classList.add("jump");
  tip.classList.add("show");
  const rect = card.getBoundingClientRect();
  const half = tip.offsetHeight / 2;
  const left = Math.min(rect.right + 10,
                        window.innerWidth - tip.offsetWidth - 8);
  const top = Math.min(Math.max(rect.top + rect.height / 2, half + 8),
                       window.innerHeight - half - 8);
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${top}px`;
  if (!wasShown) {
    void tip.offsetWidth;
    tip.classList.remove("jump");
  }
}

let menuSlug = "";

/* Per-mod update state for the Mods pane: keyed by filename, refreshed after
   the profile contents load. `signature` avoids rechecking the catalogue when
   the installed files did not change. */
const paneUpdates = { slug: "", signature: "", map: {}, checked: false,
                      busy: false, pending: false, allBusy: false };
/* Batch ticks in the installed mods table, keyed by filename. The set belongs
   to one profile and is pruned whenever the folder is re-read. */
const modSelection = { slug: "", names: new Set() };
/* Latest conflict report for the Mods pane, plus the profile it belongs to.
   `signature` lets an automatic check skip work when the jars did not change,
   `visible` keeps the report hidden while the button still shows its state,
   `pending` remembers a check requested while another one was running. */
const conflictCheck = { slug: "", result: null, busy: false, signature: "",
                        visible: false, timer: 0, hideTimer: 0, pending: false,
                        ignoredOpen: false };
const modPicker = { mod: null, open: false, busy: false };
/* Auto-fix review: the fetched plan is only applied after confirmation. */
const modFix = { open: false, slug: "", actions: [], busy: false };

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
    case "shortcut": createProfileShortcut(); break;
    case "backup": backupWorlds(); break;
    case "export": openExportModal(); break;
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
      card.addEventListener("mouseleave", hideRailTipSoon);
      card.addEventListener("focus", () => {
        if (!card.closest(".rail-wide")
            && !document.body.classList.contains("side-expanded")) {
          showProfileTip(card, inst.name);
        }
      });
      card.addEventListener("blur", hideRailTipSoon);
      list.appendChild(card);
    }
  }
  paintProfileSelection(S.selected);

  const has = !!S.instance;
  if (typeof syncBuildSide === "function") syncBuildSide();
  $("#profile-empty").classList.toggle("hidden", has);
  $("#profile-detail").classList.toggle("hidden", !has);
  if (has) fillDetail(S.instance);
}

/* The right-side build card is only shown while a build exists. */
function syncBuildSide() {
  const aside = $("#build-side");
  if (aside) aside.classList.toggle("empty", !S.instance);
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
  const headIcon = $("#detail-head-icon");
  if (headIcon) {
    headIcon.replaceChildren();
    if (inst.icon) {
      const img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.src = inst.icon;
      img.addEventListener("error", () => {
        if (headIcon.contains(img)) {
          headIcon.replaceChildren(defaultBuildIcon());
        }
      });
      headIcon.appendChild(img);
    } else {
      headIcon.appendChild(defaultBuildIcon());
    }
  }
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
  renderPanePreCommands(inst);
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
    clearConflictHide();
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
  const optimize = inst.optimize || {};
  const apply = $("#btn-pane-optimize");
  if (apply) apply.classList.toggle("hidden", !!optimize.applied);
  const off = $("#btn-pane-optimize-off");
  if (off) off.classList.toggle("hidden", !optimize.applied);
  const state = $("#pane-optimize-state");
  if (state) {
    state.textContent = optimize.applied
      ? `Optimization is on${optimize.mods
        ? ` · ${optimize.mods} mods` : ""}.`
      : "Optimization is off.";
  }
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

/* Full optimization review. The backend only plans the work; the launcher
   touches the build after the player confirms in the modal. The same modal
   also reviews turning the optimization off again. */
const optimizeReview = {
  open: false, busy: false, plan: null, slug: "", mode: "apply",
  running: false, docked: false, steps: [], activeStep: -1,
  outcome: "", dockAnim: null,
};

function optimizeStatus(text, error = false) {
  const node = $("#optimize-status");
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("hidden", !text);
  node.classList.toggle("error", !!error);
}

function optimizeSetHead(title, text) {
  const titleNode = $("#optimize-title");
  const textNode = $("#optimize-text");
  if (titleNode && title !== undefined) titleNode.textContent = title;
  if (textNode && text !== undefined) textNode.textContent = text;
}

function optimizeSetBadge(icon) {
  const badge = $("#optimize-badge-icon");
  if (badge) setIconHref(badge, icon);
}

function optimizeStepText(step, disable = optimizeReview.mode === "disable") {
  if (!step) {
    return disable ? "Restoring your build…" : "Preparing the changes…";
  }
  if (step.kind === "setting") {
    return disable ? "Restoring game settings…" : "Tuning game settings…";
  }
  if (step.kind === "jvm") {
    return disable ? "Restoring Java and memory…"
      : "Tuning Java flags and memory…";
  }
  return disable ? `Removing ${step.title}…` : `Installing ${step.title}…`;
}

function optimizeBuildSteps(disable) {
  const plan = optimizeReview.plan || {};
  const steps = [];
  if (disable) {
    for (const mod of plan.mods || []) {
      steps.push({ kind: "mod", title: mod.title || "Mod", state: "pending" });
    }
    for (const item of plan.settings || []) {
      steps.push({ kind: "setting", title: item.title || "Game settings",
                   state: "pending" });
    }
    if (plan.jvm) {
      steps.push({ kind: "jvm", title: plan.jvm.title || "Java arguments",
                   state: "pending" });
    }
    return steps;
  }
  const ids = new Set(optimizeSelectedIds());
  for (const action of plan.actions || []) {
    if (!ids.has(action.id)) continue;
    steps.push({
      id: action.id,
      kind: action.kind || "mod",
      title: action.title || "Change",
      state: "pending",
    });
  }
  return steps;
}

function renderOptimizeProgress() {
  const list = $("#optimize-step-list");
  if (!list) return;
  const steps = optimizeReview.steps || [];
  list.replaceChildren();
  for (const step of steps) {
    const row = elem("li", `optimize-step ${step.state}`);
    const holder = elem("span", "optimize-step-icon");
    if (step.state === "active") {
      holder.appendChild(elem("span", "optimize-step-spin"));
    } else if (step.state === "done") {
      holder.appendChild(iconNode("i-check"));
    } else if (step.state === "failed") {
      holder.appendChild(iconNode("i-x"));
    } else {
      holder.appendChild(iconNode(optimizeIcon(step.kind)));
    }
    row.append(holder, elem("span", "optimize-step-title", step.title));
    list.appendChild(row);
  }
  const total = Math.max(1, steps.length);
  const finished = steps.filter((step) => step.state === "done"
    || step.state === "failed").length;
  const active = steps.some((step) => step.state === "active");
  let pct;
  if (optimizeReview.outcome === "ok") pct = 100;
  else {
    const progress = (finished + (active ? .35 : 0)) / total;
    pct = Math.max(8, Math.min(96, Math.round(progress * 100)));
  }
  const fill = $("#optimize-progress-fill");
  if (fill) fill.style.width = `${pct}%`;
  const track = $("#optimize-progress-track");
  if (track) track.setAttribute("aria-valuenow", String(pct));
  const count = $("#optimize-progress-count");
  if (count) count.textContent = `${finished} / ${steps.length}`;
}

function optimizeActivateStepByTitle(title) {
  const needle = String(title || "").trim().toLowerCase();
  if (!needle) return false;
  const steps = optimizeReview.steps || [];
  const matches = (step) =>
    String(step.title).trim().toLowerCase() === needle;
  if (steps.some((step) => step.state === "active" && matches(step))) {
    return true;
  }
  let index = steps.findIndex((step) => step.kind === "mod"
    && step.state === "pending" && matches(step));
  if (index < 0) {
    index = steps.findIndex((step) => step.state === "pending" && matches(step));
  }
  if (index < 0) return false;
  for (const step of steps) {
    if (step.state === "active") step.state = "done";
  }
  steps[index].state = "active";
  optimizeReview.activeStep = index;
  return true;
}

function optimizeAdvanceStep() {
  const steps = optimizeReview.steps || [];
  let index = steps.findIndex((step) => step.state === "active");
  if (index < 0) index = steps.findIndex((step) => step.state === "pending");
  if (index >= 0) steps[index].state = "done";
  const next = steps.findIndex((step) => step.state === "pending");
  const textNode = $("#optimize-text");
  if (next >= 0) {
    steps[next].state = "active";
    optimizeReview.activeStep = next;
    if (optimizeReview.running && textNode) {
      textNode.textContent = optimizeStepText(steps[next]);
    }
  } else {
    optimizeReview.activeStep = -1;
    if (optimizeReview.running && textNode) {
      textNode.textContent = "Finishing up…";
    }
  }
  renderOptimizeProgress();
}

function optimizeFailActiveStep() {
  const steps = optimizeReview.steps || [];
  let index = steps.findIndex((step) => step.state === "active");
  if (index >= 0) steps[index].state = "failed";
  const next = steps.findIndex((step) => step.state === "pending");
  if (next >= 0) {
    steps[next].state = "active";
    optimizeReview.activeStep = next;
  } else {
    optimizeReview.activeStep = -1;
  }
  renderOptimizeProgress();
}

/* Live lines from the mod installer are routed here while a run owns the
   docked card, so the dialog shows the current download instead of only a
   generic spinner. */
function optimizeHandleStatus(event) {
  if (!optimizeReview.open || !optimizeReview.running) return;
  if (!event || event.screen !== "mods") return;
  const text = String(event.text || "").trim();
  if (!text) return;
  const textNode = $("#optimize-text");
  const installing = /^Installing (.+?)…$/.exec(text);
  if (installing) {
    const matched = optimizeActivateStepByTitle(installing[1]);
    if (textNode) textNode.textContent = text;
    if (matched) renderOptimizeProgress();
    return;
  }
  if (event.error) {
    if (textNode) textNode.textContent = text;
    optimizeFailActiveStep();
    return;
  }
  if (/^(Installed:|Removed |Disabled |Enabled .+\.)/i.test(text)
      || / is already (?:on|off)\.$/i.test(text)) {
    optimizeAdvanceStep();
    return;
  }
  if (textNode) textNode.textContent = text;
}

function optimizeSelectedIds() {
  const actions = (optimizeReview.plan && optimizeReview.plan.actions) || [];
  return actions.filter((action) => action.enabled !== false)
    .map((action) => action.id);
}

function updateOptimizeApply() {
  const apply = $("#btn-optimize-apply");
  if (!apply) return;
  const disable = optimizeReview.mode === "disable";
  const ready = optimizeReview.plan && optimizeReview.plan.ok;
  let reason = "";
  if (optimizeReview.busy) {
    reason = "Wait for the current task to finish.";
  } else if (disable && !ready) {
    reason = "There is nothing to restore.";
  } else if (!disable && !optimizeSelectedIds().length) {
    reason = "Select at least one change.";
  }
  gateControl(apply, reason);
  const label = $("#optimize-apply-label");
  if (label) label.textContent = disable ? "Turn off" : "Optimize";
  const icon = $("#optimize-apply-icon");
  if (icon) setIconHref(icon, disable ? "i-x" : "i-spark");
}

function optimizeSize(bytes) {
  const size = Number(bytes) || 0;
  if (!size) return "";
  return size >= 1048576
    ? `${(size / 1048576).toFixed(1)} MB`
    : `${Math.max(1, Math.round(size / 1024))} KB`;
}

function optimizeIcon(kind) {
  return kind === "mod" ? "i-mods"
    : kind === "setting" ? "i-gear"
    : kind === "jvm" ? "i-spark"
    : kind === "installed" ? "i-check" : "i-x";
}

function optimizeRow(action) {
  const row = elem("div", "mod-fix-row optimize-row"
    + (action.enabled === false ? " off" : ""));
  const check = elem("input", "mod-fix-check");
  check.type = "checkbox";
  check.checked = action.enabled !== false;
  check.disabled = !!optimizeReview.busy;
  check.setAttribute("aria-label", action.title || "Change");
  check.addEventListener("change", () => {
    action.enabled = check.checked;
    row.classList.toggle("off", !action.enabled);
    updateOptimizeApply();
  });
  row.appendChild(check);
  const holder = elem("span", "mod-fix-icon");
  holder.appendChild(iconNode(optimizeIcon(action.kind)));
  row.appendChild(holder);
  const text = elem("div", "mod-fix-row-main");
  text.appendChild(elem("span", "mod-fix-label", action.title || ""));
  if (action.detail) {
    text.appendChild(elem("span", "mod-fix-detail", action.detail));
  }
  if (action.kind === "mod") {
    const meta = [action.version, optimizeSize(action.size)]
      .filter(Boolean).join(" · ");
    if (meta) text.appendChild(elem("span", "optimize-meta", meta));
  }
  row.appendChild(text);
  return row;
}

function optimizeStaticRow(title, detail, icon = "i-check", muted = true) {
  const row = elem("div", "optimize-static-row" + (muted ? " muted" : ""));
  const holder = elem("span", "mod-fix-icon" + (muted ? " muted" : ""));
  holder.appendChild(iconNode(icon));
  row.appendChild(holder);
  const text = elem("div", "mod-fix-row-main");
  text.appendChild(elem("span", "mod-fix-label", title || ""));
  if (detail) text.appendChild(elem("span", "mod-fix-detail", detail));
  row.appendChild(text);
  return row;
}

/* Collapsible block: long mod lists start closed so the dialog stays short. */
function optimizeSection(title, rows, collapsed = false) {
  const section = elem("div", "optimize-section"
    + (collapsed ? " collapsed" : ""));
  const head = elem("button", "optimize-section-head");
  head.type = "button";
  head.setAttribute("aria-expanded", collapsed ? "false" : "true");
  head.appendChild(elem("span", "optimize-section-title", title));
  const meta = elem("span", "optimize-section-meta");
  meta.appendChild(elem("span", "optimize-section-count", String(rows.length)));
  const toggle = iconNode(collapsed ? "i-plus" : "i-minus");
  toggle.classList.add("optimize-section-chev");
  meta.appendChild(toggle);
  head.appendChild(meta);
  head.addEventListener("click", () => {
    const closed = section.classList.toggle("collapsed");
    head.setAttribute("aria-expanded", closed ? "false" : "true");
    setIconHref(toggle.querySelector("use"), closed ? "i-plus" : "i-minus");
  });
  section.appendChild(head);
  const body = elem("div", "optimize-section-body");
  for (const row of rows) body.appendChild(row);
  section.appendChild(body);
  return section;
}

function renderOptimize() {
  const plan = optimizeReview.plan;
  if (!plan) return;
  if (optimizeReview.mode === "disable") renderOptimizeDisable(plan);
  else renderOptimizeApply(plan);
}

function renderOptimizeApply(plan) {
  const list = $("#optimize-list");
  if (!list) return;
  list.replaceChildren();
  const context = optimizeStaticRow(
    `Minecraft ${plan.game} · ${plan.loader_label || plan.loader}`
    + ` · ${plan.mods_count || 0} mods`, "", "i-builds");
  context.classList.add("optimize-context");
  list.appendChild(context);
  const byKind = { mod: [], setting: [], jvm: [] };
  for (const action of plan.actions || []) {
    if (byKind[action.kind]) byKind[action.kind].push(action);
  }
  if (byKind.mod.length) {
    // The mod list is long by nature: show the count first and let the
    // player expand it when they want to read the details.
    list.appendChild(optimizeSection("Performance mods",
                                     byKind.mod.map(optimizeRow), true));
  }
  if (byKind.setting.length) {
    list.appendChild(optimizeSection("Game settings",
                                     byKind.setting.map(optimizeRow)));
  }
  if (byKind.jvm.length) {
    list.appendChild(optimizeSection("Java & memory",
                                     byKind.jvm.map(optimizeRow)));
  }
  if ((plan.installed || []).length) {
    list.appendChild(optimizeSection("Already installed",
      plan.installed.map((mod) => optimizeStaticRow(
        mod.title, mod.version || mod.filename || "", "i-check")), true));
  }
  if ((plan.skipped || []).length) {
    list.appendChild(optimizeSection("Skipped",
      plan.skipped.map((mod) => optimizeStaticRow(
        mod.title, mod.reason || "", "i-x")), true));
  }
  const notes = plan.notes || [];
  for (const note of notes) {
    list.appendChild(optimizeStaticRow(note, "", "i-alert", false));
  }
  if (!(plan.actions || []).length) {
    list.appendChild(paneEmpty((plan.skipped || []).length
      ? "Nothing can be added right now — see what was skipped above."
      : "This build is already optimized."));
  }
  updateOptimizeApply();
}

function renderOptimizeDisable(plan) {
  const list = $("#optimize-list");
  if (!list) return;
  list.replaceChildren();
  if ((plan.mods || []).length) {
    list.appendChild(optimizeSection("Performance mods to remove",
      plan.mods.map((mod) => optimizeStaticRow(
        mod.title, mod.detail || "", "i-trash", false)), true));
  }
  if ((plan.settings || []).length) {
    list.appendChild(optimizeSection("Game settings to restore",
      plan.settings.map((item) => optimizeStaticRow(
        item.title, item.detail || "", "i-undo", false))));
  }
  if (plan.jvm) {
    list.appendChild(optimizeSection("Java & memory to restore",
      [optimizeStaticRow(plan.jvm.title, plan.jvm.detail || "",
                         "i-spark", false)]));
  }
  if (!(plan.mods || []).length && !(plan.settings || []).length
      && !plan.jvm) {
    list.appendChild(paneEmpty("There is nothing to restore."));
  }
  updateOptimizeApply();
}

function openOptimizeModal() {
  const modal = $("#optimize-modal");
  if (!modal) return;
  if (optimizeReview.dockAnim) {
    try { optimizeReview.dockAnim.cancel(); } catch (_) { /* ignore */ }
    optimizeReview.dockAnim = null;
  }
  optimizeReview.running = false;
  optimizeReview.docked = false;
  optimizeReview.outcome = "";
  optimizeReview.steps = [];
  optimizeReview.activeStep = -1;
  modal.classList.remove("hidden", "docked");
  modal.setAttribute("aria-modal", "true");
  const card = modal.querySelector(".optimize-dialog-card");
  if (card) {
    card.classList.remove("running", "done", "failed", "just-docked",
                          "docked-result");
    card.style.cssText = "";
  }
  const list = $("#optimize-list");
  if (list) list.classList.remove("hidden");
  const progress = $("#optimize-progress");
  if (progress) progress.classList.add("hidden");
  document.body.classList.add("optimize-open");
}

function closeOptimizeModal() {
  if (optimizeReview.running) return;
  optimizeReview.open = false;
  optimizeReview.docked = false;
  optimizeReview.running = false;
  if (optimizeReview.dockAnim) {
    try { optimizeReview.dockAnim.cancel(); } catch (_) { /* ignore */ }
    optimizeReview.dockAnim = null;
  }
  const modal = $("#optimize-modal");
  if (modal) {
    modal.classList.add("hidden");
    modal.classList.remove("docked");
    modal.setAttribute("aria-modal", "true");
    const card = modal.querySelector(".optimize-dialog-card");
    if (card) {
      card.classList.remove("running", "done", "failed", "just-docked",
                            "docked-result");
      card.style.cssText = "";
    }
  }
  document.body.classList.remove("optimize-open");
}

function setOptimizeMode(mode) {
  optimizeReview.mode = mode;
  const disable = mode === "disable";
  const card = $("#optimize-modal .optimize-dialog-card");
  if (card) card.dataset.mode = mode;
  optimizeSetBadge(disable ? "i-x" : "i-spark");
  optimizeSetHead(disable ? "Turn off optimization" : "Optimize this build",
    disable
      ? "These changes will be undone. Worlds, screenshots and everything "
        + "you tuned yourself stay as they are."
      : "The launcher will make the changes below. Untick anything you do "
        + "not want; Cancel changes nothing.");
  updateOptimizeApply();
}

/* Lift the review card out of the centre and land it in the top-right
   corner as the compact run card. The geometry is animated explicitly from
   the measured review rect to the docked rect, then the card settles with a
   short spring and a light sheen passes over it. */
function dockOptimizeCard(disable) {
  const modal = $("#optimize-modal");
  const card = modal && modal.querySelector(".optimize-dialog-card");
  if (!modal || !card) return;
  const first = card.getBoundingClientRect();

  modal.classList.add("docked");
  modal.setAttribute("aria-modal", "false");
  card.classList.add("running", "docked-result");
  card.classList.remove("done", "failed", "just-docked");
  optimizeReview.docked = true;
  document.body.classList.remove("optimize-open");

  const list = $("#optimize-list");
  if (list) list.classList.add("hidden");
  const progress = $("#optimize-progress");
  if (progress) progress.classList.remove("hidden");
  optimizeStatus("");
  optimizeSetHead(
    disable ? "Turning off optimization…" : "Optimizing this build…",
    optimizeStepText(optimizeReview.steps[optimizeReview.activeStep], disable));
  optimizeSetBadge("i-spark");
  const caption = $("#optimize-progress-caption");
  if (caption) caption.textContent = "Applying changes";
  renderOptimizeProgress();

  const last = card.getBoundingClientRect();
  if (typeof card.animate !== "function") {
    card.classList.add("just-docked");
    return;
  }
  card.style.position = "fixed";
  card.style.left = `${first.left}px`;
  card.style.top = `${first.top}px`;
  card.style.right = "auto";
  card.style.bottom = "auto";
  card.style.width = `${first.width}px`;
  card.style.height = `${first.height}px`;
  card.style.maxWidth = "none";
  card.style.maxHeight = "none";
  card.style.margin = "0";
  card.style.borderRadius = "18px";
  void card.offsetWidth;
  const anim = card.animate([
    {
      left: `${first.left}px`,
      top: `${first.top}px`,
      width: `${first.width}px`,
      height: `${first.height}px`,
      borderRadius: "18px",
    },
    {
      left: `${last.left}px`,
      top: `${last.top}px`,
      width: `${last.width}px`,
      height: `${last.height}px`,
      borderRadius: "16px",
    },
  ], {
    duration: 640,
    easing: "cubic-bezier(.22, 1, .36, 1)",
    fill: "both",
  });
  optimizeReview.dockAnim = anim;
  let settled = false;
  anim.onfinish = () => {
    if (settled) return;
    settled = true;
    if (optimizeReview.dockAnim === anim) optimizeReview.dockAnim = null;
    card.style.cssText = "";
    try { anim.cancel(); } catch (_) { /* ignore */ }
    if (!optimizeReview.docked) return;
    card.classList.add("just-docked");
    window.setTimeout(() => card.classList.remove("just-docked"), 900);
    if (typeof card.animate === "function") {
      card.animate([
        { transform: "scale(1.035)" },
        { transform: "scale(.994)" },
        { transform: "scale(1)" },
      ], { duration: 380, easing: "cubic-bezier(.2, .8, .2, 1)" });
    }
  };
}

function finishOptimizeRun(result, disable) {
  const ok = !!(result && result.ok);
  optimizeReview.running = false;
  optimizeReview.outcome = ok ? "ok" : "error";
  const steps = optimizeReview.steps || [];
  if (ok) {
    for (const step of steps) {
      if (step.state === "active" || step.state === "pending") {
        step.state = "done";
      }
    }
  } else {
    for (const step of steps) {
      if (step.state === "active") step.state = "failed";
    }
  }
  optimizeReview.activeStep = -1;
  const modal = $("#optimize-modal");
  const card = modal && modal.querySelector(".optimize-dialog-card");
  if (card) {
    card.classList.remove("running");
    card.classList.toggle("done", ok);
    card.classList.toggle("failed", !ok);
  }
  const message = (result && (result.message || result.error)) || "";
  optimizeSetHead(
    ok ? (disable ? "Optimization turned off" : "Build optimized")
       : (disable ? "Could not turn off optimization"
                  : "Optimization stopped"),
    message || (ok ? "Done." : "Something went wrong."));
  optimizeSetBadge(ok ? "i-check" : "i-x");
  const failedSteps = steps.some((step) => step.state === "failed");
  const caption = $("#optimize-progress-caption");
  if (caption) {
    caption.textContent = ok
      ? (failedSteps ? "Completed with issues" : "Completed")
      : "Stopped";
  }
  renderOptimizeProgress();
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
  const slug = S.instance.slug;
  optimizeReview.open = true;
  optimizeReview.busy = true;
  optimizeReview.plan = null;
  optimizeReview.slug = slug;
  openOptimizeModal();
  setOptimizeMode("apply");
  $("#optimize-list").replaceChildren(
    paneEmpty("Checking what fits this Minecraft version and loader…"));
  optimizeStatus("");
  const result = await call("optimize_plan");
  optimizeReview.busy = false;
  if (!optimizeReview.open || optimizeReview.slug !== slug) return;
  if (!result || !result.ok) {
    optimizeStatus((result && result.error) || "Could not build a plan.",
                   true);
    $("#optimize-list").replaceChildren();
    updateOptimizeApply();
    return;
  }
  optimizeReview.plan = result;
  renderOptimize();
}

async function openOptimizeDisable() {
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  if (S.busy) {
    setStatus("Wait for the current task to finish.", true);
    return;
  }
  const slug = S.instance.slug;
  optimizeReview.open = true;
  optimizeReview.busy = true;
  optimizeReview.plan = null;
  optimizeReview.slug = slug;
  openOptimizeModal();
  setOptimizeMode("disable");
  $("#optimize-list").replaceChildren(
    paneEmpty("Reading what the launcher changed…"));
  optimizeStatus("");
  const result = await call("optimize_disable_plan");
  optimizeReview.busy = false;
  if (!optimizeReview.open || optimizeReview.slug !== slug) return;
  if (!result || !result.ok) {
    optimizeStatus((result && result.error)
      || "Could not build a restore plan.", true);
    $("#optimize-list").replaceChildren();
    updateOptimizeApply();
    return;
  }
  optimizeReview.plan = result;
  renderOptimize();
}

async function applyOptimizePlan() {
  if (!S.instance || optimizeReview.busy || optimizeReview.running) return;
  const disable = optimizeReview.mode === "disable";
  const ids = disable ? [] : optimizeSelectedIds();
  if (!disable && !ids.length) return;
  if (disable && !(optimizeReview.plan && optimizeReview.plan.ok)) return;
  optimizeReview.busy = true;
  optimizeReview.running = true;
  optimizeReview.outcome = "";
  optimizeReview.steps = optimizeBuildSteps(disable);
  if (optimizeReview.steps.length) {
    optimizeReview.steps[0].state = "active";
    optimizeReview.activeStep = 0;
  } else {
    optimizeReview.activeStep = -1;
  }
  updateOptimizeApply();
  // Keep the dialog as the single place the run is reported: it flies to the
  // top-right corner and shows live progress until the task finishes.
  dockOptimizeCard(disable);
  const busyText = disable ? "Turning off optimization…"
    : "Optimizing the build…";
  setStatus(busyText);
  let result;
  try {
    result = await call(disable ? "optimize_disable" : "optimize_apply",
                        ...(disable ? [] : [ids]));
  } finally {
    optimizeReview.busy = false;
  }
  if (!result) {
    result = { ok: false, error: "The task did not return a result." };
  }
  finishOptimizeRun(result, disable);
  setStatus(result.message || result.error || "Done.", !result.ok);
  await refreshState();
  await loadProfileContents(true, true);
}

function initOptimizeModal() {
  if (!$("#optimize-modal")) return;
  $("#btn-optimize-close").addEventListener("click", closeOptimizeModal);
  $("#btn-optimize-cancel").addEventListener("click", closeOptimizeModal);
  $("#btn-optimize-apply").addEventListener("click", applyOptimizePlan);
  $("#btn-pane-optimize-off").addEventListener("click", openOptimizeDisable);
  $("#optimize-modal").addEventListener("click", (event) => {
    if (event.target.hasAttribute("data-optimize-close")) closeOptimizeModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && optimizeReview.open) closeOptimizeModal();
  });
}

initOptimizeModal();

/* Shared file picker for the export and import dialogs: files are grouped by
   top-level folder, each group can be ticked as a whole and expanded to pick
   individual files. Returns the current selection. */
const PACK_GROUP_LABELS = {
  mods: "Mods",
  resourcepacks: "Resource packs",
  shaderpacks: "Shader packs",
  config: "Configs",
  defaultconfigs: "Default configs",
  scripts: "Scripts",
  kubejs: "KubeJS",
  datapacks: "Datapacks",
  saves: "Worlds",
  screenshots: "Screenshots",
  other: "Other files",
};
const PACK_GROUP_ORDER = ["mods", "resourcepacks", "shaderpacks", "config",
                          "defaultconfigs", "scripts", "kubejs",
                          "datapacks", "saves", "screenshots", "other"];

function packGroupInfo(group) {
  const key = String(group || "").toLowerCase() || "other";
  const label = PACK_GROUP_LABELS[key]
    || (key.charAt(0).toUpperCase() + key.slice(1));
  return { key, label };
}

function createPackFileList(container, entries, options = {}) {
  const countEl = options.countEl || null;
  const filterEl = options.filterEl || null;
  const onChange = typeof options.onChange === "function"
    ? options.onChange : () => {};
  const normalized = [];
  for (const raw of entries || []) {
    if (!raw || !raw.path) continue;
    let group = String(raw.group || "");
    const path = String(raw.path).replace(/\\/g, "/");
    if (!group && (path.startsWith("cf:") || path.startsWith("mods/"))) {
      group = "mods";
    }
    normalized.push({ ...raw, path, group });
  }
  const groups = new Map();
  for (const entry of normalized) {
    const key = entry.group || "other";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const orderOf = (key) => {
    const index = PACK_GROUP_ORDER.indexOf(key.toLowerCase());
    return index >= 0 ? index : PACK_GROUP_ORDER.length;
  };
  const keys = Array.from(groups.keys()).sort((a, b) =>
    orderOf(a) - orderOf(b) || a.localeCompare(b));
  const selected = new Set(normalized.map((entry) => entry.path));
  const allInputs = [];
  const groupSyncFns = [];
  const groupRows = [];
  const total = normalized.length;
  container.replaceChildren();

  if (!total) {
    const empty = document.createElement("div");
    empty.className = "pack-empty";
    empty.textContent = options.emptyText || "No files to include.";
    container.appendChild(empty);
  }

  const refresh = () => {
    selected.clear();
    for (const box of allInputs) {
      if (box.checked) selected.add(box.dataset.packFile);
    }
    if (countEl) {
      let bytes = 0;
      for (const entry of normalized) {
        if (selected.has(entry.path)) bytes += Number(entry.size) || 0;
      }
      countEl.textContent = options.formatCount
        ? options.formatCount(selected.size, total)
        : `${selected.size} of ${total} selected · ${fmtSize(bytes)}`;
    }
    onChange(selected, total);
  };

  const expandAll = total <= 24;
  for (const key of keys) {
    const files = groups.get(key);
    const info = packGroupInfo(key === "other" ? "" : key);
    const groupEl = document.createElement("div");
    groupEl.className = "pack-group";
    groupEl.dataset.packGroupKey = key.toLowerCase();
    const open = expandAll
      || files.length <= 12
      || (key.toLowerCase() === "mods" && files.length <= 100);
    if (open) groupEl.classList.add("open");

    const head = document.createElement("div");
    head.className = "pack-group-head";
    const groupCheck = document.createElement("input");
    groupCheck.type = "checkbox";
    groupCheck.checked = true;
    groupCheck.dataset.packGroup = key;
    groupCheck.setAttribute("aria-label", info.label);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "pack-group-toggle";
    toggle.setAttribute("aria-expanded", String(open));
    const chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chev.setAttribute("class", "icon pack-chev");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#i-chev");
    chev.appendChild(use);
    const nameEl = document.createElement("span");
    nameEl.className = "pack-group-name";
    nameEl.textContent = info.label;
    const countElGroup = document.createElement("span");
    countElGroup.className = "pack-group-count";
    countElGroup.textContent = String(files.length);
    toggle.append(chev, nameEl, countElGroup);
    head.append(groupCheck, toggle);

    const list = document.createElement("div");
    list.className = "pack-group-files";
    const fileInputs = [];
    const fileRows = [];
    for (const entry of files) {
      const row = document.createElement("label");
      row.className = "pack-file";
      row.dataset.packSearch = `${entry.name || ""} ${entry.path}`.toLowerCase();
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = true;
      box.dataset.packFile = entry.path;
      const label = document.createElement("span");
      label.className = "pack-file-name";
      const nested = entry.group && entry.path.includes("/")
        && key.toLowerCase() !== "mods" && key.toLowerCase() !== "saves";
      label.textContent = nested
        ? entry.path.split("/").slice(1).join("/")
        : (entry.name || entry.path);
      label.title = entry.path;
      row.append(box, label);
      if (entry.disabled) {
        const badge = document.createElement("span");
        badge.className = "pack-file-badge";
        badge.textContent = "disabled";
        row.appendChild(badge);
      }
      if (entry.files) {
        const meta = document.createElement("span");
        meta.className = "pack-file-meta";
        meta.textContent = `${entry.files} files${entry.size
          ? ` · ${fmtSize(entry.size)}` : ""}`;
        row.appendChild(meta);
      } else if (entry.size) {
        const meta = document.createElement("span");
        meta.className = "pack-file-meta";
        meta.textContent = fmtSize(entry.size);
        row.appendChild(meta);
      }
      list.appendChild(row);
      fileRows.push(row);
      fileInputs.push(box);
      allInputs.push(box);
    }
    groupEl.append(head, list);
    container.appendChild(groupEl);
    groupRows.push({ el: groupEl, rows: fileRows, toggle });

    const syncGroup = () => {
      const checked = fileInputs.filter((box) => box.checked).length;
      groupCheck.checked = checked === fileInputs.length;
      groupCheck.indeterminate = checked > 0 && checked < fileInputs.length;
      countElGroup.textContent = checked === fileInputs.length
        ? String(fileInputs.length)
        : `${checked}/${fileInputs.length}`;
    };
    groupSyncFns.push(syncGroup);
    groupCheck.addEventListener("change", () => {
      for (const box of fileInputs) box.checked = groupCheck.checked;
      syncGroup();
      refresh();
    });
    for (const box of fileInputs) {
      box.addEventListener("change", () => {
        syncGroup();
        refresh();
      });
    }
    toggle.addEventListener("click", () => {
      const openNow = !groupEl.classList.contains("open");
      groupEl.classList.toggle("open", openNow);
      toggle.setAttribute("aria-expanded", String(openNow));
    });
  }

  const applyFilter = () => {
    const query = filterEl ? filterEl.value.trim().toLowerCase() : "";
    let visibleGroups = 0;
    for (const group of groupRows) {
      let visibleRows = 0;
      for (const row of group.rows) {
        const match = !query || row.dataset.packSearch.includes(query);
        row.hidden = !match;
        if (match) visibleRows += 1;
      }
      group.el.hidden = visibleRows === 0;
      if (visibleRows > 0) visibleGroups += 1;
      if (query && visibleRows > 0) {
        group.el.classList.add("open");
        group.toggle.setAttribute("aria-expanded", "true");
      }
    }
    let empty = container.querySelector(".pack-search-empty");
    if (query && visibleGroups === 0 && total > 0) {
      if (!empty) {
        empty = document.createElement("div");
        empty.className = "pack-empty pack-search-empty";
        empty.textContent = "No files match the filter.";
        container.appendChild(empty);
      }
    } else if (empty) {
      empty.remove();
    }
  };
  if (filterEl) {
    filterEl.value = "";
    filterEl.oninput = applyFilter;
  }

  const setAll = (on) => {
    for (const box of allInputs) box.checked = !!on;
    for (const fn of groupSyncFns) fn();
    refresh();
  };

  refresh();
  return { selected, total, setAll };
}

const exportState = { format: "mrpack", scan: null, picker: null, loading: false };

function setExportFormat(format) {
  const known = ["mrpack", "curseforge", "prism"];
  exportState.format = known.includes(format) ? format : "mrpack";
  const modal = $("#export-modal");
  if (!modal) return;
  modal.querySelectorAll("[data-export-format]").forEach((node) => {
    const on = node.dataset.exportFormat === exportState.format;
    node.classList.toggle("on", on);
    node.setAttribute("aria-checked", String(on));
  });
}

function syncExportSelectAll() {
  const button = $("#btn-export-all");
  if (!button) return;
  const picker = exportState.picker;
  const all = picker && picker.total > 0
    && picker.selected.size === picker.total;
  button.textContent = all ? "Clear all" : "Select all";
  button.disabled = !picker || picker.total === 0;
}

function openExportModal(format = "mrpack") {
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  const modal = $("#export-modal");
  if (!modal) {
    exportProfile(format);
    return;
  }
  const name = S.instance.name || S.instance.slug || "this build";
  const sub = $("#export-subtitle");
  if (sub) sub.textContent = `Choose a format for "${name}".`;
  const nameInput = $("#export-name");
  if (nameInput) nameInput.value = S.instance.name || "";
  const versionInput = $("#export-version");
  if (versionInput) versionInput.value = "1.0.0";
  setExportFormat(format || "mrpack");
  exportState.scan = null;
  exportState.picker = null;
  exportState.loading = true;
  const list = $("#export-files");
  list.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "pack-empty";
  loading.textContent = "Scanning files…";
  list.appendChild(loading);
  const count = $("#export-count");
  if (count) count.textContent = "";
  const submit = $("#btn-export-submit");
  if (submit) submit.disabled = false;
  modal.classList.remove("hidden");
  document.body.classList.add("optimize-open");
  const active = modal.querySelector(".export-format.on");
  if (active) active.focus({ preventScroll: true });

  const slug = S.instance.slug;
  call("export_scan").then((result) => {
    if (modal.classList.contains("hidden")) return;
    if (!S.instance || S.instance.slug !== slug) return;
    exportState.loading = false;
    if (!result || !result.ok) {
      list.replaceChildren();
      const error = document.createElement("div");
      error.className = "pack-empty";
      error.textContent = (result && result.error)
        || "Could not read the profile files.";
      list.appendChild(error);
      return;
    }
    exportState.scan = result;
    const nameField = $("#export-name");
    if (nameField && !nameField.value.trim()) {
      nameField.value = result.name || "";
    }
    const versionField = $("#export-version");
    if (versionField && !versionField.value.trim()) {
      versionField.value = result.version || "1.0.0";
    }
    const entries = [
      ...(result.mods || []).map((mod) => ({ ...mod, group: "mods" })),
      ...(result.files || []),
    ];
    exportState.picker = createPackFileList(list, entries, {
      countEl: $("#export-count"),
      filterEl: $("#export-filter"),
      onChange: syncExportSelectAll,
      emptyText: "This build has no files to export yet.",
    });
    syncExportSelectAll();
  }).catch(() => {
    exportState.loading = false;
  });
}

function closeExportModal() {
  const modal = $("#export-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  const optimizeOpen = $("#optimize-modal")
    && !$("#optimize-modal").classList.contains("hidden");
  const importOpen = $("#import-modal")
    && !$("#import-modal").classList.contains("hidden");
  if (!optimizeOpen && !importOpen) {
    document.body.classList.remove("optimize-open");
  }
}

async function exportProfile(format = "mrpack", options = null) {
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  if (S.busy) {
    setStatus("Wait for the current task to finish.", true);
    return;
  }
  const kind = format || (options && options.format) || "mrpack";
  setStatus("Collecting the profile…");
  const result = await call("export_profile", "", kind, options || null);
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

function submitExport() {
  if (exportState.loading) return;
  if (S.busy) {
    setStatus("Wait for the current task to finish.", true);
    return;
  }
  const format = exportState.format || "mrpack";
  const name = ($("#export-name")?.value || "").trim();
  const version = ($("#export-version")?.value || "").trim() || "1.0.0";
  const files = exportState.picker
    ? Array.from(exportState.picker.selected) : null;
  closeExportModal();
  exportProfile(format, { name, version, files });
}

(function initExportUi() {
  const modal = $("#export-modal");
  if (!modal) return;
  $("#btn-export-close")?.addEventListener("click", closeExportModal);
  $("#btn-export-cancel")?.addEventListener("click", closeExportModal);
  modal.querySelectorAll("[data-export-close]")
    .forEach((node) => node.addEventListener("click", closeExportModal));
  document.addEventListener("click", (event) => {
    const option = event.target.closest("[data-export-format]");
    if (!option) return;
    event.preventDefault();
    const format = option.dataset.exportFormat || "mrpack";
    if (option.closest("#export-modal")) {
      setExportFormat(format);
    } else {
      openExportModal(format);
    }
  });
  $("#btn-export-submit")?.addEventListener("click", submitExport);
  $("#btn-export-all")?.addEventListener("click", () => {
    const picker = exportState.picker;
    if (!picker) return;
    const all = picker.total > 0 && picker.selected.size === picker.total;
    picker.setAll(!all);
    syncExportSelectAll();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) {
      closeExportModal();
    }
  });
})();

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

function renderPanePreCommands(inst) {
  const field = $("#pane-pre-commands");
  if (!field) return;
  const stored = Array.isArray(inst.pre_commands)
    ? inst.pre_commands.join("\n") : "";
  if (document.activeElement !== field) field.value = stored;
  field.title = stored || "Commands run before the game starts.";
}

function initPaneJavaArgs() {
  const field = $("#pane-java-args");
  if (!field) return;
  const preField = $("#pane-pre-commands");
  if (preField) {
    let preTimer = 0;
    const savePre = async () => {
      if (!S.instance) return;
      clearTimeout(preTimer);
      const slug = S.instance.slug || "";
      const result = await call("instance_set_pre_commands", preField.value || "");
      if (result && !result.ok && result.cancelled) return;
      if (!S.instance || (S.instance.slug || "") !== slug) return;
      if (!result || !result.ok) {
        setStatus((result && result.error)
          || "Could not save pre-load commands.", true);
        return;
      }
      setStatus(result.message || "Pre-load commands saved.");
      if (result.state) applyState(result.state);
      else await refreshState();
    };
    preField.addEventListener("input", () => {
      clearTimeout(preTimer);
      preTimer = setTimeout(savePre, 900);
    });
    preField.addEventListener("blur", savePre);
  }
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

async function loadProfileContents(force = false, keep = false) {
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
    paneUpdates.pending = false;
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
  if (force && !keep) detail.contents = null;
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
  if (!loading) shots.list = items;
  const key = `${detail.slug}|${loading}|${shotsSignature(items)}`;
  if (key === shots.key) return;
  shots.key = key;
  syncShotViewer();
  const list = $("#pane-shots-list");
  $("#pane-shots-sub").textContent = data
    ? paneSub(items.length, "screenshot") : (loading ? "Loading…" : "—");
  const rows = [];
  if (loading) {
    rows.push({ key: "__status", signature: "reading",
                build: () => paneEmpty("Reading the profile folder…") });
  } else if (!items.length) {
    rows.push({ key: "__status", signature: "empty",
                build: () => paneEmpty(
                  "No screenshots yet. Press F2 in game to take one.") });
  } else {
    for (const shot of items) {
      rows.push({
        key: "shot:" + shot.name,
        signature: [shot.name, shot.size, shot.modified, shot.url].join("|"),
        build: () => shotCard(shot),
      });
    }
  }
  reconcileRows(list, rows);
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
  open.addEventListener("click", () => showShotViewer(shot, open));
  card.appendChild(open);
  const copy = elem("button", "shot-copy");
  copy.type = "button";
  copy.title = "Copy screenshot";
  copy.setAttribute("aria-label", "Copy screenshot");
  copy.appendChild(iconNode("i-copy"));
  copy.appendChild(elem("span", "shot-copy-label", "Copy"));
  copy.addEventListener("click", (event) => {
    event.stopPropagation();
    copyShot(shot, copy);
  });
  card.appendChild(copy);
  return card;
}

function shotReducedMotion() {
  return !!(window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

/* The layout box of the thumbnail the viewer grows out of. Hidden (not
   display:none) thumbnails keep their box, so it stays measurable while the
   screenshot flies over it. */
function shotSourceRect(source) {
  if (!source || !source.isConnected) return null;
  if (!source.getClientRects().length) return null;
  const rect = source.getBoundingClientRect();
  return rect.width > 8 && rect.height > 8 ? rect : null;
}

/* Map the stage (origin at its centre) onto the thumbnail's box: the offset
   between their centres and the ratio of their sizes. CSS then animates the
   stage back to its resting transform. Falls back to a centred zoom if the
   card that opened the viewer is gone. */
function setShotStageVars(stage, stageRect, srcRect) {
  if (!stage || !stage.style || !stageRect.width || !stageRect.height) return;
  let x = 0, y = 0, w = 0.9, h = 0.9;
  if (srcRect) {
    x = (srcRect.left + srcRect.width / 2)
      - (stageRect.left + stageRect.width / 2);
    y = (srcRect.top + srcRect.height / 2)
      - (stageRect.top + stageRect.height / 2);
    w = srcRect.width / stageRect.width;
    h = srcRect.height / stageRect.height;
  }
  stage.style.setProperty("--shot-morph-x", `${x.toFixed(2)}px`);
  stage.style.setProperty("--shot-morph-y", `${y.toFixed(2)}px`);
  stage.style.setProperty("--shot-morph-w", w.toFixed(4));
  stage.style.setProperty("--shot-morph-h", h.toFixed(4));
}

function finishShotViewerClose() {
  const viewer = $("#shot-viewer");
  window.clearTimeout(shots.hideTimer);
  window.clearTimeout(shots.animTimer);
  shots.hideTimer = 0;
  shots.animTimer = 0;
  shots.closing = false;
  if (shots.origin) shots.origin.style.visibility = "";
  shots.origin = null;
  if (viewer) {
    viewer.classList.add("hidden");
    viewer.classList.remove("closing", "opening", "preparing");
    const stage = viewer.querySelector(".shot-viewer-stage");
    if (stage) {
      for (const name of ["--shot-morph-x", "--shot-morph-y",
        "--shot-morph-w", "--shot-morph-h"]) {
        stage.style.removeProperty(name);
      }
    }
  }
  const img = $("#shot-viewer-img");
  if (img) {
    img.removeAttribute("src");
    img.style.transform = "";
  }
}

function showShotViewer(shot, origin = null) {
  if (!shot) return;
  const viewer = $("#shot-viewer");
  if (!viewer) return;
  const data = detail.contents;
  const list = (data && data.screenshots) || shots.list || [];
  shots.list = list.length ? list : [shot];
  const at = shots.list.findIndex((item) => item.name === shot.name);
  shots.index = at >= 0 ? at : 0;
  shots.open = null;
  shots.slug = detail.slug;
  shots.closing = false;
  window.clearTimeout(shots.hideTimer);
  window.clearTimeout(shots.animTimer);
  shots.hideTimer = 0;
  shots.animTimer = 0;
  const token = ++shots.token;
  // A previous open may have been interrupted before it restored its thumb.
  if (shots.origin) shots.origin.style.visibility = "";
  shots.origin = origin && origin.querySelector
    ? (origin.querySelector(".shot-thumb") || origin) : null;
  bindShotViewer();
  viewer.classList.remove("hidden", "closing", "opening", "preparing");
  const reduced = shotReducedMotion();
  if (!reduced) viewer.classList.add("preparing");
  renderShotViewer(true);
  if (reduced) return;
  const img = $("#shot-viewer-img");
  const start = () => {
    if (token !== shots.token || !shots.open) return;
    const stage = $("#shot-viewer-stage");
    if (!stage) {
      viewer.classList.remove("preparing");
      return;
    }
    // The stage must already be laid out at its final size and the image
    // decoded before either rect can be measured. Both happened while the
    // viewer was invisible under "preparing", so nothing flashes.
    const srcRect = shotSourceRect(shots.origin);
    if (shots.origin) shots.origin.style.visibility = "hidden";
    const stageRect = stage.getBoundingClientRect();
    setShotStageVars(stage, stageRect, srcRect);
    void stage.offsetWidth;
    viewer.classList.remove("preparing");
    viewer.classList.add("opening");
    shots.animTimer = window.setTimeout(() => {
      viewer.classList.remove("opening");
    }, 760);
  };
  // Decode the full-size image while the viewer is still invisible; decoding
  // on the first animated frame is what makes the flight stutter.
  const begin = () => {
    if (!img || typeof img.decode !== "function") {
      start();
      return;
    }
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      start();
    };
    try {
      Promise.resolve(img.decode()).then(go, go);
    } catch (err) {
      go();
    }
  };
  if (img && (!img.complete || !img.naturalWidth)) {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      img.removeEventListener("load", done);
      img.removeEventListener("error", done);
      begin();
    };
    img.addEventListener("load", done);
    img.addEventListener("error", done);
  } else {
    begin();
  }
}

function hideShotViewer() {
  const viewer = $("#shot-viewer");
  const wasOpen = !!shots.open;
  shots.open = null;
  shots.slug = "";
  shots.token++;
  shots.zoom = 1;
  shots.panX = 0;
  shots.panY = 0;
  if (!viewer || viewer.classList.contains("hidden")) {
    finishShotViewerClose();
    return;
  }
  if (shots.closing) return;
  window.clearTimeout(shots.animTimer);
  if (!wasOpen || shotReducedMotion()
      || viewer.classList.contains("preparing")) {
    finishShotViewerClose();
    return;
  }
  const stage = $("#shot-viewer-stage");
  if (!stage) {
    finishShotViewerClose();
    return;
  }
  shots.closing = true;
  viewer.classList.remove("opening", "preparing");
  // Measure the resting stage, then collapse it back onto its thumbnail.
  const srcRect = shotSourceRect(shots.origin);
  void stage.offsetWidth;
  const stageRect = stage.getBoundingClientRect();
  setShotStageVars(stage, stageRect, srcRect);
  viewer.classList.add("closing");
  // animationend is not reliable on a hidden ancestor / reduced GPUs; the
  // timer is the contract for completing the close.
  shots.hideTimer = window.setTimeout(finishShotViewerClose, 300);
}

/* Keep the open viewer in step with a refreshed list: follow the same file
   when it moved, and close when it disappeared or the profile changed. */
function syncShotViewer() {
  if (!shots.open) return;
  if (shots.slug !== detail.slug || !shots.list.length) {
    hideShotViewer();
    return;
  }
  const at = shots.list.findIndex((item) => item.name === shots.open.name);
  if (at < 0) {
    hideShotViewer();
    return;
  }
  shots.index = at;
  renderShotViewer(false);
}

function renderShotViewer(reset) {
  const shot = shots.list[shots.index] || null;
  if (!shot) {
    hideShotViewer();
    return false;
  }
  const changed = !shots.open || shots.open.name !== shot.name;
  shots.open = shot;
  if (reset || changed) {
    shots.zoom = 1;
    shots.panX = 0;
    shots.panY = 0;
  }
  const img = $("#shot-viewer-img");
  if (img) {
    const src = shot.url || "";
    if (img.getAttribute("src") !== src) img.setAttribute("src", src);
    img.alt = shot.name;
  }
  $("#shot-viewer-name").textContent =
    `${shot.name} · ${fmtSize(shot.size)} · ${shot.modified}`;
  const counter = $("#shot-viewer-counter");
  if (counter) counter.textContent = `${shots.index + 1} / ${shots.list.length}`;
  const prev = $("#btn-shot-prev");
  if (prev) prev.disabled = shots.index <= 0;
  const next = $("#btn-shot-next");
  if (next) next.disabled = shots.index >= shots.list.length - 1;
  const open = $("#btn-shot-open");
  if (open) open.disabled = !shot.url;
  applyShotZoom();
  return true;
}

function stepShot(delta) {
  if (shots.closing) return;
  const next = shots.index + delta;
  if (next < 0 || next >= shots.list.length) return;
  shots.index = next;
  renderShotViewer(true);
}

function applyShotZoom() {
  const img = $("#shot-viewer-img");
  if (img) {
    img.style.transform =
      `translate(${shots.panX}px, ${shots.panY}px) scale(${shots.zoom})`;
  }
  const stage = $("#shot-viewer-stage");
  if (stage) stage.classList.toggle("zoomed", shots.zoom > 1.001);
  const zoomOut = $("#btn-shot-zoom-out");
  if (zoomOut) zoomOut.disabled = shots.zoom <= 1.001;
  const zoomIn = $("#btn-shot-zoom-in");
  if (zoomIn) zoomIn.disabled = shots.zoom >= 3.999;
  const reset = $("#btn-shot-zoom-reset");
  if (reset) reset.textContent = `${Math.round(shots.zoom * 100)}%`;
}

function clampShotPan() {
  const stage = $("#shot-viewer-stage");
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  const limitX = rect.width * Math.max(0, shots.zoom - 1) / 2 + 48;
  const limitY = rect.height * Math.max(0, shots.zoom - 1) / 2 + 48;
  shots.panX = Math.min(limitX, Math.max(-limitX, shots.panX));
  shots.panY = Math.min(limitY, Math.max(-limitY, shots.panY));
}

/* Zoom toward the pointer (or the middle for the buttons), so the spot the
   user is looking at stays under the cursor. */
function zoomShot(factor, event) {
  const next = Math.min(4, Math.max(1, shots.zoom * factor));
  if (Math.abs(next - shots.zoom) < 0.001) return;
  const stage = $("#shot-viewer-stage");
  if (stage) {
    const rect = stage.getBoundingClientRect();
    const cx = event ? event.clientX : rect.left + rect.width / 2;
    const cy = event ? event.clientY : rect.top + rect.height / 2;
    const px = cx - rect.left - rect.width / 2;
    const py = cy - rect.top - rect.height / 2;
    const ratio = next / shots.zoom;
    shots.panX = px - (px - shots.panX) * ratio;
    shots.panY = py - (py - shots.panY) * ratio;
  }
  shots.zoom = next;
  if (next <= 1.001) {
    shots.zoom = 1;
    shots.panX = 0;
    shots.panY = 0;
  }
  clampShotPan();
  applyShotZoom();
}

function resetShotZoom() {
  shots.zoom = 1;
  shots.panX = 0;
  shots.panY = 0;
  applyShotZoom();
}

/* Wire the viewer once: buttons, wheel zoom and drag-to-pan. */
function bindShotViewer() {
  if (shots.bound) return;
  shots.bound = true;
  const copy = $("#btn-shot-copy");
  if (copy) copy.addEventListener("click", () => {
    copyShot(shots.open, copy);
  });
  const open = $("#btn-shot-open");
  if (open) open.addEventListener("click", () => {
    if (shots.open) call("open_instance", "screenshots", shots.open.name);
  });
  const close = $("#btn-shot-close");
  if (close) close.addEventListener("click", hideShotViewer);
  const prev = $("#btn-shot-prev");
  if (prev) prev.addEventListener("click", () => stepShot(-1));
  const next = $("#btn-shot-next");
  if (next) next.addEventListener("click", () => stepShot(1));
  const zoomIn = $("#btn-shot-zoom-in");
  if (zoomIn) zoomIn.addEventListener("click", () => zoomShot(1.25));
  const zoomOut = $("#btn-shot-zoom-out");
  if (zoomOut) zoomOut.addEventListener("click", () => zoomShot(1 / 1.25));
  const zoomReset = $("#btn-shot-zoom-reset");
  if (zoomReset) zoomReset.addEventListener("click", resetShotZoom);
  const stage = $("#shot-viewer-stage");
  if (!stage) return;
  // The page behind the modal must not scroll while the viewer is open.
  const viewer = $("#shot-viewer");
  if (viewer) viewer.addEventListener("wheel", (event) => {
    if (shots.open) event.preventDefault();
  }, { passive: false });
  stage.addEventListener("wheel", (event) => {
    if (!shots.open) return;
    event.preventDefault();
    zoomShot(event.deltaY < 0 ? 1.15 : 1 / 1.15, event);
  }, { passive: false });
  stage.addEventListener("dblclick", (event) => {
    if (event.target.closest(".shot-nav")) return;
    if (shots.zoom > 1.001) resetShotZoom();
    else zoomShot(2, event);
  });
  let drag = null;
  stage.addEventListener("pointerdown", (event) => {
    if (!shots.open || shots.zoom <= 1.001) return;
    if (event.button !== 0 || event.target.closest(".shot-nav")) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
             panX: shots.panX, panY: shots.panY };
    stage.classList.add("dragging");
    stage.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  stage.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    shots.panX = drag.panX + event.clientX - drag.x;
    shots.panY = drag.panY + event.clientY - drag.y;
    clampShotPan();
    applyShotZoom();
  });
  const endDrag = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
    stage.classList.remove("dragging");
    if (stage.hasPointerCapture(event.pointerId)) {
      stage.releasePointerCapture(event.pointerId);
    }
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);
}

async function copyShot(shot, button) {
  if (!shot) return false;
  let result = await callQuiet("screenshot_copy", shot.name);
  if (!result || !result.ok) {
    // The clipboard is occasionally held by another app for a moment.
    await new Promise((resolve) => setTimeout(resolve, 260));
    result = await call("screenshot_copy", shot.name);
  }
  const ok = !!(result && result.ok);
  setStatus(result && result.ok
    ? (result.message || "Screenshot copied to the clipboard.")
    : ((result && result.error) || "Could not copy the screenshot."),
  !ok);
  flashShotCopy(button, ok);
  return ok;
}

/* Both copy buttons say what happened: the viewer's status bar is covered by
   the modal, and the grid button is tiny enough to miss a text message. */
function flashShotCopy(button, ok) {
  if (!button) return;
  const use = button.querySelector("use");
  const label = button.querySelector(".shot-copy-label");
  if (use) setIconHref(use, ok ? "i-check" : "i-x");
  if (label) label.textContent = ok ? "Copied" : "Copy failed";
  button.classList.toggle("copied", ok);
  button.classList.toggle("failed", !ok);
  button.classList.add("flash");
  clearTimeout(shots.copyTimer);
  const isGridButton = button.classList.contains("shot-copy");
  shots.copyTimer = setTimeout(() => {
    button.classList.remove("copied", "failed", "flash");
    if (use) setIconHref(use, "i-copy");
    if (!label) return;
    if (!isGridButton) {
      label.textContent = "Copy";
      return;
    }
    // Let the pill collapse first, otherwise "Copy" flashes while shrinking.
    setTimeout(() => {
      if (!button.classList.contains("copied") && !button.classList.contains("failed")) {
        label.textContent = "Copy";
      }
    }, 320);
  }, 1600);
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

function currentPaneMods() {
  return (detail.contents && Array.isArray(detail.contents.mods))
    ? detail.contents.mods : [];
}

/* Keep the select-all box, the row ticks and the counter in step. The ticked
   names are tied to one profile and drop out as soon as their file is gone. */
function syncModSelectionUi(repaintRows = true) {
  const slug = detail.slug || "";
  if (modSelection.slug !== slug) {
    modSelection.slug = slug;
    modSelection.names.clear();
  }
  const list = currentPaneMods();
  const valid = new Set(list.map((mod) => mod.filename));
  for (const name of [...modSelection.names]) {
    if (!valid.has(name)) modSelection.names.delete(name);
  }
  const count = modSelection.names.size;
  const all = $("#pane-mods-select-all");
  if (all) {
    all.disabled = !list.length;
    all.checked = list.length > 0 && count === list.length;
    all.indeterminate = count > 0 && count < list.length;
    const label = all.checked ? "Clear selection" : "Select all mods";
    all.title = label;
    all.setAttribute("aria-label", label);
  }
  if (repaintRows) {
    for (const row of $$("#pane-mods-list .mod-table-row")) {
      const name = row.dataset.modFile || "";
      const on = modSelection.names.has(name);
      row.classList.toggle("checked", on);
      const box = row.querySelector(".mod-select-check");
      if (box && box.checked !== on) box.checked = on;
    }
  }
  syncModsSub();
}

function toggleAllPaneMods() {
  const head = $("#pane-mods-select-all");
  modSelection.slug = detail.slug || "";
  if (head && head.checked) {
    for (const mod of currentPaneMods()) modSelection.names.add(mod.filename);
  } else {
    modSelection.names.clear();
  }
  syncModSelectionUi(true);
}

function togglePaneModSelection(mod, checked) {
  modSelection.slug = detail.slug || "";
  if (checked) modSelection.names.add(mod.filename);
  else modSelection.names.delete(mod.filename);
  syncModSelectionUi(true);
}

function modVersionText(mod) {
  return mod.version || mod.jar_version || "—";
}

function modFileText(mod) {
  return String(mod.filename || "").replace(/\.disabled$/i, "");
}

function modProjectSub(mod) {
  const loader = mod.loader
    ? (LOADER_LABELS[mod.loader] || mod.loader) : "";
  return [loader, mod.tracked ? (mod.locked ? "locked" : "") : "untracked",
          fmtSize(mod.size)].filter(Boolean).join(" · ");
}

function syncModsSub() {
  const node = $("#pane-mods-sub");
  if (!node) return;
  const list = currentPaneMods();
  if (!detail.contents) {
    node.textContent = detail.loading ? "Loading…" : "—";
    return;
  }
  const offCount = list.filter((mod) => mod.enabled === false).length;
  const selected = modSelection.names.size;
  node.textContent = paneSub(list.length, "mod")
    + (offCount ? ` · ${offCount} off` : "")
    + (selected ? ` · ${selected} selected` : "");
}

/* Update info for a row. Disabled mods are stored as x.jar.disabled while the
   backend keys updates by the enabled name, so both spellings are checked. */
function modUpdateFor(mod) {
  if (!mod) return null;
  const map = paneUpdates.map || {};
  const name = String(mod.filename || "");
  return map[name] || map[name.replace(/\.disabled$/i, "")] || null;
}

/* Count of installed mods with a newer compatible version, shown on the
   “Update all” button so an available update is never hidden in a row. */
function syncUpdateBadge() {
  const badge = $("#btn-pane-update-count");
  if (!badge) return;
  const list = (detail.contents && detail.contents.mods) || [];
  const present = new Set(list.map((mod) =>
    String(mod.filename || "").replace(/\.disabled$/i, "")));
  const locked = new Set(list.filter((mod) => mod.locked).map((mod) =>
    String(mod.filename || "").replace(/\.disabled$/i, "")));
  let count = 0;
  for (const [filename, row] of Object.entries(paneUpdates.map || {})) {
    if (!row || !row.update_available) continue;
    const name = String(filename).replace(/\.disabled$/i, "");
    if (present.has(name) && !locked.has(name)) count += 1;
  }
  badge.textContent = count ? String(count) : "";
  badge.classList.toggle("hidden", !count);
}


/* Repaint a single mod row in place: the switch knob slides, the title and
   icon fade, and the pane keeps its scroll position. */
function paintModRow(mod) {
  const off = mod.enabled === false;
  if (mod._row) {
    mod._row.classList.toggle("off", off);
    mod._row.classList.toggle("locked", !!mod.locked);
    if (mod.filename) mod._row.dataset.modFile = mod.filename;
  }
  if (mod._switch) {
    const toggle = mod._switch;
    toggle.classList.toggle("on", !off);
    toggle.setAttribute("aria-checked", off ? "false" : "true");
    toggle.title = off ? "Enable this mod" : "Disable this mod";
    toggle.disabled = !!mods.busy;
  }
  syncModSelectionUi(false);
  syncUpdateBadge();
}

/* Compact icon action for a pane row: the icon alone, with its name shown
   underneath on hover (the same label the file toolbar uses). */
function paneRowActionButton(icon, title, onClick, danger = false) {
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

/* Reuse pane rows across refreshes. Background scans and update checks used
   to wipe the whole list, which reloaded icons, flashed the pane and snapped
   the scroll back to the top. Rows whose key and signature are unchanged are
   left in the DOM exactly where they were. */
function reconcileRows(list, rows) {
  const reusable = new Map();
  for (const node of [...list.children]) {
    const key = node.dataset.rowKey;
    if (key !== undefined && node.dataset.rowSig !== undefined) {
      reusable.set(key, node);
    }
  }
  const nodes = rows.map(({ key, signature, build, bind }) => {
    const sig = String(signature);
    const existing = reusable.get(key);
    reusable.delete(key);
    if (existing && existing.dataset.rowSig === sig) {
      if (bind) bind(existing);
      return existing;
    }
    const node = build();
    node.dataset.rowKey = key;
    node.dataset.rowSig = sig;
    if (bind) bind(node);
    return node;
  });
  // A sticky table header, when present, is not a data row and must stay first.
  const header = list.querySelector(":scope > .mods-table-head");
  let cursor = header ? header.nextElementSibling : list.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
      continue;
    }
    list.insertBefore(node, cursor);
  }
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
  for (const node of reusable.values()) node.remove();
}

function modRowSignature(mod, update) {
  return [mod.filename, mod.title, mod.version, mod.jar_version || "",
          mod.loader || "", mod.size]
    .concat([
      mod.enabled === false ? 0 : 1,
      mods.busy ? 1 : 0,
      mod.icon_url ? 1 : 0,
      mod.icon ? 1 : 0,
      mod.tracked ? 1 : 0,
      mod.locked ? 1 : 0,
      update && update.update_available ? 1 : 0,
      (update && update.latest_version) || "",
    ]).join("|");
}

function buildModRow(mod) {
  const row = elem("div", "pane-row mod-table-row");
  row.dataset.modFile = mod.filename;
  if (mod.enabled === false) row.classList.add("off");
  if (mod.locked) row.classList.add("locked");
  const ticked = modSelection.names.has(mod.filename);
  if (ticked) row.classList.add("checked");

  const checkCell = elem("span", "mods-check-cell");
  const box = elem("input", "pane-check mod-select-check");
  box.type = "checkbox";
  box.checked = ticked;
  box.title = "Select mod";
  box.setAttribute("aria-label", `Select ${mod.title || mod.filename}`);
  box.addEventListener("change", () =>
    togglePaneModSelection(mod, box.checked));
  checkCell.appendChild(box);
  row.appendChild(checkCell);

  const project = elem("div", "mod-table-cell mod-table-project");
  project.appendChild(modAvatar(mod));
  const projectText = elem("div", "mod-table-text");
  projectText.appendChild(elem("span", "pane-row-title mod-table-name",
                               mod.title));
  projectText.appendChild(elem("span", "pane-row-meta mod-table-sub",
                               modProjectSub(mod)));
  project.appendChild(projectText);
  row.appendChild(project);

  const version = elem("div", "mod-table-cell mod-table-version");
  version.appendChild(elem("span", "mod-table-version-name",
                           modVersionText(mod)));
  version.appendChild(elem("span", "pane-row-meta mod-table-file",
                           modFileText(mod)));
  row.appendChild(version);

  const update = modUpdateFor(mod);
  const actions = elem("div", "pane-row-actions mod-table-actions");
  if (mod.tracked) {
    const lockTitle = mod.locked ? "Unlock updates" : "Lock updates";
    const lockButton = paneRowActionButton("i-lock", lockTitle,
      () => togglePaneModLock(mod));
    lockButton.classList.add("pane-row-lock");
    lockButton.classList.toggle("on", !!mod.locked);
    lockButton.setAttribute("aria-pressed", mod.locked ? "true" : "false");
    lockButton.disabled = !!mods.busy;
    actions.appendChild(lockButton);
  }
  if (update && update.update_available && !mod.locked) {
    const updateTitle = update.latest_version
      ? `Update to ${update.latest_version}` : "Update this mod";
    const updateButton = paneRowActionButton("i-refresh", updateTitle,
      () => updatePaneMod(mod));
    updateButton.classList.add("pane-row-update");
    actions.appendChild(updateButton);
  }
  const change = paneRowActionButton("i-edit", "Choose version",
    () => openModVersions(mod));
  change.disabled = !!mods.busy;
  actions.appendChild(change);
  const button = paneRowActionButton("i-trash", "Uninstall",
    () => uninstallPaneMod(mod), true);
  button.disabled = !!mods.busy;
  actions.appendChild(button);
  // The on/off switch is the row's primary control and stays at the far right,
  // after the hover-revealed tools.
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
  return row;
}

function renderDetailPanes() {
  const data = detail.contents;
  const counts = (data && data.counts) || {};
  // Keep every pane list at the scroll position the user left it at. Row
  // reconciliation already reuses unchanged nodes; this covers the case where
  // rows really changed (an update finished, a mod was added) and the list
  // would otherwise jump back to the top.
  const sameSlug = detail.scrollSlug === detail.slug;
  const scrollState = sameSlug
    ? [...document.querySelectorAll(".pane-scroll")]
        .map((node) => [node, node.scrollTop, node.scrollLeft])
    : [];
  detail.scrollSlug = detail.slug;
  for (const key of ["mods", "resourcepacks", "shaderpacks", "datapacks",
                     "worlds", "screenshots"]) {
    const node = $("#count-" + key);
    if (node) node.textContent = data ? String(counts[key] || 0) : "–";
  }

  const loading = detail.loading && !data;

  const modsList = $("#pane-mods-list");
  syncModSelectionUi(false);
  syncUpdateBadge();
  renderConflictReport();
  syncConflictButton();
  const rows = [];
  if (loading) {
    rows.push({ key: "__status", signature: "reading",
                build: () => paneEmpty("Reading the profile folder…") });
  } else if (!counts.mods) {
    rows.push({ key: "__status", signature: "empty",
                build: () => paneEmpty(
                  "No mods yet. Use Browse mods to install one.") });
  } else {
    for (const mod of data.mods) {
      const update = modUpdateFor(mod);
      rows.push({
        key: "mod:" + mod.filename,
        signature: modRowSignature(mod, update),
        build: () => buildModRow(mod),
        // Keep live references on the current data object: a reused row must
        // still answer paintModRow(), which drives the switch animation.
        bind: (node) => {
          mod._row = node;
          mod._switch = node.querySelector(".mod-switch");
        },
      });
    }
  }
  reconcileRows(modsList, rows);
  // Reused rows can come from another profile with the same filename, so the
  // ticks are repainted after reconciliation rather than trusted from the DOM.
  syncModSelectionUi(true);

  renderPackPane("resourcepacks", "pane-rp-list", "pane-rp-sub",
                 data, loading, "No resource packs installed.");
  renderPackPane("shaderpacks", "pane-shaders-list", "pane-shaders-sub",
                 data, loading, "No shader packs installed.");
  renderPackPane("datapacks", "pane-datapacks-list", "pane-datapacks-sub",
                 data, loading, "No datapacks installed.");

  const worldsList = $("#pane-worlds-list");
  $("#pane-worlds-sub").textContent = data
    ? paneSub(counts.worlds || 0, "world") : (loading ? "Loading…" : "—");
  if (!loading && counts.worlds && typeof renderWorldRows === "function") {
    renderWorldRows(worldsList, data.worlds);
  } else {
    const worldRows = [];
    if (loading) {
      worldRows.push({ key: "__status", signature: "reading",
                       build: () => paneEmpty(
                         "Reading the profile folder…") });
    } else if (!counts.worlds) {
      worldRows.push({ key: "__status", signature: "empty",
                       build: () => paneEmpty(
                         "No worlds yet. Drop a world above or start the " +
                         "game to create one.") });
    }
    reconcileRows(worldsList, worldRows);
  }

  renderShots();

  if (typeof renderServerPane === "function") renderServerPane();

  $("#btn-pane-clear-icon").disabled = !S.instance || !S.instance.icon;
  const browseMods = $("#btn-pane-browse-mods");
  if (browseMods) {
    browseMods.disabled = false;
    browseMods.title = "";
  }
  for (const [node, top, left] of scrollState) {
    if (node.scrollTop !== top) node.scrollTop = top;
    if (node.scrollLeft !== left) node.scrollLeft = left;
  }
  syncBusy();
}

function renderPackPane(kind, listId, subId, data, loading, emptyText) {
  const list = $("#" + listId);
  const entries = (data && data[kind]) || [];
  const noun = kind === "resourcepacks" ? "resource pack"
    : kind === "shaderpacks" ? "shader pack" : "datapack";
  $(`#${subId}`).textContent = data
    ? paneSub(entries.length, noun)
    : (loading ? "Loading…" : "—");
  if (!loading && entries.length && typeof renderPackManager === "function") {
    renderPackManager(kind, list, entries, data);
    return;
  }
  const rows = [];
  if (loading) {
    rows.push({ key: "__status", signature: "reading",
                build: () => paneEmpty("Reading the profile folder…") });
  } else if (!entries.length) {
    rows.push({ key: "__status", signature: "empty:" + emptyText,
                build: () => paneEmpty(emptyText) });
  } else {
    for (const entry of entries) {
      const title = entry.title || entry.name || "Pack";
      const signature = [entry.filename, title, entry.icon_url,
                         entry.size, entry.modified,
                         entry.kind === "folder" ? 1 : 0].join("|");
      rows.push({
        key: "pack:" + (entry.filename || title),
        signature,
        build: () => {
          const row = elem("div", "pane-row");
          row.appendChild(avatarNode(entry.icon_url || "", title, "pane-icon"));
          const text = elem("div", "pane-row-text");
          text.appendChild(elem("span", "pane-row-title", title));
          text.appendChild(elem("span", "pane-row-meta",
            [entry.kind === "folder" ? "folder" : "pack",
             fmtSize(entry.size), entry.modified].filter(Boolean).join(" · ")));
          row.appendChild(text);
          return row;
        },
      });
    }
  }
  reconcileRows(list, rows);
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
  if (!removed) await loadProfileContents(true, true);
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
  if (mod.filename !== oldName
      && modSelection.names.delete(oldName)) {
    modSelection.names.add(mod.filename);
  }
  if (mod.filename !== oldName || mod.enabled !== enabled) paintModRow(mod);
  if (mod.filename !== oldName) syncModSelectionUi(true);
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
    // The counter is always red: a warning-only conflict still breaks the
    // profile often enough that a yellow badge reads as "safe".
    badge.classList.remove("warn", "error");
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

/* A clean result is only a confirmation, not something to keep on screen.
   It disappears on its own after a few seconds; hovering pauses the timer so
   the text can be read. */
const CONFLICT_HIDE_DELAY = 5000;

function clearConflictHide() {
  if (conflictCheck.hideTimer) {
    window.clearTimeout(conflictCheck.hideTimer);
    conflictCheck.hideTimer = 0;
  }
}

function armConflictHide() {
  clearConflictHide();
  const ignored = (conflictCheck.result && conflictCheck.result.ignored) || [];
  if (!conflictCheck.visible || conflictCheck.busy
      || conflictProblems().length || ignored.length) {
    return;
  }
  conflictCheck.hideTimer = window.setTimeout(() => {
    conflictCheck.hideTimer = 0;
    if (!conflictCheck.visible || conflictCheck.busy) return;
    if (conflictProblems().length) return;
    conflictCheck.visible = false;
    renderConflictReport();
  }, CONFLICT_HIDE_DELAY);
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
  const busy = !!conflictCheck.busy;
  const result = conflictCheck.result;
  const stale = !result || conflictCheck.slug !== conflictSlug();
  if (!conflictCheck.visible || (!busy && stale)) {
    box.classList.add("hidden");
    box.replaceChildren();
    return;
  }
  box.classList.remove("hidden");
  box.replaceChildren();
  box.onmouseenter = null;
  box.onmouseleave = null;
  const problems = (result && result.problems) || [];
  const ignored = (result && result.ignored) || [];
  const checked = Number(result && result.checked) || 0;
  const head = elem("div", "conflict-head "
                    + (busy ? "busy" : problems.length ? "bad" : "ok"));
  if (busy) {
    // A running scan is shown in place of the result, with a real spinner:
    // the green check belongs only to a finished, clean scan.
    head.appendChild(elem("span", "conflict-spin"));
    head.appendChild(elem("span", "",
      "Checking installed mods for conflicts…"));
  } else {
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
  }
  const headActions = elem("div", "pane-row-actions");
  if (!busy && problems.length) {
    const fix = elem("button", "btn primary sm", "Fix");
    fix.type = "button";
    fix.title = "Review the changes before applying them";
    fix.disabled = !!mods.busy || modFix.busy;
    fix.addEventListener("click", () => openModFixPlan());
    headActions.appendChild(fix);
  }
  if (!busy && ignored.length) {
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
  const close = elem("button", "btn ghost sm conflict-collapse", "−");
  close.type = "button";
  close.title = "Hide";
  close.setAttribute("aria-label", "Hide");
  close.addEventListener("click", () => {
    conflictCheck.visible = false;
    clearConflictHide();
    renderConflictReport();
  });
  headActions.appendChild(close);
  head.appendChild(headActions);
  box.appendChild(head);
  if (!busy && !problems.length && !ignored.length) {
    box.onmouseenter = clearConflictHide;
    box.onmouseleave = armConflictHide;
  }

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
      if (problem.kind === "dependency" || problem.kind === "dependency_off") {
        const deps = elem("button", "btn primary sm",
          problem.kind === "dependency"
            ? "Install dependencies" : "Switch on dependency");
        deps.type = "button";
        deps.disabled = locked;
        deps.addEventListener("click",
          () => openModFixPlan([problem.kind], [problem.id]));
        cardActions.appendChild(deps);
      } else if (["loader", "loader_version", "version",
                  "dependency_version"].includes(problem.kind)) {
        const change = elem("button", "btn primary sm", "Change version");
        change.type = "button";
        change.disabled = locked;
        change.addEventListener("click",
          () => openModFixPlan([problem.kind], [problem.id]));
        cardActions.appendChild(change);
      }
      if (problem.disable && problem.disable.length) {
        const label = problem.kind === "duplicate"
          ? "Disable copies"
          : problem.kind === "dependency" ? "Disable mod" : "Disable";
        const button = elem("button", "btn ghost sm", label);
        button.type = "button";
        button.disabled = locked;
        button.addEventListener("click",
          () => openModFixPlan(null, [problem.id]));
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
  if (manual) clearConflictHide();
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
    // shows the state (red with a count, or green when clean). An explicit
    // click opens the report even when everything is clean, so the result is
    // visible in the pane instead of only in the status bar.
    if (manual) {
      conflictCheck.visible = true;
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
    if (manual && conflictCheck.result && conflictCheck.slug === slug) {
      const ignored = conflictCheck.result.ignored || [];
      if (!conflictProblems().length && !ignored.length) armConflictHide();
    }
    const again = conflictCheck.pending;
    conflictCheck.pending = false;
    if (again) scheduleConflictCheck(0);
  }
}

/* Auto-fix is a proposal: fetch the plan first, show every change in a
   compact review card, and only touch the profile after “Apply changes”. */
function modFixStatus(text, error = false) {
  const node = $("#mod-fix-status");
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("hidden", !text);
  node.classList.toggle("error", !!error);
}

function selectedModFixActions() {
  return (modFix.actions || []).filter((action) => action.enabled !== false);
}

/* The Apply button stays disabled until at least one change is ticked, so a
   fully unchecked plan can never be applied by accident. */
function updateModFixApply() {
  const apply = $("#btn-mod-fix-apply");
  if (!apply) return;
  apply.disabled = modFix.busy || !selectedModFixActions().length;
  apply.classList.toggle("hidden", !(modFix.actions || []).length);
}

function modFixRow(action) {
  const row = elem("div", "mod-fix-row"
    + (action.enabled === false ? " off" : ""));
  const check = elem("input", "mod-fix-check");
  check.type = "checkbox";
  check.checked = action.enabled !== false;
  check.disabled = !!modFix.busy;
  check.setAttribute("aria-label", action.label || "Change");
  check.addEventListener("change", () => {
    action.enabled = check.checked;
    row.classList.toggle("off", !action.enabled);
    updateModFixApply();
  });
  row.appendChild(check);
  const icon = iconNode(action.kind === "disable" ? "i-trash"
    : action.kind === "enable" ? "i-check"
    : action.kind === "install" ? "i-plus" : "i-refresh");
  const holder = elem("span", "mod-fix-icon"
    + (action.severity === "error" ? " bad"
       : action.severity === "warning" ? " warn" : ""));
  holder.appendChild(icon);
  row.appendChild(holder);
  const text = elem("div", "mod-fix-row-main");
  text.appendChild(elem("span", "mod-fix-label", action.label || ""));
  if (action.detail) {
    text.appendChild(elem("span", "mod-fix-detail", action.detail));
  }
  row.appendChild(text);
  return row;
}

function renderModFix() {
  const list = $("#mod-fix-list");
  if (!list) return;
  list.replaceChildren();
  const actions = modFix.actions || [];
  for (const action of actions) list.appendChild(modFixRow(action));
  if (!actions.length) {
    list.appendChild(paneEmpty("Nothing to fix automatically."));
  }
  updateModFixApply();
}

function openModFixModal() {
  $("#mod-fix-modal").classList.remove("hidden");
  document.body.classList.add("mod-fix-open");
}

function closeModFix() {
  modFix.open = false;
  $("#mod-fix-modal").classList.add("hidden");
  document.body.classList.remove("mod-fix-open");
}

async function openModFixPlan(kinds = null, problemIds = null) {
  if (!S.instance) return;
  const slug = conflictSlug();
  modFix.slug = slug;
  modFix.actions = [];
  modFix.busy = true;
  modFix.open = true;
  openModFixModal();
  $("#mod-fix-title").textContent = "Review changes";
  $("#mod-fix-text").textContent = "The launcher will not change anything "
    + "until you press Apply changes.";
  $("#mod-fix-list").replaceChildren(paneEmpty("Building a fix plan…"));
  $("#btn-mod-fix-apply").classList.add("hidden");
  modFixStatus("");
  try {
    const result = await call("mods_fix_plan", kinds, slug, problemIds);
    if (!modFix.open || modFix.slug !== slug) return;
    if (!result || !result.ok) {
      modFixStatus((result && result.error) || "Could not build a fix plan.",
                   true);
      $("#mod-fix-list").replaceChildren();
      return;
    }
    modFix.actions = result.actions || [];
    renderModFix();
    const count = modFix.actions.length;
    $("#mod-fix-text").textContent = count
      ? `${count} change${count === 1 ? "" : "s"} will be applied to `
        + `“${S.instance.name || slug}”. You can cancel and nothing changes.`
      : "Nothing to change automatically.";
    if (result.manual && result.manual.length) {
      modFixStatus(`${result.manual.length} issue`
        + `${result.manual.length === 1 ? "" : "s"} need manual attention: `
        + result.manual.join(" "), true);
    }
  } finally {
    modFix.busy = false;
    renderModFix();
  }
}

async function applyModFix() {
  if (!S.instance || modFix.busy) return;
  const chosen = selectedModFixActions();
  if (!chosen.length) return;
  const slug = modFix.slug || conflictSlug();
  modFix.busy = true;
  // Close the review card immediately and report progress in the status bar:
  // installing a dependency or switching a version can take a while.
  closeModFix();
  setStatus("Applying changes…");
  const working = typeof showNotice === "function"
    ? showNotice("Applying changes…", {
      title: "Applying changes…", icon: "i-refresh", duration: 600000,
    })
    : null;
  if (working) working.classList.add("notice-busy");
  let result;
  try {
    // Only the ticked rows are sent: unticked proposals are skipped.
    result = await call("mods_fix_apply", chosen, slug);
  } finally {
    modFix.busy = false;
    if (working && working.isConnected) working.remove();
  }
  if (!result) return;
  setStatus(result.message || result.error || "Done.", !result.ok);
  if (result.ok) {
    showNotice(result.message || "Changes applied.", {
      title: "Changes applied",
    });
  }
  await refreshState();
  await loadProfileContents(true, true);
  await checkModConflicts({ force: true });
}

function initModFixModal() {
  if (!$("#mod-fix-modal")) return;
  $("#btn-mod-fix-close").addEventListener("click", closeModFix);
  $("#btn-mod-fix-cancel").addEventListener("click", closeModFix);
  $("#btn-mod-fix-apply").addEventListener("click", applyModFix);
  $("#mod-fix-modal").addEventListener("click", (event) => {
    if (event.target.hasAttribute("data-mod-fix-close")) closeModFix();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modFix.open) closeModFix();
  });
}

initModFixModal();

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

async function updatePaneMods() {
  if (!S.instance || mods.busy || paneUpdates.allBusy) return;
  const button = $("#btn-pane-update-all");
  paneUpdates.allBusy = true;
  if (button) button.classList.add("downloading");
  const downloading = showNotice(S.instance.name || "this profile", {
    title: "Downloading mods…", icon: "i-refresh", duration: 600000,
  });
  if (downloading) downloading.classList.add("notice-busy");
  setStatus("Checking installed mods…");
  let result;
  try {
    result = await call("mods_update_all", S.instance.loader,
                        S.instance.slug || "");
  } finally {
    paneUpdates.allBusy = false;
    if (button) button.classList.remove("downloading");
    if (downloading && downloading.isConnected) downloading.remove();
  }
  setStatus(result.message || result.error || "Done.", !result.ok);
  if (result.ok && !result.failed) {
    showNotice(result.message || "Done.", { title: "Mods updated" });
  }
  await refreshState();
  if (result.ok) await loadProfileContents(true, true);
}

/* ------------------------------------------------- per-mod update / version */

function modsSignature(list) {
  return (list || [])
    .map((mod) => `${mod.filename}|${mod.version_id || ""}|`
                  + `${mod.mod_id || ""}|${mod.enabled === false ? 0 : 1}`)
    .join("\n");
}

/* Ask the catalogue once per installed-file signature whether newer versions
   exist. Untracked jars are included too: the backend links them to their
   Modrinth project first, so a mod copied in by hand still gets updates. */
async function refreshModUpdates(slug) {
  if (!S.instance || S.instance.slug !== slug || detail.slug !== slug) return;
  if (!detail.contents) return;
  const mods = detail.contents.mods || [];
  const known = mods.filter((mod) => mod.project_id || mod.mod_id);
  const signature = modsSignature(mods);
  if (paneUpdates.slug === slug && paneUpdates.signature === signature
      && paneUpdates.checked) {
    syncUpdateBadge();
    return;
  }
  if (paneUpdates.busy) {
    // A check is already running. If it was started for an older set of
    // files, ask for one more pass so a just-updated mod is not left behind.
    if (paneUpdates.signature !== signature) paneUpdates.pending = true;
    return;
  }
  if (!known.length) {
    paneUpdates.slug = slug;
    paneUpdates.signature = signature;
    paneUpdates.map = {};
    paneUpdates.checked = true;
    syncUpdateBadge();
    return;
  }
  paneUpdates.busy = true;
  paneUpdates.slug = slug;
  paneUpdates.signature = signature;
  paneUpdates.checked = false;
  // Keep the previous badge map on screen while the catalogue answers: it is
  // replaced in one go below, so updating one mod never hides the update
  // indicators of the other mods for a few seconds.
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
    // Linking hand-copied jars rewrites the profile state, so reload once to
    // show them as tracked and let the version picker use the new project.
    if (result.linked) setTimeout(() => {
      if (detail.slug === slug) loadProfileContents(true, true);
    }, 30);
  } finally {
    paneUpdates.busy = false;
    if (detail.slug === slug) renderDetailPanes();
    if (paneUpdates.pending) {
      paneUpdates.pending = false;
      refreshModUpdates(slug);
    }
  }
}

async function togglePaneModLock(mod) {
  if (!S.instance || mods.busy || mod._locking) return;
  const slug = S.instance.slug || "";
  const want = !mod.locked;
  mod._locking = true;
  setStatus(`${want ? "Locking" : "Unlocking"} ${mod.title || mod.filename}…`);
  let result;
  try {
    result = await call("mods_set_locked", mod.project_id || "",
                        mod.slug || "", want, slug);
  } finally {
    mod._locking = false;
  }
  if (!S.instance || (S.instance.slug || "") !== slug) return;
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not change the update lock.", true);
    return;
  }
  mod.locked = !!result.locked;
  setStatus(result.message || "Done.");
  renderDetailPanes();
}

async function updatePaneMod(mod) {
  if (!S.instance || mods.busy || mod._updating) return;
  const row = modUpdateFor(mod) || {};
  const project = mod.project_id || row.project_id || "";
  const label = mod.title || mod.filename;
  mod._updating = true;
  const rowNode = mod._row || null;
  if (rowNode) rowNode.classList.add("updating");
  // A sticky notice stays up for the whole download (the default card would
  // disappear after four seconds), so a slow update never looks like a no-op.
  const downloading = showNotice(label, {
    title: "Downloading mod…", icon: "i-refresh", duration: 600000,
  });
  if (downloading) downloading.classList.add("notice-busy");
  setStatus(`Downloading ${label}…`);
  let result;
  try {
    // The server derives the Minecraft version from the profile; passing the
    // profile id here used to make every update report "no compatible versions".
    result = await call("mods_update", project,
                        S.instance.loader || "any",
                        mod.slug || row.slug || "",
                        "",
                        mod.source || row.source || "modrinth",
                        S.instance.slug || "");
  } finally {
    mod._updating = false;
    if (rowNode) rowNode.classList.remove("updating");
    if (downloading && downloading.isConnected) downloading.remove();
  }
  setStatus(result.message || result.error || "Done.", !result.ok);
  if (!result.ok) return;
  showNotice(label, { title: "Mod updated" });
  await refreshState();
  await loadProfileContents(true, true);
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
  let project = mod.project_id || "";
  if (!project) {
    text.textContent = "Looking this mod up in the catalogue…";
    list.appendChild(paneEmpty("Loading versions…"));
    const found = await call("mods_find_source", String(mod.filename || "")
                             .replace(/\.disabled$/i, ""),
                             S.instance.slug || "");
    if (!modPicker.open || modPicker.mod !== mod) return;
    if (!found || !found.ok) {
      list.replaceChildren();
      modVersionStatus((found && found.error)
        || "This file is not linked to Modrinth or CurseForge, so the "
           + "launcher cannot list its versions.", true);
      list.appendChild(paneEmpty("No versions to show."));
      return;
    }
    project = found.project_id || "";
    mod.project_id = project;
    mod.slug = found.slug || mod.slug || "";
    mod.source = found.source || mod.source || "modrinth";
    mod.tracked = true;
  }
  text.textContent = "Pick another version. Only versions compatible with "
    + `${S.instance.version || "this Minecraft version"} and the profile's `
    + "mod loader are listed.";
  list.replaceChildren();
  list.appendChild(paneEmpty("Loading versions…"));
  const result = await call("mods_versions_available", project,
                            S.instance.loader || "any",
                            mod.source || "modrinth",
                            S.instance.slug || "",
                            String(mod.filename || "")
                              .replace(/\.disabled$/i, ""));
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
    await loadProfileContents(true, true);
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
  if (result && result.error) {
    setStatus(result.error, true);
    return;
  }
  if (result && result.state) applyState(result.state);
  setStatus((result && result.message)
    || `Profile memory set to ${value} GB.`);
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
  // The rail is global: a click on a build always opens its page, even
  // when another tab (Home, Settings, Modpacks, New…) is in front.
  if (screen !== "profiles") setScreen("profiles");
  if (slug === S.selected) return;
  resetDeleteConfirm();
  await commitProfileSelection(slug);
}
