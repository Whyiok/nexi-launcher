"use strict";

/* ------------------------------------------------ worlds, servers, packs */

/* A small dialog used by the management panes. The files dialog only carries
   one field, so this one builds arbitrary fields on demand. */
let manageDialog = null;
let manageDialogHandler = null;

function manageDialogClose() {
  if (!manageDialog) return;
  manageDialog.classList.add("hidden");
  manageDialogHandler = null;
}

function manageDialogOpen({ title, text = "", body = null, ok = "Save",
                           danger = false, onOk = null }) {
  if (!manageDialog) {
    manageDialog = document.createElement("div");
    manageDialog.className = "files-dialog hidden";
    manageDialog.id = "manage-dialog";
    manageDialog.innerHTML = `
      <div class="files-dialog-card">
        <div class="files-dialog-title"></div>
        <p class="files-dialog-text"></p>
        <div class="manage-dialog-body"></div>
        <div class="files-dialog-actions">
          <button class="btn ghost" type="button" data-manage-cancel>Cancel</button>
          <button class="btn" type="button" data-manage-ok></button>
        </div>
      </div>`;
    document.body.appendChild(manageDialog);
    manageDialog.addEventListener("click", (event) => {
      if (event.target === manageDialog
          || event.target.closest("[data-manage-cancel]")) {
        manageDialogClose();
        return;
      }
      const okButton = event.target.closest("[data-manage-ok]");
      if (okButton && manageDialogHandler) manageDialogHandler();
    });
  }
  manageDialog.querySelector(".files-dialog-title").textContent = title;
  const textNode = manageDialog.querySelector(".files-dialog-text");
  textNode.textContent = text;
  textNode.classList.toggle("hidden", !text);
  const bodyNode = manageDialog.querySelector(".manage-dialog-body");
  bodyNode.replaceChildren();
  if (body) bodyNode.appendChild(body);
  const okButton = manageDialog.querySelector("[data-manage-ok]");
  okButton.textContent = ok;
  okButton.classList.toggle("danger", !!danger);
  manageDialogHandler = onOk;
  manageDialog.classList.remove("hidden");
  const field = bodyNode.querySelector("input, select, textarea");
  if (field) {
    field.focus();
    if (field.select) field.select();
  } else {
    okButton.focus();
  }
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !manageDialog
      || manageDialog.classList.contains("hidden")) return;
  manageDialogClose();
});

function manageField(label, value = "", placeholder = "") {
  const wrap = elem("label", "manage-field");
  wrap.appendChild(elem("span", "hint", label));
  const input = elem("input", "input");
  input.type = "text";
  input.value = value;
  input.placeholder = placeholder;
  input.autocomplete = "off";
  wrap.appendChild(input);
  return wrap;
}

/* ---------------------------------------------------------------- worlds */

/* Same compact action as a mod row: the icon alone, with its name shown
   underneath on hover (see .files-tool-label). */
function worldButton(icon, title, onClick, danger = false) {
  const button = elem("button", "btn ghost sm pane-icon-btn quick files-tool");
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  if (danger) button.classList.add("danger");
  button.appendChild(iconNode(icon));
  button.appendChild(elem("span", "files-tool-label", title));
  button.addEventListener("click", onClick);
  return button;
}

/* Minecraft writes a 64x64 preview into each save; the glyph is the fallback
   for worlds that have never been rendered (and while the image loads). */
function worldAvatar(world) {
  const node = elem("span", "avatar pane-icon");
  node.appendChild(iconNode("i-world"));
  if (!world.icon) return node;
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  img.src = world.icon;
  img.addEventListener("error", () => img.remove());
  node.appendChild(img);
  return node;
}

