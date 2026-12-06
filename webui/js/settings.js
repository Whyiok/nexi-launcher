"use strict";

/* ------------------------------------------------------ settings sections */

let settingsTab = "game";
/* The Logs section keeps its own small rail for each log source. */
let logsTab = "launcher";

/* Cache signatures to skip redundant DOM rebuilds. */
let settingsSignature = "";
let backgroundSignature = "";
let themeSignature = "";
let petOptionsSignature = "";

function setSettingsTab(name, instant = false) {
  const bar = $("#settings-tabs");
  if (!bar) return;
  const tabs = [...bar.querySelectorAll(":scope > [data-settings-tab]")];
  const names = tabs.map((tab) => tab.dataset.settingsTab);
  const target = names.includes(name) ? name : (names[0] || "game");
  settingsTab = target;
  for (const tab of tabs) {
    const on = tab.dataset.settingsTab === target;
    tab.classList.toggle("on", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
    tab.tabIndex = on ? 0 : -1;
  }
  $$(".settings-pane").forEach((pane) => {
    pane.classList.toggle("active", pane.dataset.settingsPane === target);
  });
  updateSegFill(bar, instant);
  // Fills inside the pane could not be measured while it was hidden, so
  // re-measure every segmented control once the new pane is on screen.
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") updateAllSegFills(true);
  });
  // Logs only tail while their own section is on screen.
  if (typeof stopLogsTimer === "function" && target !== "logs") {
    stopLogsTimer();
  }
  if (screen === "settings" && target === "logs"
      && typeof openLogs === "function") {
    openLogs();
  }
  // The DPI bypass card lives in its own Bypass tab; load its status the first
  // time that tab is opened.
  if (screen === "settings" && target === "bypass"
      && typeof openZapret === "function" && !zap.status) {
    openZapret();
  }
}

function setLogsTab(name, instant = false) {
  const bar = $("#logs-tabs");
  if (!bar) return;
  const tabs = [...bar.querySelectorAll(":scope > [data-logs-tab]")];
  const names = tabs.map((tab) => tab.dataset.logsTab);
  const target = names.includes(name) ? name : (names[0] || "launcher");
  logsTab = target;
  for (const tab of tabs) {
    const on = tab.dataset.logsTab === target;
    tab.classList.toggle("on", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
    tab.tabIndex = on ? 0 : -1;
  }
  $$(".logs-pane").forEach((pane) => {
    pane.classList.toggle("active", pane.dataset.logsPane === target);
  });
  updateSegFill(bar, instant);
  if (target === "launcher" && screen === "settings" && settingsTab === "logs"
      && typeof openLogs === "function") {
    openLogs();
  } else if (typeof stopLogsTimer === "function") {
    stopLogsTimer();
  }
  if (target === "network") {
    const netConsole = $("#net-console");
    if (netConsole) netConsole.scrollTop = netConsole.scrollHeight;
  }
}

function bindLogsTabs() {
  const bar = $("#logs-tabs");
  if (!bar || bar.dataset.ready === "1") return;
  bar.dataset.ready = "1";
  bar.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-logs-tab]");
    if (!tab || tab.parentElement !== bar) return;
    setLogsTab(tab.dataset.logsTab);
  });
  bar.addEventListener("keydown", (event) => {
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
    if (!forward && !backward) return;
    const tabs = [...bar.querySelectorAll(":scope > [data-logs-tab]")];
    const index = tabs.findIndex((tab) => tab.dataset.logsTab === logsTab);
    const step = forward ? 1 : -1;
    const next = tabs[(index + step + tabs.length) % tabs.length];
    if (!next) return;
    event.preventDefault();
    setLogsTab(next.dataset.logsTab);
    next.focus();
  });
}

function bindSettingsTabs() {
  const bar = $("#settings-tabs");
  if (!bar || bar.dataset.ready === "1") return;
  bar.dataset.ready = "1";
  bar.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-settings-tab]");
    if (!tab || tab.parentElement !== bar) return;
    setSettingsTab(tab.dataset.settingsTab);
  });
  bar.addEventListener("keydown", (event) => {
    const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
    const backward = event.key === "ArrowUp" || event.key === "ArrowLeft";
    if (!forward && !backward) return;
    const tabs = [...bar.querySelectorAll(":scope > [data-settings-tab]")];
    const index = tabs.findIndex(
      (tab) => tab.dataset.settingsTab === settingsTab);
    const step = forward ? 1 : -1;
    const next = tabs[(index + step + tabs.length) % tabs.length];
    if (!next) return;
    event.preventDefault();
    setSettingsTab(next.dataset.settingsTab);
    next.focus();
  });
}

/* -------------------------------------------------------------- settings */

function fillSettings() {
  const javaInput = $("#java-path");
  if (!m3FieldActive(javaInput)) javaInput.value = S.java || "";
  $("#btn-auto-java").disabled = false;
  $("#java-hint").textContent = S.java
    ? "Custom Java — Minecraft starts with this executable."
    : "Leave empty — the launcher downloads the Java runtime each " +
      "version needs (once per Java version).";

  $("#settings-shared").textContent = (S.paths && S.paths.shared) || "—";
  $("#settings-instances").textContent = (S.paths && S.paths.instances) || "—";

  fillAccount();
  fillTheme();
  fillBackground();
  fillGameDefaults();
  fillZapret();
  if (typeof fillUpdate === "function") fillUpdate();
  if (typeof renderMirrorMode === "function") renderMirrorMode();
  if (typeof renderNetworkSettings === "function") renderNetworkSettings();
}

