"use strict";

/* ===================================================== Nexi site module ===

   Everything that talks to the Nexi site lives here: the Nexi ID sign-in,
   the linked Minecraft account, the site profile tab, friends, clans, shared
   builds, presence and every widget that shows them. friends.js and
   shared.js only fill in their parts of this module; their entry points check
   the switch below before they touch the network.

   SITE_MODULE_ENABLED is the single switch for all of it. This is groundwork
   for the future: set it to false and the launcher stops being a site client —
   body gets the `site-disabled` class, so the site widgets disappear, and no
   site request is started — while Minecraft, mods and builds keep working
   locally. Keep site calls in this file, friends.js and shared.js so that one
   variable really turns the whole feature off. */

const SITE_MODULE_ENABLED = false;

function siteModuleEnabled() {
  return SITE_MODULE_ENABLED === true;
}

/* ------------------------------------------------------------- site avatar */

function siteSkinNode(type, name, uuid) {
  const holder = document.createElement("span");
  holder.className = "site-skin";
  const initial = (name || "?").slice(0, 1).toUpperCase();
  holder.textContent = initial;
  if (type === "microsoft" && /^[0-9a-f]{32}$/i.test(uuid || "")) {
    const img = document.createElement("img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = `https://mc-heads.net/avatar/${uuid}/64`;
    img.addEventListener("error", () => {
      img.remove();
      holder.textContent = initial;
    });
    holder.replaceChildren(img);
  } else if (type === "ely" && name) {
    const url = "https://skinsystem.ely.by/skins/"
      + encodeURIComponent(name) + ".png";
    const probe = new Image();
    probe.addEventListener("load", () => {
      if (!holder.isConnected) return;
      const head = document.createElement("div");
      head.className = "skin-head";
      head.style.backgroundImage = `url("${url}")`;
      holder.replaceChildren(head);
    });
    probe.src = url;
  }
  return holder;
}

function renderSiteButton() {
  const button = $("#btn-site-profile");
  if (!button) return;
  const accounts = S.accounts || [];
  const nexi = accounts.find((account) => account.type === "nexi") || null;
  const active = accounts.find((account) => account.active)
    || accounts.find((account) => account.id === S.active_account) || null;
  const linked = (nexi && nexi.mc) || {};
  const linkedSkin = (linked.type === "microsoft"
    && /^[0-9a-f]{32}$/i.test(linked.uuid || ""))
    || (linked.type === "ely" && !!linked.name);
  const source = linkedSkin ? linked : (active || {});
  const type = source.type || "offline";
  const uuid = source.uuid || "";
  let name = source.name || "";
  if (!name && nexi) name = nexi.name;
  button.replaceChildren(siteSkinNode(type, name, uuid));
  const title = nexi
    ? "Open your profile on the Nexi site"
    : "Sign in with Nexi to open your site profile";
  button.title = title;
  button.setAttribute("aria-label", title);
}

/* ---------------------------------------------------------- site profile */

async function openSiteProfile() {
  if (!siteModuleEnabled()) return;
  const result = await call("site_profile_url");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not open the site profile.", true);
    return;
  }
  const frame = $("#site-frame");
  if (frame.dataset.url !== result.url) {
    frame.src = result.url;
    frame.dataset.url = result.url;
  }
  if (editSlug) resetCreateMode();
  setScreen("site");
}

/* --------------------------------------------------------- nexi account */

/* The Nexi part of the Accounts settings tab. settings.js keeps the rest of
   the tab (Microsoft/Ely.by/offline) and simply calls this. */
function fillNexiAccount(accounts) {
  if (!siteModuleEnabled()) return;
  const nexiAccount = (accounts || []).find((account) => account.type === "nexi")
    || null;
  const nexiStatus = $("#nexi-status");
  if (nexiStatus) {
    nexiStatus.textContent = nexiAccount ? "signed in" : "not signed in";
  }
  const showNexiProfile = !!nexiAccount && !nexiFlow.active;
  $("#nexi-signed-out").classList.toggle(
    "hidden", !!nexiAccount || nexiFlow.active);
  $("#nexi-signin").classList.toggle(
    "hidden", !!nexiAccount || nexiFlow.active);
  $("#nexi-code-box").classList.toggle("hidden", !nexiFlow.active);
  $("#nexi-profile").classList.toggle("hidden", !showNexiProfile);
  if (showNexiProfile) fillNexiProfile(nexiAccount);
  const baseUrl = $("#nexi-base-url");
  if (baseUrl && !m3FieldActive(baseUrl)) {
    baseUrl.value = (S.nexi && S.nexi.base_url) || "";
  }
  renderSiteButton();
  if (typeof renderFriendsGate === "function") renderFriendsGate();
}