function buildWorldRow(world) {
  const row = elem("div", "pane-row");
  // Same anatomy as a mod row: a square preview, then the caption column.
  row.appendChild(worldAvatar(world));
  const text = elem("div", "pane-row-text");
  const title = elem("span", "pane-row-title", world.name);
  title.title = "Open the world folder";
  title.style.cursor = "pointer";
  title.addEventListener("click", () =>
    call("open_instance", "worlds", world.name));
  text.appendChild(title);
  text.appendChild(elem("span", "pane-row-meta",
    [fmtSize(world.size), world.modified].filter(Boolean).join(" · ")));
  row.appendChild(text);

  // World tools stay off screen until the row is hovered, exactly like the
  // mod list, so the pane reads as preview + name + size.
  const action = (icon, title, onClick, danger = false) => {
    const button = worldButton(icon, title, onClick, danger);
    button.classList.add("row-act");
    return button;
  };
  const actions = elem("div", "pane-row-actions");
  actions.appendChild(action("i-world", "3D map",
    () => openWorldMap(S.instance.slug, world.name, world.name,
                       S.instance.name)));
  actions.appendChild(action("i-play", "Play",
    () => playWorld(world.name)));
  actions.appendChild(action("i-archive", "Backup",
    () => worldAction("backup", world.name)));
  actions.appendChild(action("i-import", "Export",
    () => worldExport(world.name)));
  actions.appendChild(action("i-edit", "Rename",
    () => renameWorld(world.name)));
  actions.appendChild(action("i-copy", "Duplicate",
    () => worldAction("duplicate", world.name)));
  actions.appendChild(action("i-trash", "Delete",
    () => confirmDeleteWorld(world.name), true));
  row.appendChild(actions);
  return row;
}

function renderWorldRows(list, worlds) {
  reconcileRows(list, worlds.map((world) => ({
    key: "world:" + world.name,
    signature: [world.name, world.size, world.modified,
                world.icon || ""].join("|"),
    build: () => buildWorldRow(world),
  })));
}

async function playWorld(world) {
  if (!S.instance) return;
  setStatus(`Starting "${world}"…`);
  const result = await call("play", world);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not start the world.", true);
    return;
  }
  await refreshState();
  setStatus(`Starting "${world}"…`);
}

async function worldAction(action, world, name = "") {
  if (!S.instance) return;
  const result = await call("world_action", S.instance.slug, action, world,
                            name);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not change the world.", true);
    return false;
  }
  setStatus(result.message || "Done.");
  await loadProfileContents(true, true);
  return true;
}

function renameWorld(world) {
  const body = document.createElement("div");
  body.appendChild(manageField("New world name", world));
  manageDialogOpen({
    title: "Rename world",
    text: "Minecraft stores the folder under this name.",
    body,
    ok: "Rename",
    onOk: async () => {
      const value = body.querySelector("input").value.trim();
      if (!value) return;
      manageDialogClose();
      await worldAction("rename", world, value);
    },
  });
}

function deleteWorld(world) {
  manageDialogOpen({
    title: "Delete world",
    text: `Delete "${world}"? A copy is moved to this profile's `
      + "backups/deleted-worlds folder, so it can still be recovered there.",
    ok: "Delete",
    danger: true,
    onOk: async () => {
      manageDialogClose();
      await worldAction("delete", world);
    },
  });
}

function confirmDeleteWorld(world) {
  deleteWorld(world);
}

async function worldExport(world) {
  if (!S.instance) return;
  const result = await call("world_export", S.instance.slug, world);
  if (!result || result.cancelled) return;
  setStatus(result.ok ? (result.message || "World exported.")
    : (result.error || "Could not export the world."), !result.ok);
}

async function importWorld() {
  if (!S.instance) return;
  const result = await call("world_import", S.instance.slug);
  if (!result || result.cancelled) return;
  setStatus(result.ok ? (result.message || "World imported.")
    : (result.error || "Could not import the world."), !result.ok);
  if (result.ok) await loadProfileContents(true, true);
}

/* Drop or pick a .zip world archive; the launcher unpacks it into saves. */
const WORLD_UPLOAD_MAX = 128 * 1024 * 1024;