function fillBackground() {
  const bg = S.background || {};
  const active = !!(bg && bg.active);
  const sig = JSON.stringify([active, bg.name, bg.file, bg.history, bg.defaults]);
  if (sig === backgroundSignature) return;
  backgroundSignature = sig;

  const name = $("#background-name");
  if (name) name.textContent = active
    ? (bg.name || "Background") : "Panorama";
  const clear = $("#btn-clear-background");
  if (clear) clear.disabled = !active;
  const pick = $("#btn-pick-background");
  if (pick) pick.disabled = false;
  renderBackgroundGallery("#background-history", bg.history || [], "history",
    "No recent backgrounds yet. Choose an image or video to start a history.",
    bg.file || "");
  renderBackgroundGallery("#background-defaults", bg.defaults || [], "default",
    "No default wallpapers yet. Add images to the folder above, then refresh.",
    "");
}

function renderBackgroundGallery(selector, items, source, emptyText, activeFile) {
  const gallery = $(selector);
  if (!gallery) return;
  gallery.replaceChildren();
  if (!items.length) {
    gallery.appendChild(elem("p", "background-gallery-empty", emptyText));
    return;
  }
  for (const item of items) {
    if (!item || !item.file || !item.url) continue;
    const button = elem("button", "background-option");
    button.type = "button";
    button.dataset.backgroundFile = item.file;
    button.dataset.backgroundSource = source;
    const selected = source === "history" && item.file === activeFile;
    button.classList.toggle("on", selected);
    button.setAttribute("aria-pressed", selected ? "true" : "false");
    button.title = item.name || "Background";
    const image = elem("img", "background-option-image");
    image.src = item.url;
    image.alt = "";
    image.loading = "lazy";
    button.appendChild(image);
    button.appendChild(elem("span", "background-option-name",
      item.name || "Background"));
    gallery.appendChild(button);
  }
}