function fillNexiProfile(account) {
  const mc = account.mc || {};
  $("#nexi-avatar").textContent =
    (account.name || "?").slice(0, 1).toUpperCase();
  $("#nexi-name").textContent = account.name || "Nexi account";
  const handle = [];
  if (account.handle) handle.push(account.handle);
  if (account.nexi_id) handle.push(`Nexi ID: ${account.nexi_id}`);
  $("#nexi-handle").textContent = handle.join(" · ") || "—";

  $("#nexi-mc-name").textContent = mc.name || "—";
  const mcHint = [mc.label || "Offline", mc.custom ? "linked" : "default"];
  if (mc.uuid) mcHint.push(mc.uuid);
  $("#nexi-mc-hint").textContent = mcHint.join(" · ");

  const linkBtn = $("#btn-nexi-link-mc");
  const unlinkBtn = $("#btn-nexi-unlink-mc");
  const linked = !!mc.custom;
  linkBtn.textContent = linked ? "Change linked account" : "Link account";
  unlinkBtn.classList.toggle("hidden", !linked);
}

async function nexiLogin() {
  const login = $("#nexi-login").value.trim();
  const password = $("#nexi-password").value;
  if (!login || !password) {
    setStatus("Enter your Nexi ID and password.", true);
    return;
  }
  const button = $("#btn-nexi-login");
  button.disabled = true;
  setStatus("Sending the sign-in code…");
  const result = await call("nexi_login", login, password);
  button.disabled = false;
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Nexi sign-in failed.", true);
    return;
  }
  nexiFlow.active = true;
  nexiFlow.login = login;
  nexiFlow.email = result.email || "";
  $("#nexi-password").value = "";
  $("#nexi-code").value = "";
  $("#nexi-code-hint").textContent = nexiFlow.email
    ? `We sent a 6-digit code to ${nexiFlow.email}. It is valid for 15 minutes.`
    : "We sent a 6-digit code to the e-mail on the account.";
  fillAccount();
  $("#nexi-code").focus();
  setStatus("Enter the code from the e-mail.");
}

async function nexiBrowserLogin() {
  const button = $("#btn-nexi-browser");
  if (button) button.disabled = true;
  setStatus("Waiting for Nexi sign-in in the browser…");
  const result = await call("nexi_browser_login");
  if (!result || !result.ok) {
    if (button) button.disabled = false;
    setStatus((result && result.error) || "Could not start browser sign-in.",
      true);
  }
}

async function nexiVerify() {
  const code = $("#nexi-code").value.trim();
  if (!code) {
    setStatus("Enter the 6-digit code from the e-mail.", true);
    return;
  }
  const button = $("#btn-nexi-verify");
  button.disabled = true;
  const result = await call("nexi_verify", code, nexiFlow.login || "");
  button.disabled = false;
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not confirm the code.", true);
    return;
  }
  nexiFlow.active = false;
  nexiFlow.login = "";
  nexiFlow.email = "";
  $("#nexi-code").value = "";
  if (result.state) applyState(result.state);
  else fillAccount();
  setStatus(`Signed in as ${result.name || "your Nexi account"}.`);
}

async function nexiCancel() {
  await call("nexi_cancel_login");
  nexiFlow.active = false;
  nexiFlow.login = "";
  nexiFlow.email = "";
  $("#nexi-code").value = "";
  fillAccount();
  setStatus("Nexi sign-in cancelled.");
}

async function nexiLogout() {
  const result = await call("nexi_logout");
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not sign out of Nexi.", true);
    return;
  }
  nexiFlow.active = false;
  nexiFlow.login = "";
  nexiFlow.email = "";
  if (result.state) applyState(result.state);
  setStatus("Signed out of Nexi.");
}

async function nexiRefresh() {
  const result = await call("nexi_profile");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not refresh the Nexi profile.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus("Nexi profile refreshed.");
}

async function nexiLinkMc() {
  const result = await call("nexi_link_start");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not start linking the Minecraft account.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus("Choose an account in the launcher window.");
}

/* The site opened nexi://link?token=... or the launcher asked the site for a
   link: offer the accounts that are actually signed in here. */
const nexiLink = { token: "", busy: false, selected: "" };

function nexiLinkStatus(text, error = false) {
  const node = $("#nexi-link-status");
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("hidden", !text);
  node.classList.toggle("error", !!error);
}

function nexiLinkAccountType(account) {
  return account.type === "microsoft" ? "Microsoft" : "Ely.by";
}

function syncNexiLinkButtons() {
  const confirm = $("#btn-nexi-link-confirm");
  if (!confirm) return;
  const rows = $$("#nexi-link-accounts .nexi-link-account").length;
  confirm.disabled = nexiLink.busy;
  gateControl(confirm, !rows ? "No accounts to link here."
    : (!nexiLink.selected ? "Select an account to link." : ""));
}