async function uploadWorldArchive(file) {
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  const name = (file && file.name) || "";
  if (!/\.(zip|rar|7z)$/i.test(name)) {
    setStatus("Drop a .zip, .rar or .7z world archive — it unpacks automatically.",
              true);
    return;
  }
  if (file.size > WORLD_UPLOAD_MAX) {
    setStatus("That world is larger than 128 MB — use Import and pick the file instead.",
              true);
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
    result = await call("world_import_upload", S.instance.slug, name, data);
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  if (result && result.ok) {
    setStatus(result.message || "World imported.");
    await loadProfileContents(true, true);
  } else {
    setStatus((result && result.error) || "Could not import the world.", true);
  }
}

function bindWorldDrop() {
  const zone = $("#world-drop");
  const input = $("#world-file");
  if (!zone || !input) return;
  const pick = () => input.click();
  zone.addEventListener("click", (event) => {
    // The synthetic input click bubbles back here; only the zone opens it.
    if (event.target === input) return;
    pick();
  });
  zone.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    pick();
  });
  input.addEventListener("change", () => {
    const file = input.files && input.files[0];
    input.value = "";
    if (file) uploadWorldArchive(file);
  });
}

async function openWorldBackups() {
  if (!S.instance) return;
  const slug = S.instance.slug;
  const result = await call("world_backups", slug);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not read the backups.", true);
    return;
  }
  const backups = result.backups || [];
  if (!backups.length) {
    setStatus("There are no world backups for this profile yet.");
    return;
  }
  const body = document.createElement("div");
  body.className = "manage-list";
  for (const backup of backups) {
    const card = elem("div", "manage-list-item");
    const head = elem("div", "manage-list-head");
    head.appendChild(elem("span", "pane-row-title", backup.archive));
    head.appendChild(elem("span", "pane-row-meta",
      `${backup.modified} · ${fmtSize(backup.size)}`));
    card.appendChild(head);
    const worlds = elem("div", "manage-chips");
    for (const world of backup.worlds) {
      const chip = elem("button", "btn ghost sm", world);
      chip.type = "button";
      chip.title = `Restore "${world}" as a copy`;
      chip.addEventListener("click", async () => {
        manageDialogClose();
        const restored = await call("world_restore", slug,
                                    backup.archive, world);
        setStatus(restored && restored.ok
          ? (restored.message || "World restored.")
          : ((restored && restored.error) || "Could not restore the world."),
          !(restored && restored.ok));
        if (restored && restored.ok) await loadProfileContents(true, true);
      });
      worlds.appendChild(chip);
    }
    card.appendChild(worlds);
    body.appendChild(card);
  }
  manageDialogOpen({
    title: "Restore a backup",
    text: "A restored world is added as a copy; your current worlds stay "
      + "untouched.",
    body,
    ok: "Close",
    onOk: manageDialogClose,
  });
}

/* --------------------------------------------------------------- servers */

const serverState = { slug: "", servers: [], pings: null, loading: false,
                      seq: 0, pingSeq: 0 };

function serverMeta(server, index) {
  const ping = serverState.pings && serverState.pings[index];
  if (!ping) return server.ip;
  if (!ping.online) return `${server.ip} · offline`;
  const players = ping.players_max
    ? `${ping.players_online}/${ping.players_max}` : "";
  return [server.ip, players, `${ping.latency} ms`,
          ping.version].filter(Boolean).join(" · ");
}

function serverPingTitle(server, index) {
  const ping = serverState.pings && serverState.pings[index];
  if (!ping) return `Play "${server.name || server.ip}"`;
  if (!ping.online) return `${server.ip} — no response`;
  return [ping.motd, `${ping.players_online}/${ping.players_max} players`,
          ping.version].filter(Boolean).join("\n");
}