function fillTheme() {
  const theme = THEMES.includes(S.theme) ? S.theme : "mint";
  const sig = `${theme}|${S.custom_color || ""}`;
  if (sig === themeSignature) return;
  themeSignature = sig;

  $$("#theme-grid [data-theme-option]").forEach((button) => {
    const on = button.dataset.themeOption === theme;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const label = $("#theme-name");
  if (label) label.textContent = THEME_NAMES[theme];

  // Show/hide custom color picker based on theme
  const picker = $("#custom-color-picker");
  if (picker) {
    picker.style.display = theme === "custom" ? "block" : "none";
    // Load saved custom color if available
    const colorInput = $("#custom-color-input");
    if (colorInput && S.custom_color) {
      colorInput.value = S.custom_color;
      // Update the custom theme swatch color
      const customOption = $("[data-theme-option='custom']");
      if (customOption) {
        customOption.style.setProperty("--swatch", S.custom_color);
      }
    }
  }

  const design = DESIGNS.includes(S.design) ? S.design : "classic";
  $$("#design-grid [data-design-option]").forEach((button) => {
    const on = button.dataset.designOption === design;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });

  const mode = MODES.includes(S.color_mode) ? S.color_mode : "dark";
  $$("#mode-seg [data-mode-option]").forEach((button) => {
    button.classList.toggle("on", button.dataset.modeOption === mode);
    button.setAttribute("aria-checked",
                        button.dataset.modeOption === mode ? "true" : "false");
  });
  const language = LANGUAGES.includes(S.language) ? S.language : "en";
  $$("#lang-seg [data-lang-option]").forEach((button) => {
    button.classList.toggle("on", button.dataset.langOption === language);
    button.setAttribute("aria-checked",
                        button.dataset.langOption === language ? "true" : "false");
  });
  const navPosition = NAV_POSITIONS.includes(S.nav_position)
    ? S.nav_position : "top";
  $$("#nav-seg [data-nav-option]").forEach((button) => {
    const on = button.dataset.navOption === navPosition;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const buildsPosition = BUILDS_POSITIONS.includes(S.builds_position)
    ? S.builds_position : "side";
  $$("#builds-seg [data-builds-option]").forEach((button) => {
    const on = button.dataset.buildsOption === buildsPosition;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  renderPetOptions();
  updateSegFill($("#mode-seg"));
  updateSegFill($("#lang-seg"));
  updateSegFill($("#nav-seg"));
  updateSegFill($("#builds-seg"));
}

/* Rebuild the companion chooser: the built-in pet, every custom picture the
   user added, and the Add button that stays at the end. */
function renderPetOptions() {
  const seg = $("#pet-seg");
  if (!seg) return;
  const signature = JSON.stringify({
    pets: customPets.map((pet) => [pet.id, pet.name, pet.url]),
    active: S.pet,
  });
  if (signature === petOptionsSignature) return;
  petOptionsSignature = signature;
  const add = $("#btn-add-pet");
  seg.querySelectorAll("[data-pet-option]").forEach((button) => button.remove());
  const options = [{ id: "axi", name: PETS.axi.label, url: PETS.axi.idle }]
    .concat(customPets.map((pet) => ({
      id: pet.id, name: pet.name || "Companion", url: pet.url,
      custom: true,
    })));
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.petOption = option.id;
    button.setAttribute("role", "radio");
    if (option.custom) button.classList.add("pet-option-btn");
    const img = document.createElement("img");
    img.className = "seg-thumb";
    img.src = option.url;
    img.alt = "";
    button.appendChild(img);
    button.appendChild(document.createTextNode(option.name));
    if (option.custom) {
      const remove = document.createElement("span");
      remove.className = "pet-remove";
      remove.dataset.petRemove = option.id;
      remove.title = "Remove";
      remove.setAttribute("role", "button");
      remove.setAttribute("aria-label", "Remove");
      remove.appendChild(document.createTextNode("\u00d7"));
      button.appendChild(remove);
    }
    seg.insertBefore(button, add || null);
  }
  const active = petKnown(S.pet) ? S.pet : "axi";
  seg.querySelectorAll("[data-pet-option]").forEach((button) => {
    const on = button.dataset.petOption === active;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  updateSegFill(seg);
}

function accountAvatar(account) {
  const avatar = document.createElement("span");
  avatar.className = "account-avatar";
  if (account.type === "microsoft"
      && /^[0-9a-f]{32}$/i.test(account.uuid || "")) {
    const img = document.createElement("img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = `https://mc-heads.net/avatar/${account.uuid}/80`;
    img.addEventListener("error", () => {
      img.remove();
      avatar.textContent = (account.name || "?").slice(0, 1);
    });
    avatar.appendChild(img);
  } else if (account.type === "ely" && account.name) {
    const url = "https://skinsystem.ely.by/skins/"
      + encodeURIComponent(account.name) + ".png";
    avatar.textContent = account.name.slice(0, 1);
    const probe = new Image();
    probe.addEventListener("load", () => {
      if (!avatar.isConnected) return;
      const head = document.createElement("div");
      head.className = "skin-head";
      head.style.backgroundImage = `url("${url}")`;
      head.style.backgroundPosition =
        `${(64 / (7 * probe.naturalWidth)) * 100}% ` +
        `${(64 / (7 * probe.naturalHeight)) * 100}%`;
      avatar.replaceChildren(head);
    });
    probe.src = url;
  } else {
    avatar.textContent = (account.name || "?").slice(0, 1);
  }
  return avatar;
}

let railAccountKey = "";

function renderSkinTab(account) {
  const holder = $("#skin-tab-head");
  const nameNode = $("#side-account-name");
  const metaNode = $("#side-account-meta");
  const name = account ? account.name : "Account";
  let meta = "Not signed in";
  if (account) {
    if (account.type === "microsoft") meta = "Microsoft";
    else if (account.type === "ely") meta = "Ely.by";
    else meta = "Offline";
  }
  if (nameNode && nameNode.textContent !== name) nameNode.textContent = name;
  if (metaNode && metaNode.textContent !== meta) metaNode.textContent = meta;
  if (!holder) return;
  const key = account
    ? [account.id || "", account.type || "", name, account.uuid || ""].join("|")
    : "";
  if (key === railAccountKey) return;
  railAccountKey = key;
  holder.replaceChildren();
  if (!account) {
    holder.textContent = "?";
    return;
  }
  holder.appendChild(accountAvatar(account));
}

function renderAccountList(accounts) {
  const list = $("#account-list");
  if (!list) return;
  list.replaceChildren();
  const gameAccounts = accounts.filter((account) => account.type !== "nexi");
  if (!gameAccounts.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "No accounts yet — add one below.";
    list.appendChild(empty);
    return;
  }
  for (const account of gameAccounts) {
    const row = document.createElement("div");
    row.className = "account-item" + (account.active ? " on" : "");
    row.dataset.accountId = account.id;
    const grip = document.createElement("span");
    grip.className = "account-grip";
    grip.setAttribute("aria-hidden", "true");
    row.appendChild(grip);
    row.appendChild(accountAvatar(account));
    const text = document.createElement("div");
    text.className = "setting-text";
    const name = document.createElement("span");
    name.className = "account-name";
    name.textContent = account.name;
    const hint = document.createElement("span");
    hint.className = "hint";
    if (account.type === "nexi") {
      const mcName = account.mc && account.mc.name;
      hint.textContent = "Nexi account"
        + (account.handle ? ` · ${account.handle}` : "")
        + (mcName ? ` · MC: ${mcName}` : "");
    } else {
      hint.textContent = account.type === "microsoft"
        ? "Microsoft account"
        : account.type === "ely" ? "Ely.by account" : "Offline account";
    }
    text.append(name, hint);
    row.appendChild(text);
    if (account.active) {
      const badge = document.createElement("span");
      badge.className = "account-badge";
      badge.textContent = "Active";
      row.appendChild(badge);
    } else {
      const use = document.createElement("button");
      use.type = "button";
      use.className = "btn sm ghost";
      use.dataset.accountUse = account.id;
      use.textContent = "Use";
      row.appendChild(use);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn sm ghost";
    remove.dataset.accountRemove = account.id;
    remove.title = `Remove ${account.name}`;
    remove.textContent = "Remove";
    row.appendChild(remove);
    list.appendChild(row);
  }
}

function setAccountMethod(method) {
  if (!["microsoft", "offline"].includes(method)) return;
  const hasMicrosoft = (S.accounts || [])
    .some((account) => account.type === "microsoft");
  if (method === "offline" && (!hasMicrosoft || S.offline_enabled === false)) {
    setStatus(S.offline_enabled === false
      ? "Offline accounts are disabled in this build."
      : "Sign in with Microsoft before adding an offline account.", true);
    method = "microsoft";
  }
  accountMethod = method;
  fillAccount();
}

function activeGameAccount() {
  const accounts = (S.accounts || []).filter(
    (account) => account.type !== "nexi");
  const instanceAccount = S.instance && S.instance.account;
  return accounts.find((account) => account.active)
    || accounts.find((account) => account.id === S.active_account)
    || (instanceAccount
      ? accounts.find((account) => account.id === instanceAccount) : null)
    || null;
}

/* Keep the rail's account button in sync with every state refresh, not only
   when the Settings screen happens to be rebuilt. */
function syncSideAccount() {
  const account = activeGameAccount();
  if (account) {
    renderSkinTab(account);
    return;
  }
  if (S.player && S.player !== "Player") {
    renderSkinTab({ name: S.player, type: S.account || "offline" });
    return;
  }
  renderSkinTab(null);
}

function fillAccount() {
  const ms = S.ms || {};
  const accounts = S.accounts || [];
  const gameAccounts = accounts.filter((account) => account.type !== "nexi");
  const activeAccount = activeGameAccount();
  const provider = activeAccount ? activeAccount.type : "offline";
  const hasMicrosoft = gameAccounts
    .some((account) => account.type === "microsoft");
  const offlineAllowed = S.offline_enabled !== false && hasMicrosoft;

  $("#account-status").textContent =
    provider === "microsoft" ? "microsoft"
      : provider === "ely" ? "ely.by" : "offline";

  renderAccountList(accounts);
  renderSkinTab(activeAccount);

  // The Nexi card and the site profile button belong to the site module.
  if (typeof fillNexiAccount === "function") fillNexiAccount(accounts);

  // Offline accounts are only offered after a Microsoft sign-in, and never in
  // review builds where the feature is disabled outright.
  if (accountMethod === "offline" && !offlineAllowed) accountMethod = "microsoft";

  $("#account-signed-out").classList.toggle("hidden", msFlow.active);
  $("#ms-code").classList.toggle("hidden", !msFlow.active);
  for (const method of ["microsoft", "offline"]) {
    $("#panel-" + method).classList.toggle(
      "hidden", method !== accountMethod);
    $("#btn-method-" + method).classList.toggle(
      "on", accountMethod === method);
  }
  const offlineBtn = $("#btn-method-offline");
  if (offlineBtn) offlineBtn.classList.toggle("hidden", !offlineAllowed);
  const offlineLocked = $("#offline-locked");
  if (offlineLocked) {
    offlineLocked.classList.toggle(
      "hidden", S.offline_enabled === false || hasMicrosoft);
  }
  updateSegFill($("#account-methods"));
}


async function elyLogin() {
  const username = $("#ely-username").value.trim();
  const password = $("#ely-password").value;
  const totp = $("#ely-totp").value.trim();
  if (!username || !password) {
    setStatus("Enter your Ely.by e-mail/username and password.", true);
    return;
  }
  const button = $("#btn-ely-login");
  button.disabled = true;
  setStatus("Signing in to Ely.by…");
  const result = await call("ely_login", username, password, totp);
  button.disabled = false;
  if (!result || !result.ok) {
    if (result && result.two_factor) {
      $("#ely-totp-field").classList.remove("hidden");
      $("#ely-totp").focus();
    }
    setStatus((result && result.error) || "Ely.by sign-in failed.", true);
    return;
  }
  $("#ely-password").value = "";
  $("#ely-totp").value = "";
  $("#ely-totp-field").classList.add("hidden");
  if (result.state) applyState(result.state);
  setStatus(`Signed in to Ely.by as ${result.name}.`);
}

async function elyBrowserLogin() {
  if (elyFlow.active) return;
  const result = await call("ely_browser_login");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not start Ely.by browser sign-in.", true);
    return;
  }
  elyFlow.active = true;
  fillAccount();
  setStatus("Waiting for Ely.by sign-in in the browser…");
}

async function elyCancel() {
  await call("ely_cancel_login");
  elyFlow.active = false;
  fillAccount();
  setStatus("Ely.by browser sign-in cancelled.");
}

async function saveElyOauth() {
  const clientId = $("#ely-oauth-client-id").value.trim();
  const clientSecret = $("#ely-oauth-client-secret").value.trim();
  const redirect = $("#ely-oauth-redirect").value.trim();
  if (!clientId) {
    setStatus("Enter the Ely.by OAuth Client ID.", true);
    return;
  }
  const button = $("#btn-save-ely-oauth");
  button.disabled = true;
  const result = await call("set_ely_oauth", clientId, clientSecret, redirect);
  button.disabled = false;
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the OAuth settings.", true);
    return;
  }
  $("#ely-oauth-client-secret").value = "";
  if (result.state) applyState(result.state);
  const configured = !!(S.ely && S.ely.oauth && S.ely.oauth.configured);
  setStatus(configured
    ? "Browser sign-in is ready. Press “Sign in with browser”."
    : "Saved. Add the Ely.by Client ID before browser sign-in works.");
}

async function selectAccount(accountId) {
  const result = await call("account_select", accountId);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not switch accounts.", true);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus("Active account switched.");
}

const accountDrag = { row: null, startY: 0, grab: 0, shift: 0, active: false };

function accountDragStart(event) {
  if (event.button !== 0) return;
  if (event.target.closest("button")) return;
  const row = event.target.closest(".account-item");
  if (!row || !row.dataset.accountId) return;
  accountDrag.row = row;
  accountDrag.startY = event.clientY;
  accountDrag.grab = event.clientY - row.getBoundingClientRect().top;
  accountDrag.shift = 0;
  accountDrag.active = false;
  document.addEventListener("pointermove", accountDragMove);
  document.addEventListener("pointerup", accountDragEnd);
  document.addEventListener("pointercancel", accountDragEnd);
}

function reorderAccountRow(list, row, before) {
  const tops = new Map();
  for (const el of list.querySelectorAll(".account-item")) {
    tops.set(el, el.getBoundingClientRect().top);
  }
  if (before) list.insertBefore(row, before);
  else list.appendChild(row);
  for (const [el, top] of tops) {
    if (el === row) continue;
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

function accountDragMove(event) {
  const row = accountDrag.row;
  if (!row || !row.isConnected) return;
  if (!accountDrag.active) {
    if (Math.abs(event.clientY - accountDrag.startY) < 4) return;
    accountDrag.active = true;
    row.classList.add("dragging");
    document.body.classList.add("account-dragging");
  }
  event.preventDefault();
  const list = $("#account-list");
  if (!list) return;

  // Keep the row's visual top under the pointer.
  const targetTop = event.clientY - accountDrag.grab;
  let rect = row.getBoundingClientRect();
  accountDrag.shift += targetTop - rect.top;
  row.style.transform = `translateY(${accountDrag.shift}px)`;

  const center = targetTop + rect.height / 2;
  const rows = $$(".account-item", list).filter((item) => item !== row);
  const before = rows.find((item) => {
    const box = item.getBoundingClientRect();
    return center < box.top + box.height / 2;
  }) || null;
  if (before ? row.nextElementSibling !== before : row.nextElementSibling) {
    reorderAccountRow(list, row, before);
    // The slot changed — offset the shift so the row does not jump.
    rect = row.getBoundingClientRect();
    accountDrag.shift += targetTop - rect.top;
    row.style.transform = `translateY(${accountDrag.shift}px)`;
  }

  const box = list.getBoundingClientRect();
  if (event.clientY < box.top + 28) list.scrollTop -= 12;
  else if (event.clientY > box.bottom - 28) list.scrollTop += 12;
}

function accountDragEnd() {
  document.removeEventListener("pointermove", accountDragMove);
  document.removeEventListener("pointerup", accountDragEnd);
  document.removeEventListener("pointercancel", accountDragEnd);
  const row = accountDrag.row;
  const active = accountDrag.active;
  accountDrag.row = null;
  accountDrag.active = false;
  accountDrag.shift = 0;
  document.body.classList.remove("account-dragging");
  if (!row) return;
  row.classList.remove("dragging");
  if (!active) return;
  const list = $("#account-list");
  if (!list) return;
  const ids = $$(".account-item", list).map((item) => item.dataset.accountId);
  // The Nexi site account is not shown in the game list; keep it at the
  // position it had so the backend receives the full account order.
  const all = S.accounts || [];
  for (const account of all) {
    if (account.type !== "nexi") continue;
    const pos = Math.min(all.indexOf(account), ids.length);
    ids.splice(pos, 0, account.id);
  }
  row.style.transition = "transform .18s var(--ease)";
  row.style.transform = "translateY(0)";
  setTimeout(() => {
    if (row.isConnected) {
      row.style.transition = "";
      row.style.transform = "";
    }
    const current = (S.accounts || []).map((account) => account.id);
    if (ids.join("|") !== current.join("|")) reorderAccounts(ids);
  }, 180);
}

async function reorderAccounts(ids) {
  const result = await call("account_reorder", ids);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not reorder accounts.",
      true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
}

async function changeTheme(theme) {
  applyTheme(theme);
  const result = await call("set_theme", theme);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the theme.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Theme: ${THEME_NAMES[theme] || theme}.`);
}

async function applyCustomColor() {
  const input = $("#custom-color-input");
  if (!input) return;
  
  const hex = input.value;
  
  // Apply the custom color using the shared function
  applyCustomColorToTheme(hex);
  
  // Save to backend
  const result = await call("set_custom_color", hex);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save custom colour.", true);
    return;
  }
  
  if (result.state) {
    applyState(result.state);
    // Update the swatch color for the custom theme option
    const customOption = $("[data-theme-option='custom']");
    if (customOption) {
      customOption.style.setProperty("--swatch", hex);
    }
  }
  setStatus(`Custom colour applied: ${hex}`);
  
  // Refresh orb and panorama
  if (typeof startOrb === "function") startOrb();
  if (typeof refreshHomePanorama === "function") refreshHomePanorama();
}

async function changeDesign(design) {
  if (!DESIGNS.includes(design)) return;
  applyDesign(design);
  const result = await call("set_design", design);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the design.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Design: ${DESIGN_NAMES[design] || design}.`);
}

async function changeMode(mode) {
  if (!MODES.includes(mode)) return;
  applyMode(mode);
  const result = await call("set_color_mode", mode);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the colour mode.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Colour mode: ${mode === "light" ? "Light" : "Dark"}.`);
}

async function changeNavPosition(position) {
  if (!NAV_POSITIONS.includes(position)) return;
  applyNavPosition(position);
  const result = await call("set_nav_position", position);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the tab position.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Main tabs: ${position === "left" ? "Left" : "Top"}.`);
}

async function changeBuildsPosition(position) {
  if (!BUILDS_POSITIONS.includes(position)) return;
  applyBuildsPosition(position);
  const result = await call("set_builds_position", position);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the builds panel.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(position === "profiles"
    ? "Builds moved into the Profiles tab."
    : "Builds are back in the sidebar.");
}

async function changeLanguage(language) {
  if (!LANGUAGES.includes(language)) return;
  applyLanguage(language);
  const result = await call("set_language", language);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the language.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Language: ${language === "ru" ? "Русский" : "English"}.`);
}

async function changePet(kind) {
  if (!petKnown(kind)) return;
  applyPet(kind);
  const result = await call("set_pet", kind);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the companion.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  const art = petArt(kind);
  setStatus(`Companion: ${art.label || art.name || kind}.`);
}

async function addPet() {
  const result = await call("pet_pick");
  if (!result || !result.ok) {
    if (result && result.cancelled) return;
    setStatus((result && result.error)
      || "Could not add the companion.", true);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus("Companion added.");
}

async function pickBackground() {
  const result = await call("background_pick");
  if (!result || !result.ok) {
    if (result && result.cancelled) return;
    setStatus((result && result.error)
      || "Could not set the background.", true);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Home background saved.");
}

async function useBackground(file, source) {
  const result = await call("background_use", file, source);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not set the background.", true);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Home background saved.");
}

async function removeBackground(file) {
  const result = await call("background_remove", file);
  if (!result || !result.ok) {
    if (result && result.state) applyState(result.state);
    setStatus((result && result.error)
      || "Could not remove the background.", true);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Background removed from history.");
}

async function refreshBackgrounds() {
  await refreshState();
  fillBackground();
}

async function openBackgroundDefaultsFolder() {
  const result = await call("background_open_defaults");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not open the default backgrounds folder.", true);
  }
}

async function clearBackground() {
  const result = await call("background_clear");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not clear the background.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Home background cleared.");
}

async function removeAccount(accountId) {
  const account = (S.accounts || []).find((item) => item.id === accountId);
  const result = await call("account_remove", accountId);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not remove the account.",
      true);
    return;
  }
  msFlow.active = false;
  elyFlow.active = false;
  if (account && account.type === "nexi") {
    nexiFlow.active = false;
    nexiFlow.login = "";
    nexiFlow.email = "";
  }
  if (typeof nexiLink !== "undefined" && nexiLink.token
      && nexiLink.selected === accountId) {
    closeNexiLinkPrompt();
  }
  if (result.state) applyState(result.state);
  setStatus(account ? `Removed ${account.name}.` : "Account removed.");
}

async function addOfflineAccount() {
  const input = $("#player-name");
  const name = input.value.trim();
  if (!name) {
    setStatus("Type an offline player name first.", true);
    input.focus();
    return;
  }
  const result = await call("account_add_offline", name);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not add the account.",
      true);
    return;
  }
  input.value = "";
  if (result.state) applyState(result.state);
  setStatus(`Offline account “${result.name}” is active.`);
}

async function saveMsClientId(verbose = true) {
  const value = $("#ms-client-id").value.trim();
  const result = await call("set_ms_client_id", value);
  if (!result.ok) {
    setStatus(result.error || "Could not save the Client ID.", true);
    return false;
  }
  if (result.state) applyState(result.state);
  if (verbose) {
    setStatus(value ? "Client ID saved." : "Client ID cleared.");
  }
  return true;
}

function showMsCode(code, uri) {
  msFlow.active = true;
  accountMethod = "microsoft";
  $("#ms-code-value").textContent = code || "…";
  $("#ms-code-hint").textContent =
    `Enter this code at ${uri || "microsoft.com/link"} — the browser ` +
    "should open by itself; you can also open the page on any device.";
  fillAccount();
  if (code && navigator.clipboard) {
    navigator.clipboard.writeText(code).catch(() => {});
  }
}

async function msLogin() {
  const typed = $("#ms-client-id").value.trim();
  if (typed !== ((S.ms && S.ms.client_id) || "")) {
    if (!(await saveMsClientId(false))) return;
  }
  const result = await call("ms_login");
  if (!result.ok) {
    setStatus(result.error || "Could not start Microsoft sign-in.", true);
    return;
  }
  showMsCode(result.user_code, result.verification_uri);
  setStatus("Waiting for Microsoft sign-in…");
}

async function msCancel() {
  await call("ms_cancel_login");
  msFlow.active = false;
  fillAccount();
  setStatus("Microsoft sign-in cancelled.");
}

/* ---------------------------------------------- per-profile game defaults */

const GAME_DEFAULTS = {
  gui_scale: 0, fov: 70, render_distance: 12,
  brightness: 50, particles: 0, fps_limit: 260,
  mouse_sensitivity: 100, language: "en_us", apply_on_launch: true,
};
const GAME_DEFAULT_LIMITS = {
  gui_scale: [0, 4], fov: [30, 110], render_distance: [2, 32],
  brightness: [0, 100], particles: [0, 2], fps_limit: [1, 260],
  mouse_sensitivity: [0, 200],
};

function normalizeGameDefaults(values) {
  const data = { ...GAME_DEFAULTS };
  if (values && typeof values === "object") {
    for (const [key, [low, high]] of Object.entries(GAME_DEFAULT_LIMITS)) {
      const value = Number(values[key]);
      if (Number.isFinite(value)) {
        data[key] = Math.max(low, Math.min(high, Math.round(value)));
      }
    }
    const language = String(values.language || data.language).toLowerCase();
    data.language = ["en_us", "ru_ru"].includes(language)
      ? language : "en_us";
    data.apply_on_launch = values.apply_on_launch !== false;
  }
  return data;
}

function updateRangeFill(input) {
  if (!input) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max);
  const value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty("--fill", `${Math.max(0, Math.min(100, pct))}%`);
}

function renderDefaultsValues() {
  const fov = $("#default-fov");
  const distance = $("#default-distance");
  const brightness = $("#default-brightness");
  const sensitivity = $("#default-sensitivity");
  for (const input of [fov, distance, brightness, sensitivity]) {
    updateRangeFill(input);
  }
  if (fov) $("#default-fov-value").textContent = `${fov.value}°`;
  if (distance) $("#default-distance-value").textContent = distance.value;
  if (brightness) {
    $("#default-brightness-value").textContent = `${brightness.value}%`;
  }
  if (sensitivity) {
    $("#default-sensitivity-value").textContent = `${sensitivity.value}%`;
  }
}

function fillGameDefaults() {
  const hasProfile = !!S.instance;
  const values = normalizeGameDefaults(S.instance && S.instance.defaults);
  const fields = {
    "#default-gui-scale": values.gui_scale,
    "#default-particles": values.particles,
    "#default-fps": values.fps_limit,
    "#default-fov": values.fov,
    "#default-distance": values.render_distance,
    "#default-brightness": values.brightness,
    "#default-sensitivity": values.mouse_sensitivity,
    "#default-language": values.language,
  };
  for (const [selector, value] of Object.entries(fields)) {
    const input = $(selector);
    if (!input) continue;
    // Never fight the pointer while a slider is being dragged.
    if (!m3FieldActive(input)) input.value = String(value);
    input.disabled = !hasProfile;
  }
  const autoApply = $("#default-apply-on-launch");
  if (autoApply) {
    autoApply.checked = values.apply_on_launch;
    autoApply.disabled = !hasProfile;
  }
  const label = $("#defaults-profile");
  if (label) {
    label.textContent = hasProfile ? S.instance.name : "No profile selected";
  }
  const apply = $("#btn-apply-defaults");
  if (apply) {
    apply.disabled = false;
    gateControl(apply, hasProfile ? "" : "Select a profile first.");
  }
  renderDefaultsValues();
}

function readGameDefaults() {
  const value = (selector, fallback) => {
    const input = $(selector);
    return input ? input.value : fallback;
  };
  return normalizeGameDefaults({
    gui_scale: value("#default-gui-scale", 0),
    particles: value("#default-particles", 0),
    fps_limit: value("#default-fps", 260),
    fov: value("#default-fov", 70),
    render_distance: value("#default-distance", 12),
    brightness: value("#default-brightness", 50),
    mouse_sensitivity: value("#default-sensitivity", 100),
    language: value("#default-language", "en_us"),
    apply_on_launch: $("#default-apply-on-launch")?.checked !== false,
  });
}

let defaultsSaveTimer = 0;

function queueGameDefaultsSave() {
  if (!S.instance) return;
  clearTimeout(defaultsSaveTimer);
  defaultsSaveTimer = setTimeout(saveGameDefaults, 250);
}

async function saveGameDefaults() {
  clearTimeout(defaultsSaveTimer);
  if (!S.instance) return;
  const slug = S.instance.slug;
  const result = await call("set_game_defaults", readGameDefaults());
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save game defaults.",
              true);
    return;
  }
  // Adopt the saved state only while the same profile is still selected.
  if (result.state && S.instance && S.instance.slug === slug) {
    applyState(result.state);
  }
}

async function applyGameDefaults() {
  if (!S.instance) return;
  const result = await call("apply_game_defaults", readGameDefaults());
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not write options.txt.", true);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(result.message || "Game defaults written to options.txt.");
}

async function applyJavaPath() {
  const value = $("#java-path").value.trim();
  const result = await call("set_java", value);
  if (result.state) applyState(result.state);
  if (result.ok) {
    setStatus(result.state && result.state.java
      ? `Java set: ${result.state.java}`
      : "Java set to automatic.");
  } else {
    setStatus(result.error || "That Java path is not valid.", true);
  }
}

async function pickJava() {
  const result = await call("pick_java");
  if (result.cancelled) return;
  if (result.state) applyState(result.state);
  if (result.ok) setStatus(`Java set: ${result.state.java}`);
  else setStatus(result.error || "Could not set Java.", true);
}

async function useAutoJava() {
  const result = await call("set_java", "");
  if (result.state) applyState(result.state);
  setStatus("Java set to automatic.");
}

let playBusy = false;

function runningSlugs() {
  if (Array.isArray(S.running)) return S.running;
  return S.game_running && S.game_instance ? [S.game_instance] : [];
}

function startingSlugs() {
  return Array.isArray(S.launching_slugs) ? S.launching_slugs : [];
}

function isInstanceRunning(slug) {
  return !!slug && runningSlugs().includes(slug);
}

function isInstanceStarting(slug) {
  return !!slug && startingSlugs().includes(slug);
}

function withoutSlug(list, slug) {
  return (list || []).filter((item) => item !== slug);
}

function markStarting(slug) {
  if (!slug) return;
  S.launching_slugs = withoutSlug(startingSlugs(), slug).concat(slug);
  S.launching = true;
}

function clearStarting(slug) {
  S.launching_slugs = withoutSlug(startingSlugs(), slug);
  S.launching = S.launching_slugs.length > 0;
}

function markRunning(slug) {
  if (!slug) return;
  S.running = withoutSlug(runningSlugs(), slug).concat(slug);
  S.game_running = true;
  if (S.selected === slug) S.game_instance = slug;
}

function clearRunning(slug) {
  S.running = withoutSlug(runningSlugs(), slug);
  S.game_running = S.running.length > 0;
  if (S.game_instance === slug) S.game_instance = S.running[0] || "";
}

function syncPlay() {
  const slug = S.instance ? S.instance.slug : "";
  const starting = isInstanceStarting(slug);
  const showRunning = isInstanceRunning(slug);
  const play = $("#btn-play");
  const row = $("#play-running");
  play.classList.toggle("hidden", showRunning);
  row.classList.toggle("hidden", !showRunning);
  play.classList.toggle("starting", starting);
  play.disabled = starting || playBusy || showRunning;
  play.title = showRunning ? "This profile is already running." : "";
  $("#play-label").textContent = starting ? "Starting…" : "Play";
  $("#btn-stop").disabled = playBusy || !showRunning;
  $("#btn-restart").disabled = playBusy || !showRunning;
  if (typeof syncHome === "function") syncHome();
}

async function play() {
  const slug = S.instance ? S.instance.slug : "";
  if (!slug || playBusy || isInstanceRunning(slug)
      || isInstanceStarting(slug)) return;
  markStarting(slug);
  syncPlay();
  setStatus(`Starting "${S.instance.name}"…`);
  const result = await call("play");
  if (!result.ok) {
    clearStarting(slug);
    syncPlay();
    setStatus(result.error || "Could not start the game.", true);
  } else {
    // Pick up the launch time so Home can list this build first.
    refreshState();
  }
}

async function stopGame() {
  if (playBusy || !S.instance) return;
  const slug = S.instance.slug;
  playBusy = true;
  syncPlay();
  setStatus("Stopping the game…");
  const result = await call("game_stop");
  playBusy = false;
  if (!result.ok) {
    syncPlay();
    setStatus(result.error || "Could not stop the game.", true);
    return;
  }
  clearRunning(slug);
  clearStarting(slug);
  syncPlay();
  setStatus(result.message || "Game stopped.");
}

async function restartGame() {
  if (playBusy || !S.instance) return;
  const slug = S.instance.slug;
  playBusy = true;
  clearRunning(slug);
  markStarting(slug);
  syncPlay();
  setStatus("Restarting the game…");
  const result = await call("game_restart");
  playBusy = false;
  if (!result.ok) {
    clearStarting(slug);
    syncPlay();
    setStatus(result.error || "Could not restart the game.", true);
  }
}

/* delete: two clicks, the second one really removes the profile. The menu stays
   open between them, so the target slug is kept here rather than read from the
   selection (the menu can point at a profile that is not selected yet). */
let confirmTimer = null;
let deleteSlug = "";

function resetDeleteConfirm() {
  clearTimeout(confirmTimer);
  confirmTimer = null;
  deleteSlug = "";
  const button = $('#profile-menu [data-profile-action="delete"]');
  if (!button) return;
  button.classList.remove("confirm");
  button.querySelector(".ctx-label").textContent = "Delete";
}

function onDelete(slug) {
  const target = slug || (S.instance ? S.instance.slug : "");
  if (!target) return;
  const button = $('#profile-menu [data-profile-action="delete"]');
  if (!button) return;
  if (deleteSlug !== target || !button.classList.contains("confirm")) {
    resetDeleteConfirm();
    deleteSlug = target;
    button.classList.add("confirm");
    button.querySelector(".ctx-label").textContent = "Confirm delete";
    const item = S.instances.find((inst) => inst.slug === target);
    const name = item ? item.name : target;
    setStatus(`Press Delete again to permanently remove "${name}" — its worlds, mods and configs are deleted, shared versions stay.`);
    confirmTimer = setTimeout(resetDeleteConfirm, 5000);
    return;
  }
  resetDeleteConfirm();
  hideProfileMenu();
  call("delete", target).then(async (result) => {
    resetDeleteConfirm();
    if (result.state) applyState(result.state);
    else await refreshState();
    if (result.message) setStatus(result.message);
  });
}