function renderNexiLinkAccounts(accounts) {
  const box = $("#nexi-link-accounts");
  if (!box) return;
  box.replaceChildren();
  if (!accounts.length) {
    const empty = document.createElement("p");
    empty.className = "nexi-link-empty";
    empty.textContent = "No Microsoft or Ely.by account is signed in here. "
      + "Sign in under Settings → Accounts, then start the link again.";
    box.appendChild(empty);
    return;
  }
  for (const account of accounts) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "nexi-link-account"
      + (account.id === nexiLink.selected ? " on" : "");
    row.dataset.accountId = account.id;
    row.appendChild(accountAvatar(account));
    const main = document.createElement("span");
    main.className = "nexi-link-account-main";
    const name = document.createElement("span");
    name.className = "nexi-link-account-name";
    name.textContent = account.name || "Player";
    const type = document.createElement("span");
    type.className = "nexi-link-account-type";
    type.textContent = nexiLinkAccountType(account);
    main.append(name, type);
    row.appendChild(main);
    row.addEventListener("click", () => {
      nexiLink.selected = account.id;
      renderNexiLinkAccounts(accounts);
      nexiLinkStatus("");
      syncNexiLinkButtons();
    });
    box.appendChild(row);
  }
}

function showNexiLinkPrompt(ev) {
  if (!siteModuleEnabled()) return;
  const modal = $("#nexi-link-modal");
  if (!modal) return;
  const accounts = Array.isArray(ev.accounts) ? ev.accounts : [];
  nexiLink.token = String(ev.token || "");
  nexiLink.busy = false;
  nexiLink.selected = (accounts.find((account) => account.active)
    || accounts[0] || {}).id || "";
  const text = $("#nexi-link-text");
  if (text) {
    const who = String(ev.display_name || "Nexi ID");
    const handle = ev.handle ? ` (${ev.handle})` : "";
    text.textContent = `Link a Minecraft account to Nexi ID ${who}${handle}? `
      + "Choose the account you are signed in with — it will be saved on "
      + "the site.";
  }
  renderNexiLinkAccounts(accounts);
  nexiLinkStatus("");
  syncNexiLinkButtons();
  document.body.classList.add("mirror-open");
  modal.classList.remove("hidden");
  const confirm = $("#btn-nexi-link-confirm");
  if (confirm && !confirm.disabled) confirm.focus();
}

function closeNexiLinkPrompt() {
  const modal = $("#nexi-link-modal");
  if (modal) modal.classList.add("hidden");
  document.body.classList.remove("mirror-open");
  nexiLink.token = "";
  nexiLink.selected = "";
  nexiLink.busy = false;
  nexiLinkStatus("");
}

async function nexiLinkConfirm() {
  if (nexiLink.busy || !nexiLink.token || !nexiLink.selected) return;
  nexiLink.busy = true;
  syncNexiLinkButtons();
  nexiLinkStatus("Linking…");
  const result = await call("nexi_link_account", nexiLink.token,
    nexiLink.selected);
  nexiLink.busy = false;
  if (!result || !result.ok) {
    nexiLinkStatus((result && result.error)
      || "Could not link the Minecraft account.", true);
    syncNexiLinkButtons();
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  closeNexiLinkPrompt();
  setStatus(result.message || "Minecraft account linked.");
}

async function nexiUnlinkMc() {
  const result = await call("nexi_unlink_minecraft");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not unlink the Minecraft account.", true);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(result.message || "Minecraft link removed.");
}

async function saveNexiBaseUrl() {
  const value = $("#nexi-base-url").value.trim();
  const result = await call("set_nexi_base_url", value);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the Nexi site address.", true);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus("Nexi site address saved.");
}

/* --------------------------------------------------------------- bindings */

let siteBound = false;

function initSiteModule() {
  // The switch also owns the interface: everything site-related is hidden by
  // this class, so a disabled module cannot be reached from the UI.
  document.body.classList.toggle("site-disabled", !siteModuleEnabled());
  if (!siteModuleEnabled() || siteBound) return;
  siteBound = true;

  const onClick = (id, handler) => {
    const node = $("#" + id);
    if (node) node.addEventListener("click", handler);
  };
  const onEnter = (id, handler) => {
    const node = $("#" + id);
    if (node) {
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter") handler();
      });
    }
  };

  onClick("btn-site-profile", openSiteProfile);
  onClick("btn-nexi-login", nexiLogin);
  onClick("btn-nexi-browser", nexiBrowserLogin);
  onClick("btn-nexi-verify", nexiVerify);
  onClick("btn-nexi-cancel", nexiCancel);
  onClick("btn-nexi-logout", nexiLogout);
  onClick("btn-nexi-refresh", nexiRefresh);
  onClick("btn-nexi-link-mc", nexiLinkMc);
  onClick("btn-nexi-unlink-mc", nexiUnlinkMc);
  onClick("btn-save-nexi-url", saveNexiBaseUrl);
  onClick("btn-nexi-link-close", closeNexiLinkPrompt);
  onClick("btn-nexi-link-cancel", closeNexiLinkPrompt);
  onClick("btn-nexi-link-confirm", nexiLinkConfirm);
  $$("[data-nexi-link-close]").forEach((node) => {
    node.addEventListener("click", closeNexiLinkPrompt);
  });
  for (const id of ["nexi-login", "nexi-password"]) {
    onEnter(id, nexiLogin);
  }
  onEnter("nexi-code", nexiVerify);
  onEnter("nexi-base-url", saveNexiBaseUrl);

  if (typeof bindFriends === "function") bindFriends();
  if (typeof bindShared === "function") bindShared();
}