function buildServerRow(server, index) {
  const row = elem("div", "pane-row");
  const icon = elem("span", "pane-icon");
  if (server.icon) {
    const img = new Image();
    img.alt = "";
    img.src = server.icon;
    img.addEventListener("error", () => {
      img.remove();
      icon.appendChild(iconNode("i-network"));
    });
    icon.appendChild(img);
  } else {
    icon.appendChild(iconNode("i-network"));
  }
  row.appendChild(icon);
  const text = elem("div", "pane-row-text");
  text.appendChild(elem("span", "pane-row-title",
                        server.name || server.ip));
  const ping = serverState.pings && serverState.pings[index];
  const motd = ping && ping.online ? (ping.motd || "").trim() : "";
  if (motd) text.appendChild(elem("span", "pane-row-motd", motd));
  text.appendChild(elem("span", "pane-row-meta",
                        serverMeta(server, index)));
  row.appendChild(text);
  const actions = elem("div", "pane-row-actions");
  const join = worldButton("i-play", "Play", () => joinServer(server));
  join.classList.remove("ghost");
  join.classList.add("primary", "row-act");
  actions.appendChild(join);
  const action = (icon, title, onClick, danger = false) => {
    const button = worldButton(icon, title, onClick, danger);
    button.classList.add("row-act");
    return button;
  };
  actions.appendChild(action("i-edit", "Edit",
    () => editServer(server, index)));
  actions.appendChild(action("i-trash", "Remove",
    () => removeServer(index), true));
  row.appendChild(actions);
  return row;
}

function renderServerPane() {
  const list = $("#pane-servers-list");
  if (!list) return;
  const sub = $("#pane-servers-sub");
  const statusRow = (signature, text) => ({
    key: "__status", signature,
    build: () => elem("div", "pane-empty", text),
  });
  if (!S.instance) {
    reconcileRows(list, [statusRow("no-profile", "Select a profile first.")]);
    if (sub) sub.textContent = "—";
    return;
  }
  if (serverState.slug !== S.instance.slug || !serverState.loading
      && !serverState.servers.length && !serverState.loaded) {
    loadServers();
    reconcileRows(list, [statusRow("reading", "Reading the server list…")]);
    if (sub) sub.textContent = "Loading…";
    return;
  }
  if (sub) {
    sub.textContent = serverState.loading
      ? "Loading…" : paneSub(serverState.servers.length, "server");
  }
  const rows = [];
  if (serverState.loading && !serverState.servers.length) {
    rows.push(statusRow("reading", "Reading the server list…"));
  } else if (!serverState.servers.length) {
    rows.push(statusRow("empty",
      "No saved servers yet. Use Add server to bookmark one."));
  } else {
    serverState.servers.forEach((server, index) => {
      const signature = [server.name || "", server.ip || "",
                         server.icon ? 1 : 0, serverMeta(server, index),
                         serverPingTitle(server, index)].join("|");
      rows.push({
        key: "server:" + (server.ip || "") + "#" + index,
        signature,
        build: () => buildServerRow(server, index),
      });
    });
  }
  reconcileRows(list, rows);
}

async function loadServers(force = false) {
  if (!S.instance) return;
  const slug = S.instance.slug;
  if (!force && serverState.slug === slug && serverState.loaded) {
    renderServerPane();
    return;
  }
  const seq = ++serverState.seq;
  serverState.slug = slug;
  serverState.loading = true;
  serverState.loaded = false;
  serverState.servers = [];
  serverState.pings = null;
  renderServerPane();
  const result = await call("servers_list", slug);
  if (seq !== serverState.seq || !S.instance || S.instance.slug !== slug) {
    return;
  }
  serverState.loading = false;
  serverState.loaded = true;
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not read servers.dat.", true);
    renderServerPane();
    return;
  }
  serverState.servers = result.servers || [];
  renderServerPane();
  if (serverState.servers.length) refreshServerPings();
}

async function refreshServerPings() {
  if (!S.instance || !serverState.servers.length) return;
  const seq = ++serverState.pingSeq;
  const result = await call("servers_ping", serverState.servers);
  if (seq !== serverState.pingSeq || !result || !result.ok) return;
  serverState.pings = result.results || [];
  renderServerPane();
}

async function saveServers(servers) {
  if (!S.instance) return false;
  const result = await call("servers_save", S.instance.slug, servers);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the server list.",
              true);
    return false;
  }
  serverState.servers = result.servers || servers;
  serverState.pings = null;
  serverState.slug = S.instance.slug;
  serverState.loaded = true;
  setStatus(result.message || "Servers saved.");
  renderServerPane();
  refreshServerPings();
  return true;
}

function serverEditor(server, onSave) {
  const body = document.createElement("div");
  body.className = "manage-fields";
  body.appendChild(manageField("Address", server ? server.ip : "",
                               "play.example.org or 1.2.3.4:25565"));
  body.appendChild(manageField("Name", server ? server.name : "",
                               "My favourite server"));
  manageDialogOpen({
    title: server ? "Edit server" : "Add server",
    text: "Saved to this profile's servers.dat, so it also appears in "
      + "Minecraft's multiplayer screen.",
    body,
    ok: server ? "Save" : "Add",
    onOk: async () => {
      const [address, name] = [...body.querySelectorAll("input")]
        .map((input) => input.value.trim());
      if (!address) return;
      manageDialogClose();
      await onSave(address, name);
    },
  });
}

function addServer() {
  serverEditor(null, async (address, name) => {
    const next = serverState.servers.slice();
    next.push({ name: name || address, ip: address });
    await saveServers(next);
  });
}

function editServer(server, index) {
  serverEditor(server, async (address, name) => {
    const next = serverState.servers.slice();
    next[index] = Object.assign({}, server, { ip: address,
                                              name: name || address });
    await saveServers(next);
  });
}

async function removeServer(index) {
  const server = serverState.servers[index];
  if (!server) return;
  const next = serverState.servers.filter((_item, i) => i !== index);
  await saveServers(next);
}

async function joinServer(server) {
  if (!S.instance) return;
  setStatus(`Joining "${server.name || server.ip}"…`);
  const result = await call("play", "", server.ip);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not start the game.", true);
    return;
  }
  await refreshState();
  setStatus(`Joining "${server.name || server.ip}"…`);
}

/* ----------------------------------------------------------------- packs */

/* Packs are managed per kind: resource packs and shaders live in separate
   panes and separate config keys, so each list keeps its own view state. */
const packViews = { resourcepacks: null, shaderpacks: null, datapacks: null };

function packEntryFor(entries, filename) {
  return entries.find((entry) => entry.filename === filename) || null;
}

function packDisplay(kind, entries, data) {
  if (kind === "datapacks") {
    // Profile datapacks carry their own on/off flag; there is no order.
    const enabled = [];
    const disabled = [];
    for (const entry of entries) {
      (entry.enabled === false ? disabled : enabled).push(entry);
    }
    return { enabled, disabled };
  }
  const config = (data && data.packs) || {};
  const enabled = [];
  const used = new Set();
  if (kind === "shaderpacks") {
    const active = config.shader || "";
    const entry = packEntryFor(entries, active);
    if (entry) {
      enabled.push(entry);
      used.add(entry.filename);
    }
  } else {
    for (const item of config.order || []) {
      const entry = packEntryFor(entries, item && item.file);
      if (entry && !used.has(entry.filename)) {
        enabled.push(entry);
        used.add(entry.filename);
      }
    }
    enabled.reverse();
  }
  const disabled = entries.filter((entry) => !used.has(entry.filename));
  return { enabled, disabled };
}

function packMetaText(kind, entry, on) {
  const noun = kind === "datapacks"
    ? "datapack" : entry && entry.kind === "folder" ? "folder" : "pack";
  return [noun, on ? (kind === "shaderpacks" ? "active" : "enabled")
    : "disabled"].filter(Boolean).join(" · ");
}

function packToggle(kind, entry, on) {
  const toggle = elem("button", "mod-switch" + (on ? " on" : ""));
  toggle.type = "button";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-checked", on ? "true" : "false");
  const noun = kind === "datapacks" ? "datapack" : "pack";
  toggle.title = on ? `Disable this ${noun}` : `Enable this ${noun}`;
  /* Rows are repainted in place, so read the live state instead of the
     captured one: after the first toggle the closure's `on` is stale. */
  toggle.addEventListener("click", () => {
    const next = !toggle.classList.contains("on");
    if (kind === "datapacks") toggleDatapack(entry, next);
    else togglePack(kind, entry, next);
  });
  return toggle;
}

function buildPackRow(kind, entry, on) {
  const row = elem("div", "pane-row" + (on ? "" : " off"));
  row.dataset.packFile = entry.filename;
  const title = entry.title || entry.name || "Pack";
  if (typeof avatarNode === "function") {
    row.appendChild(avatarNode(entry.icon_url || "", title, "pane-icon"));
  }
  const text = elem("div", "pane-row-text");
  text.appendChild(elem("span", "pane-row-title", title));
  text.appendChild(elem("span", "pane-row-meta",
    packMetaText(kind, entry, on)));
  row.appendChild(text);

  const actions = elem("div", "pane-row-actions");
  actions.appendChild(packManageButton("i-folder", "Open folder", () =>
    S.instance && call("pack_action", S.instance.slug, kind, "open",
                       entry.filename)));
  actions.appendChild(packManageButton("i-edit", "Rename",
    () => renamePack(kind, entry)));
  actions.appendChild(packManageButton("i-copy", "Duplicate",
    () => duplicatePack(kind, entry)));
  actions.appendChild(packManageButton("i-trash", "Delete",
    () => confirmDeletePack(kind, entry), true));
  actions.appendChild(packToggle(kind, entry, on));
  row.appendChild(actions);
  return row;
}

/* Pack row tools stay off screen until the row is hovered, like the mod tools,
   so a long list still reads as name + switch. */
function packManageButton(icon, title, onClick, danger = false) {
  const button = worldButton(icon, title, onClick, danger);
  button.classList.add("row-act");
  return button;
}

function packLabel(kind) {
  return kind === "datapacks" ? "datapack"
    : kind === "shaderpacks" ? "shader pack" : "resource pack";
}

function renamePack(kind, entry) {
  const body = document.createElement("div");
  body.appendChild(manageField("New name", entry.filename));
  manageDialogOpen({
    title: `Rename ${packLabel(kind)}`,
    text: "Keep the file extension; the game still finds the pack after a "
      + "rename.",
    body,
    ok: "Rename",
    onOk: async () => {
      const value = body.querySelector("input").value.trim();
      if (!value || !S.instance) return;
      manageDialogClose();
      const result = await call("pack_action", S.instance.slug, kind,
                                "rename", entry.filename, value);
      if (!result || !result.ok) {
        setStatus((result && result.error) || "Could not rename the pack.",
                  true);
        return;
      }
      setStatus(result.message || "Renamed.");
      await loadProfileContents(true, true);
    },
  });
}

async function duplicatePack(kind, entry) {
  if (!S.instance) return;
  const result = await call("pack_action", S.instance.slug, kind,
                            "duplicate", entry.filename);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not copy the pack.", true);
    return;
  }
  setStatus(result.message || "Copied.");
  await loadProfileContents(true, true);
}

function confirmDeletePack(kind, entry) {
  manageDialogOpen({
    title: `Delete ${packLabel(kind)}`,
    text: `Delete "${entry.filename}"? This removes the file from the `
      + "profile and cannot be undone.",
    ok: "Delete",
    danger: true,
    onOk: async () => {
      if (!S.instance) return;
      manageDialogClose();
      const result = await call("pack_action", S.instance.slug, kind,
                                "delete", entry.filename);
      if (!result || !result.ok) {
        setStatus((result && result.error) || "Could not delete the pack.",
                  true);
        return;
      }
      setStatus(result.message || "Removed.");
      await loadProfileContents(true, true);
    },
  });
}

/* Datapacks live in the profile folder and are copied into worlds on launch;
   switching one off keeps the file but stops that copy. */
async function toggleDatapack(entry, enabled) {
  if (!S.instance || entry._toggling) return;
  const slug = S.instance.slug;
  const was = entry.enabled !== false;
  entry.enabled = enabled;
  entry._toggling = true;
  paintPackRow("datapacks", entry.filename, enabled);
  settlePackRows("datapacks");
  setStatus(`${enabled ? "Enabling" : "Disabling"} ${entry.filename}…`);
  let result;
  try {
    result = await call("pack_toggle", slug, "datapack",
                        entry.filename, enabled);
  } finally {
    entry._toggling = false;
  }
  if (!S.instance || S.instance.slug !== slug) return;
  if (!result || !result.ok) {
    entry.enabled = was;
    paintPackRow("datapacks", entry.filename, was);
    settlePackRows("datapacks");
    setStatus((result && result.error) || "Could not switch the datapack.",
              true);
    return;
  }
  setStatus(result.message || "Done.");
}

function renderPackManager(kind, list, entries, data) {
  packViews[kind] = {
    kind, entries, data, list,
    slug: S.instance ? S.instance.slug : "",
  };
  const { enabled, disabled } = packDisplay(kind, entries, data);
  const isShader = kind === "shaderpacks";
  const rows = enabled.map((entry) => ({ entry, on: true }))
    .concat(disabled.map((entry) => ({ entry, on: false })));
  reconcileRows(list, rows.map(({ entry, on }) => {
    const title = entry.title || entry.name || "Pack";
    return {
      key: "pack:" + entry.filename,
      signature: [kind, title, entry.icon_url, on ? 1 : 0,
                  entry.kind || "", entry.enabled === false ? 0 : 1].join("|"),
      build: () => buildPackRow(kind, entry, on),
    };
  }));
}

/* Move the existing rows into the stored order without rebuilding them, so
   the switch keeps its animation while the enabled pack settles into place. */
function settlePackRows(kind) {
  const view = packViews[kind];
  if (!view || !view.list) return;
  const { enabled, disabled } = packDisplay(kind, view.entries, view.data);
  const rows = new Map();
  for (const node of view.list.querySelectorAll(".pane-row")) {
    if (node.dataset.packFile) rows.set(node.dataset.packFile, node);
  }
  let cursor = view.list.firstElementChild;
  for (const entry of enabled.concat(disabled)) {
    const node = rows.get(entry.filename);
    if (!node) continue;
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
      continue;
    }
    view.list.insertBefore(node, cursor);
  }
}

/* Repaint a single pack row in place so its switch knob slides, the way the
   mod list does. Rebuilding the pane (as saving used to do) snapped every
   switch straight to its end state, with no animation at all. */
function paintPackRow(kind, filename, on) {
  const view = packViews[kind];
  const list = view && view.list;
  if (!list) return false;
  const row = [...list.querySelectorAll(".pane-row")]
    .find((node) => node.dataset.packFile === filename);
  if (!row) return false;
  const entry = packEntryFor(view.entries, filename);
  if (!entry) return false;
  row.classList.toggle("off", !on);
  const meta = row.querySelector(".pane-row-meta");
  if (meta) meta.textContent = packMetaText(kind, entry, on);
  const actions = row.querySelector(".pane-row-actions");
  const toggle = actions && actions.querySelector(".mod-switch");
  if (toggle) {
    toggle.classList.toggle("on", on);
    toggle.setAttribute("aria-checked", on ? "true" : "false");
    const noun = kind === "datapacks" ? "datapack" : "pack";
    toggle.title = on ? `Disable this ${noun}` : `Enable this ${noun}`;
  }
  return true;
}

async function savePackOrder(kind, enabledFiles, disabledFiles) {
  const view = packViews[kind];
  if (!S.instance || !view) return;
  const entries = [];
  for (const file of enabledFiles) {
    entries.push({ file, enabled: true });
  }
  for (const file of disabledFiles) {
    entries.push({ file, enabled: false });
  }
  const result = await call("packs_save", S.instance.slug, kind, entries);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the pack list.",
              true);
    // Drop the optimistic row paint and show what the game really has.
    renderDetailPanes();
    return;
  }
  const config = view.data.packs || {};
  if (kind === "shaderpacks") {
    config.shader = enabledFiles[0] || "";
  } else {
    config.order = enabledFiles.map((file) => ({ file }));
  }
  view.data.packs = config;
  // Settle the rows into the stored order (moving a pack or switching one on
  // changes where it sits in the list) without losing the switch animation.
  settlePackRows(kind);
  setStatus(result.message || "Pack list saved.");
}

async function togglePack(kind, entry, enabled) {
  if (!S.instance) return;
  const view = packViews[kind];
  if (!view) return;
  const { enabled: onList, disabled: offList } = packDisplay(
    kind, view.entries, view.data);
  const enabledFiles = onList.map((item) => item.filename);
  const disabledFiles = offList.map((item) => item.filename);
  if (enabled) {
    if (kind === "shaderpacks") {
      enabledFiles.length = 0;
      enabledFiles.push(entry.filename);
      const index = disabledFiles.indexOf(entry.filename);
      if (index >= 0) disabledFiles.splice(index, 1);
    } else {
      // Newly enabled packs go to the top of the display list (highest
      // priority), which is the end of Minecraft's bottom-first list.
      enabledFiles.unshift(entry.filename);
      const index = disabledFiles.indexOf(entry.filename);
      if (index >= 0) disabledFiles.splice(index, 1);
    }
  } else {
    const index = enabledFiles.indexOf(entry.filename);
    if (index >= 0) enabledFiles.splice(index, 1);
    disabledFiles.push(entry.filename);
  }
  /* Paint the change before the round trip: the knob starts sliding right
     away, then the list settles into its stored order after the save. */
  if (kind === "shaderpacks" && enabled) {
    for (const item of onList) {
      if (item.filename !== entry.filename) {
        paintPackRow(kind, item.filename, false);
      }
    }
  }
  paintPackRow(kind, entry.filename, enabled);
  // Stored order is bottom-first; the display list is top-first.
  await savePackOrder(kind, enabledFiles.slice().reverse(), disabledFiles);
}

/* --------------------------------------------------------------- modpack */

let modpackState = { slug: "", data: null, request: 0 };

async function loadModpackBlock() {
  const block = $("#pane-modpack-block");
  if (!block) return;
  if (!S.instance) {
    block.classList.add("hidden");
    return;
  }
  const slug = S.instance.slug;
  const seq = ++modpackState.request;
  modpackState.slug = slug;
  const result = await call("modpack_status", slug);
  if (seq !== modpackState.request || !S.instance
      || S.instance.slug !== slug) return;
  modpackState.data = result;
  const tracked = !!(result && result.ok && result.tracked);
  block.classList.toggle("hidden", !tracked);
  if (!tracked) return;
  const name = $("#pane-modpack-name");
  const hint = $("#pane-modpack-hint");
  const update = $("#btn-pane-modpack-update");
  if (name) name.textContent = result.name || S.instance.name || "Modpack";
  const installed = (result.installed || {}).version_number
    || (result.installed || {}).version_id || "unknown";
  if (hint) {
    if (result.error) {
      hint.textContent = result.error;
    } else if (result.update_available) {
      const latest = (result.latest || {}).version_number
        || (result.latest || {}).version_id || "";
      hint.textContent = `Installed ${installed} · ${latest} is available`;
    } else {
      hint.textContent = `Installed ${installed} · up to date`;
    }
  }
  if (update) {
    update.classList.toggle("hidden", !result.update_available);
    update.disabled = !result.update_available;
  }
}

function confirmModpackUpdate() {
  const data = modpackState.data;
  if (!data || !data.update_available) return;
  const latest = (data.latest || {}).version_number
    || (data.latest || {}).version_id || "a new version";
  const body = document.createElement("div");
  if (data.latest && data.latest.changelog) {
    const log = elem("pre", "manage-changelog", data.latest.changelog);
    body.appendChild(log);
  }
  manageDialogOpen({
    title: `Update to ${latest}`,
    text: "The new version is installed as a new profile. Worlds, options "
      + "and server bookmarks are copied over; the current profile stays as "
      + "a backup you can delete later.",
    body: body.childElementCount ? body : null,
    ok: "Update",
    onOk: async () => {
      manageDialogClose();
      await updateModpack();
    },
  });
}

async function updateModpack() {
  if (!S.instance) return;
  const slug = S.instance.slug;
  setStatus("Downloading the new modpack version…");
  const result = await call("modpack_update", slug);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not update the modpack.",
              true);
    return;
  }
  if (result.state) applyState(result.state);
  else await refreshState();
  setStatus(result.message || "Modpack updated.");
  if (result.slug) {
    await selectProfileSilently(result.slug);
    await loadProfileContents(true, true);
    loadModpackBlock();
  }
}
