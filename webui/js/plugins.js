"use strict";

/* ---------------------------------------------------------------- plugins */

/* A plugin is a folder in the launcher's plugins directory with a
   plugin.json manifest. This module renders the Plugins card and runs the
   optional ui.js scripts. The backend owns discovery, enabled state and
   Python actions; the page only loads what the backend reports as enabled. */

const pluginRuntime = {
  list: [],
  folder: "",
  enabled: 0,
  started: false,
  bound: false,
  loading: null,
  syncing: null,
  loaded: new Set(),
  evaluating: "",
  registry: new Map(),
  apis: new Map(),
  subscriptions: new Map(),
  mounts: new Map(),
  styles: new Map(),
  errors: new Map(),
  translations: new Set(),
  active: "",
  activeCleanup: null,
  signature: "",
  builtinSignature: "",
  loadError: "",
};

function pluginMeta(pluginId) {
  return pluginRuntime.list.find((item) => item.id === pluginId) || null;
}

/* Built-in plugins live with the launcher and are always on. The main card
   lists only the plugins people installed; the bundled ones sit in their own
   modal so they never crowd that list. */
function pluginUserList() {
  return pluginRuntime.list.filter((plugin) => !plugin.builtin);
}

function pluginBuiltinList() {
  return pluginRuntime.list.filter((plugin) => plugin.builtin);
}

function pluginCountLabel() {
  const list = pluginUserList();
  const enabled = list.filter((plugin) => plugin.enabled).length;
  return `${enabled} / ${list.length}`;
}

function pluginListSignature(plugins) {
  return JSON.stringify(plugins.map((plugin) => [
    plugin.id, plugin.name, plugin.version, plugin.author, plugin.folder,
    plugin.valid, plugin.enabled, plugin.official, plugin.builtin,
    plugin.has_ui, plugin.error, plugin.avatar,
    pluginRuntime.errors.get(plugin.id) || "",
    (plugin.actions || []).map((action) => action.name),
  ]));
}

function pluginSignature() {
  return pluginListSignature(pluginUserList()) + pluginRuntime.loadError;
}

function pluginBuiltinSignature() {
  return pluginListSignature(pluginBuiltinList()) + pluginRuntime.loadError;
}

/* Everything a row draws except the on/off state: that one is painted in
   place so the row is not rebuilt when a plugin is toggled. */
function pluginRowSignature(plugin) {
  return JSON.stringify([
    plugin.id, plugin.name, plugin.version, plugin.author, plugin.folder,
    plugin.valid, plugin.official, plugin.builtin, plugin.has_ui, plugin.error,
    plugin.avatar,
    pluginRuntime.errors.get(plugin.id) || "",
    (plugin.actions || []).map((action) => action.name),
  ]);
}

function openPluginFolder(pluginId = "") {
  return call("plugins_open_folder", pluginId);
}

async function refreshPlugins(reload = false) {
  if (pluginRuntime.loading) return pluginRuntime.loading;
  pluginRuntime.started = true;
  pluginRuntime.loading = (async () => {
    if (reload) {
      await closePluginPanel();
      pluginRuntime.registry.clear();
      pluginRuntime.apis.clear();
      pluginRuntime.subscriptions.clear();
      pluginRuntime.loaded.clear();
      clearPluginMounts();
      clearPluginStyles();
      pluginRuntime.errors.clear();
    }
    const result = reload
      ? await call("plugins_reload")
      : await call("plugins_list");
    return applyPluginPayload(result);
  })();
  try {
    return await pluginRuntime.loading;
  } finally {
    pluginRuntime.loading = null;
  }
}

function applyPluginPayload(payload) {
  if (!payload || payload.error) {
    pluginRuntime.loadError = (payload && payload.error)
      || "The plugin list could not be loaded.";
    renderPluginsCard();
    return false;
  }
  pluginRuntime.loadError = "";
  pluginRuntime.list = Array.isArray(payload.plugins) ? payload.plugins : [];
  pluginRuntime.folder = String(payload.folder || "");
  pluginRuntime.enabled = Number(payload.enabled) || 0;
  renderPluginsCard();
  syncPluginTranslations();
  void syncPluginScripts();
  return true;
}

/* Each enabled plugin may ship its own dictionary in the manifest. The
   launcher merges it into its i18n layer and drops it again on disable, so
   no plugin text ever lives in the launcher's own translation table. */
function syncPluginTranslations() {
  const i18n = window.I18n;
  if (!i18n || typeof i18n.register !== "function") return;
  const active = new Set();
  for (const plugin of pluginRuntime.list) {
    if (!plugin || !plugin.enabled || !plugin.i18n) continue;
    const hasText = Object.values(plugin.i18n).some(
      (table) => table && typeof table === "object"
        && Object.keys(table).length);
    if (!hasText) continue;
    active.add(plugin.id);
    i18n.register(plugin.id, plugin.i18n);
  }
  for (const pluginId of [...pluginRuntime.translations]) {
    if (active.has(pluginId)) continue;
    if (typeof i18n.unregister === "function") i18n.unregister(pluginId);
    pluginRuntime.translations.delete(pluginId);
  }
  for (const pluginId of active) pluginRuntime.translations.add(pluginId);
}

/* ------------------------------------------------------------- settings UI */

/* Plugins that ship with the launcher wear a Nexi mark and cannot be
   switched off: they live in the app's own folder, not in the user's plugin
   folder, and the launcher always loads them. */
function pluginOfficialMark(builtin) {
  const mark = elem("span", "plugin-official");
  mark.title = builtin ? "Built into Nexi Launcher" : "Ships with Nexi Launcher";
  mark.appendChild(iconNode("i-spark"));
  mark.appendChild(elem("span", null, "Nexi"));
  return mark;
}

function pluginMenuButton(plugin) {
  const button = elem("button", "plugin-menu-btn");
  button.type = "button";
  button.title = "Plugin actions";
  button.setAttribute("aria-label", "Plugin actions");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  for (let index = 0; index < 3; index += 1) {
    button.appendChild(elem("span", "plugin-menu-dot"));
  }
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    /* The row may have been painted again since it was built, so read the
       live entry instead of the captured copy. */
    openPluginMenu(button, pluginMeta(plugin.id) || plugin);
  });
  return button;
}

/* The on/off switch sits on the row itself, next to the dots: switching a
   plugin off is the action people reach for most, so it should not be hidden
   one click deep. Bundled plugins have no switch at all. */
function pluginToggle(plugin) {
  const toggle = elem("button", "mod-switch" + (plugin.enabled ? " on" : ""));
  toggle.type = "button";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-checked", plugin.enabled ? "true" : "false");
  toggle.title = plugin.enabled ? "Disable this plugin" : "Enable this plugin";
  toggle.addEventListener("click", () => {
    if (toggle.disabled) return;
    /* Rows are repainted in place, so read the live entry instead of the
       captured one: after the first toggle the copy is stale. */
    const live = pluginMeta(plugin.id) || plugin;
    if (live.builtin) return;
    if (live.enabled) {
      disablePlugin(live);
      return;
    }
    toggle.disabled = true;
    void setPluginEnabled(live.id, true);
  });
  return toggle;
}

/* Each plugin can wear an avatar: a picture the user picked, or the initials
   of its name until one is chosen. The tile itself is the picker, so setting
   an avatar never needs a trip through the menu. */
function pluginInitials(name) {
  const text = String(name || "").trim();
  if (!text) return "?";
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return text.slice(0, 2).toUpperCase();
}

function pluginAvatar(plugin) {
  const button = elem("button", "plugin-avatar");
  button.type = "button";
  button.title = "Set plugin avatar";
  button.setAttribute("aria-label", "Set plugin avatar");
  if (plugin.avatar) {
    const image = document.createElement("img");
    image.src = plugin.avatar;
    image.alt = "";
    button.classList.add("has-image");
    button.appendChild(image);
  } else {
    button.appendChild(elem("span", "plugin-avatar-letter",
      pluginInitials(plugin.name)));
  }
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    void pickPluginAvatar(plugin.id);
  });
  return button;
}

function pluginRow(plugin) {
  const row = elem("div", "plugin-row");
  const lead = elem("div", "plugin-row-lead");
  const main = elem("div", "plugin-row-main");
  const title = elem("div", "plugin-row-title");
  title.appendChild(elem("span", "plugin-row-name", plugin.name || "?"));
  if (plugin.version) {
    title.appendChild(elem("span", "plugin-version", `v${plugin.version}`));
  }
  if (plugin.official || plugin.builtin) {
    title.appendChild(pluginOfficialMark(!!plugin.builtin));
  }
  const badge = elem("span", "plugin-badge hidden");
  title.appendChild(badge);
  row._pluginBadge = badge;
  main.appendChild(title);
  if (plugin.description) {
    main.appendChild(elem("p", "plugin-row-desc", plugin.description));
  }
  const meta = [];
  if (plugin.author) meta.push(plugin.author);
  if (plugin.builtin) meta.push("Built in");
  else if (plugin.folder) meta.push(plugin.folder);
  if (plugin.actions && plugin.actions.length) {
    meta.push(`${plugin.actions.length} action(s)`);
  }
  if (meta.length) main.appendChild(elem("span", "plugin-row-meta",
    meta.join(" · ")));
  const error = pluginRuntime.errors.get(plugin.id) || plugin.error;
  if (error) main.appendChild(elem("p", "plugin-row-error", error));
  lead.appendChild(pluginAvatar(plugin));
  lead.appendChild(main);
  row.appendChild(lead);

  const actions = elem("div", "plugin-row-actions");
  if (plugin.valid && !plugin.builtin) {
    const toggle = pluginToggle(plugin);
    row._pluginToggle = toggle;
    actions.appendChild(toggle);
  }
  if (plugin.valid) actions.appendChild(pluginMenuButton(plugin));
  row.appendChild(actions);
  paintPluginRow(row, plugin);
  return row;
}

/* Everything a plugin can do lives in one compact menu behind the dots:
   open its panel, reload it or change its avatar. The on/off switch sits
   beside the dots. */
const pluginMenu = { node: null, anchor: null };

function pluginMenuClose() {
  const node = pluginMenu.node;
  if (!node) return;
  node.classList.remove("open");
  if (pluginMenu.anchor) {
    pluginMenu.anchor.setAttribute("aria-expanded", "false");
  }
  pluginMenu.node = null;
  pluginMenu.anchor = null;
}

function pluginMenuItem({ label, icon, danger = false, onSelect }) {
  const item = elem("button", "ctx-item" + (danger ? " danger" : ""));
  item.type = "button";
  item.setAttribute("role", "menuitem");
  if (icon) item.appendChild(iconNode(icon));
  item.appendChild(elem("span", null, label));
  item.addEventListener("click", () => {
    pluginMenuClose();
    void onSelect();
  });
  return item;
}

function openPluginMenu(anchor, plugin) {
  if (!plugin) return;
  if (pluginMenu.anchor === anchor) {
    pluginMenuClose();
    return;
  }
  pluginMenuClose();
  let node = $("#plugin-menu");
  if (!node) {
    node = elem("div", "ctx-menu plugin-menu");
    node.id = "plugin-menu";
    node.setAttribute("role", "menu");
    document.body.appendChild(node);
  }
  node.replaceChildren();
  if (plugin.enabled && plugin.has_ui) {
    node.appendChild(pluginMenuItem({
      label: "Open", icon: "i-layers",
      onSelect: () => openPluginPanel(plugin.id),
    }));
  }
  node.appendChild(pluginMenuItem({
    label: "Reload", icon: "i-refresh",
    onSelect: () => reloadPlugin(plugin.id),
  }));
  node.appendChild(pluginMenuItem({
    label: "Open folder", icon: "i-folder",
    onSelect: () => openPluginFolder(plugin.id),
  }));
  if (plugin.valid) {
    node.appendChild(elem("div", "ctx-sep"));
    node.appendChild(pluginMenuItem({
      label: plugin.avatar ? "Change avatar" : "Set avatar",
      icon: "i-image",
      onSelect: () => pickPluginAvatar(plugin.id),
    }));
    if (plugin.avatar) {
      node.appendChild(pluginMenuItem({
        label: "Remove avatar", icon: "i-x",
        onSelect: () => clearPluginAvatar(plugin.id),
      }));
    }
  }
  if (!plugin.builtin) {
    node.appendChild(elem("div", "ctx-sep"));
    node.appendChild(pluginMenuItem({
      label: "Delete", icon: "i-trash", danger: true,
      onSelect: () => deletePlugin(plugin),
    }));
  }
  if (plugin.builtin) {
    /* Nothing to switch off: bundled plugins are always on, and the backend
       refuses to change that. The note explains the missing switch. */
    node.appendChild(elem("div", "ctx-sep"));
    node.appendChild(elem("div", "ctx-note", "Built in · always on"));
  }
  pluginMenu.node = node;
  pluginMenu.anchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  node.classList.add("open");
  const rect = node.getBoundingClientRect();
  const box = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(box.right - rect.width,
    window.innerWidth - rect.width - 8));
  let top = box.bottom + 6;
  if (top + rect.height > window.innerHeight - 8) {
    top = Math.max(8, box.top - rect.height - 6);
  }
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  const first = node.querySelector(".ctx-item");
  if (first) first.focus({ preventScroll: true });
}

/* Avatar changes go through the same payload as every other plugin action,
   so the tile, the built-in modal and the count all refresh together. */
async function pickPluginAvatar(pluginId) {
  const result = await call("plugins_set_avatar", pluginId);
  if (!result || result.cancelled) return;
  if (result.error) {
    pluginRuntime.errors.set(pluginId, result.error);
    renderPluginsCard();
    return;
  }
  pluginRuntime.errors.delete(pluginId);
  applyPluginPayload(result);
}

async function clearPluginAvatar(pluginId) {
  const result = await call("plugins_clear_avatar", pluginId);
  if (!result) return;
  if (result.error) {
    pluginRuntime.errors.set(pluginId, result.error);
    renderPluginsCard();
    return;
  }
  pluginRuntime.errors.delete(pluginId);
  applyPluginPayload(result);
}

/* Deleting removes the plugin folder itself, so it always asks first. */
function deletePlugin(plugin) {
  if (!plugin || plugin.builtin) return;
  const remove = () => void removePlugin(plugin.id);
  if (typeof manageDialogOpen !== "function") {
    remove();
    return;
  }
  manageDialogOpen({
    title: "Delete plugin?",
    text: `${plugin.name} will be removed from the plugins folder. This `
      + "cannot be undone.",
    ok: "Delete",
    danger: true,
    onOk: () => {
      manageDialogClose();
      remove();
    },
  });
}

async function removePlugin(pluginId) {
  const result = await call("plugins_delete", pluginId);
  if (result && !result.error) {
    pluginRuntime.errors.delete(pluginId);
    applyPluginPayload(result);
    setStatus("Plugin deleted.");
    return true;
  }
  if (result && result.error) {
    pluginRuntime.errors.set(pluginId, result.error);
    renderPluginsCard();
  }
  return false;
}

async function setPluginEnabled(pluginId, enabled) {
  const result = await call("plugins_set_enabled", pluginId, enabled);
  if (result && !result.error) {
    pluginRuntime.errors.delete(pluginId);
    applyPluginPayload(result);
    return true;
  }
  if (result && result.error) {
    pluginRuntime.errors.set(pluginId, result.error);
    renderPluginsCard();
  }
  return false;
}

/* A Nexi plugin is part of the launcher, so switching it off is a deliberate
   two-step action; third-party plugins toggle straight away. Bundled plugins
   are always on and are refused by the launcher itself. */
function disablePlugin(plugin) {
  if (plugin.builtin) return;
  if (!plugin.official || typeof manageDialogOpen !== "function") {
    void setPluginEnabled(plugin.id, false);
    return;
  }
  manageDialogOpen({
    title: "Turn off a Nexi plugin?",
    text: `${plugin.name} ships with Nexi Launcher. You can turn it back on `
      + "from this list whenever you need it.",
    ok: "Disable",
    danger: true,
    onOk: () => {
      manageDialogClose();
      void setPluginEnabled(plugin.id, false);
    },
  });
}

function paintPluginRow(row, plugin) {
  const enabled = !!plugin.enabled;
  row.classList.toggle("off", !enabled);
  row.classList.toggle("invalid", !plugin.valid);
  const badge = row._pluginBadge;
  if (badge) {
    badge.textContent = plugin.valid ? "Disabled" : "Invalid";
    badge.classList.toggle("error", !plugin.valid);
    badge.classList.toggle("hidden", plugin.valid && enabled);
  }
  const toggle = row._pluginToggle;
  if (toggle) {
    toggle.classList.toggle("on", enabled);
    toggle.setAttribute("aria-checked", enabled ? "true" : "false");
    toggle.title = enabled ? "Disable this plugin" : "Enable this plugin";
    toggle.disabled = !plugin.valid;
  }
}

async function reloadPlugin(pluginId, button) {
  if (button) {
    if (button.disabled) return;
    button.disabled = true;
    button.classList.add("busy");
  }
  unloadPluginScript(pluginId);
  pluginRuntime.errors.delete(pluginId);
  try {
    const result = await call("plugins_reload_one", pluginId);
    if (result && !result.error) {
      applyPluginPayload(result);
    } else if (result && result.error) {
      pluginRuntime.errors.set(pluginId, result.error);
      renderPluginsCard();
    }
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("busy");
    }
  }
}

function pluginRows(plugins) {
  return plugins.map((plugin) => ({
    key: "plugin:" + (plugin.id || plugin.folder || plugin.name),
    signature: pluginRowSignature(plugin),
    build: () => pluginRow(plugin),
    bind: (node) => paintPluginRow(node, plugin),
  }));
}

function renderPluginsCard() {
  const list = $("#plugin-list");
  const count = $("#plugins-count");
  if (!list) return;
  pluginMenuClose();
  if (!pluginRuntime.started) {
    pluginRuntime.started = true;
    void refreshPlugins();
  }
  if (count) count.textContent = pluginCountLabel();
  updatePluginBuiltinLink();
  renderBuiltinPlugins();
  const signature = pluginSignature();
  if (signature === pluginRuntime.signature && list.childElementCount) return;
  pluginRuntime.signature = signature;
  const plugins = pluginUserList();
  const rows = [];
  if (pluginRuntime.loadError) {
    rows.push({
      key: "__error",
      signature: pluginRuntime.loadError,
      build: () => elem("p", "hint plugin-empty", pluginRuntime.loadError),
    });
  } else if (!plugins.length) {
    rows.push({
      key: "__empty",
      signature: "empty",
      build: () => elem("p", "hint plugin-empty",
        "No plugins installed yet."),
    });
  } else {
    rows.push(...pluginRows(plugins));
  }
  reconcileRows(list, rows);
}

/* The bundled plugins stay in their own modal, behind a quiet link, so the
   normal list is only about the plugins the player added. */
function updatePluginBuiltinLink() {
  const button = $("#btn-builtin-plugins");
  const label = $("#builtin-plugins-count");
  const total = pluginBuiltinList().length;
  if (button) button.classList.toggle("hidden", !total);
  if (label) label.textContent = String(total);
}

function renderBuiltinPlugins() {
  const list = $("#builtin-plugin-list");
  if (!list) return;
  const signature = pluginBuiltinSignature();
  if (signature === pluginRuntime.builtinSignature
      && list.childElementCount) return;
  pluginRuntime.builtinSignature = signature;
  const plugins = pluginBuiltinList();
  const rows = [];
  if (!plugins.length) {
    rows.push({
      key: "__empty",
      signature: "empty",
      build: () => elem("p", "hint plugin-empty",
        "No built-in plugins in this build."),
    });
  } else {
    rows.push(...pluginRows(plugins));
  }
  reconcileRows(list, rows);
}

/* --------------------------------------------------------- plugin scripts */

function pluginSubscriptionApi(plugin) {
  const subscriptions = pluginRuntime.subscriptions;
  return {
    subscribe(kind, handler) {
      if (typeof handler !== "function") return () => {};
      const key = String(kind || "");
      if (!subscriptions.has(plugin.id)) subscriptions.set(plugin.id, new Map());
      const bucket = subscriptions.get(plugin.id);
      if (!bucket.has(key)) bucket.set(key, new Set());
      bucket.get(key).add(handler);
      return () => {
        const handlers = bucket.get(key);
        if (!handlers) return;
        handlers.delete(handler);
        if (!handlers.size) bucket.delete(key);
      };
    },
  };
}

function makePluginApi(plugin) {
  if (pluginRuntime.apis.has(plugin.id)) {
    return pluginRuntime.apis.get(plugin.id);
  }
  const subscribeApi = pluginSubscriptionApi(plugin);
  const pluginApi = {
    id: plugin.id,
    meta: plugin,
    /* Call a backend action registered by this plugin's Python module. */
    call: (action, payload) =>
      call("plugins_call", plugin.id, action, payload),
    /* Call any regular launcher bridge method. */
    launcher: (method, ...args) => call(method, ...args),
    /* The current launcher state (profiles, accounts, settings). */
    state: () => S,
    status: (text, error = false) => setStatus(text, !!error),
    /* Hand the launcher extra translations, e.g. text that a Python action
       puts into the status bar. Registered under this plugin's id. */
    translations: (dictionary) => {
      if (!window.I18n || typeof window.I18n.register !== "function") {
        return () => {};
      }
      pluginRuntime.translations.add(plugin.id);
      return window.I18n.register(plugin.id, dictionary);
    },
    on: (kind, handler) => subscribeApi.subscribe(kind, handler),
    element: elem,
    node: (tag, cls, text) => elem(tag, cls, text),
  };
  /* Render into one of the launcher's plugin slots (for example the accounts
     pane) instead of the plugin's own modal. The render function receives the
     empty container and may return a cleanup callback; the content is removed
     when the plugin is disabled or reloaded. */
  pluginApi.mount = (target, render) =>
    mountPluginContent(plugin, target, render, pluginApi);
  /* Add CSS from the plugin. The style element belongs to the plugin and is
     removed when it is disabled or reloaded, so a plugin can restyle or lay
     out existing screens without changing the launcher's own stylesheet. */
  pluginApi.style = (css) => installPluginStyle(plugin, css);
  pluginRuntime.apis.set(plugin.id, pluginApi);
  return pluginApi;
}

function mountPluginContent(plugin, target, render, pluginApi) {
  const node = typeof target === "string"
    ? document.querySelector(target) : target;
  if (!node || typeof render !== "function") return () => {};
  let cleanup = null;
  try {
    const result = render(node, pluginApi);
    if (typeof result === "function") cleanup = result;
  } catch (err) {
    node.appendChild(elem("p", "plugin-row-error", String(err)));
    console.error(`Plugin ${plugin.id} mount failed`, err);
  }
  const entry = { node, cleanup };
  if (!pluginRuntime.mounts.has(plugin.id)) {
    pluginRuntime.mounts.set(plugin.id, []);
  }
  pluginRuntime.mounts.get(plugin.id).push(entry);
  return () => removePluginMount(plugin.id, entry);
}

function removePluginMount(pluginId, entry) {
  const bucket = pluginRuntime.mounts.get(pluginId);
  if (!bucket) return;
  const index = bucket.indexOf(entry);
  if (index === -1) return;
  bucket.splice(index, 1);
  if (!bucket.length) pluginRuntime.mounts.delete(pluginId);
  try {
    if (typeof entry.cleanup === "function") entry.cleanup();
  } catch (err) {
    console.error(`Plugin ${pluginId} mount cleanup failed`, err);
  }
  try {
    entry.node.replaceChildren();
  } catch (err) {
    console.error(`Plugin ${pluginId} slot clear failed`, err);
  }
}

function clearPluginMounts(pluginId = "") {
  const ids = pluginId ? [pluginId] : [...pluginRuntime.mounts.keys()];
  for (const id of ids) {
    for (const entry of [...(pluginRuntime.mounts.get(id) || [])]) {
      removePluginMount(id, entry);
    }
  }
}

function installPluginStyle(plugin, css) {
  const text = String(css || "");
  if (!text) return () => {};
  const node = document.createElement("style");
  node.dataset.plugin = plugin.id;
  node.textContent = text;
  document.head.appendChild(node);
  if (!pluginRuntime.styles.has(plugin.id)) {
    pluginRuntime.styles.set(plugin.id, []);
  }
  pluginRuntime.styles.get(plugin.id).push(node);
  return () => removePluginStyle(plugin.id, node);
}

function removePluginStyle(pluginId, node) {
  const bucket = pluginRuntime.styles.get(pluginId);
  if (bucket) {
    const index = bucket.indexOf(node);
    if (index !== -1) bucket.splice(index, 1);
    if (!bucket.length) pluginRuntime.styles.delete(pluginId);
  }
  if (node && node.parentNode) node.parentNode.removeChild(node);
}

function clearPluginStyles(pluginId = "") {
  const ids = pluginId ? [pluginId] : [...pluginRuntime.styles.keys()];
  for (const id of ids) {
    for (const node of [...(pluginRuntime.styles.get(id) || [])]) {
      removePluginStyle(id, node);
    }
  }
}

function pluginGlobalRegister(idOrDefinition, maybeDefinition) {
  let pluginId = "";
  let definition = {};
  if (typeof idOrDefinition === "string") {
    pluginId = idOrDefinition;
    definition = maybeDefinition || {};
  } else {
    pluginId = pluginRuntime.evaluating;
    definition = idOrDefinition || {};
  }
  if (!pluginId) {
    console.warn("NexiPlugins.register: no active plugin id");
    return;
  }
  if (pluginRuntime.evaluating && pluginId !== pluginRuntime.evaluating) {
    console.warn(`Plugin ${pluginRuntime.evaluating} registered as ${pluginId};`
      + " the manifest id wins.");
    pluginId = pluginRuntime.evaluating;
  }
  pluginRuntime.registry.set(pluginId, definition);
}

const pluginGlobal = {
  version: 1,
  register: pluginGlobalRegister,
  get: (pluginId) => pluginRuntime.registry.get(pluginId) || null,
};

window.NexiPlugins = pluginGlobal;

async function loadPluginScript(plugin) {
  if (!plugin || pluginRuntime.loaded.has(plugin.id)) return true;
  const result = await call("plugins_script", plugin.id);
  if (!result || result.error || typeof result.js !== "string") {
    const error = (result && result.error) || "The plugin script is empty.";
    pluginRuntime.errors.set(plugin.id, error);
    renderPluginsCard();
    return false;
  }
  pluginRuntime.evaluating = plugin.id;
  try {
    const factory = new Function(
      "NexiPlugins", "plugin", "api",
      `"use strict";\n${result.js}\n//# sourceURL=nexi-plugin-${plugin.id}.js`);
    pluginRuntime.evaluating = plugin.id;
    factory(pluginGlobal, plugin, makePluginApi(plugin));
    if (!pluginRuntime.registry.has(plugin.id)) {
      pluginRuntime.registry.set(plugin.id, {});
    }
    pluginRuntime.loaded.add(plugin.id);
    pluginRuntime.errors.delete(plugin.id);
    renderPluginsCard();
    return true;
  } catch (err) {
    pluginRuntime.errors.set(plugin.id, `UI failed: ${err}`);
    console.error(`Plugin ${plugin.id} failed to load`, err);
    clearPluginMounts(plugin.id);
    clearPluginStyles(plugin.id);
    return false;
  } finally {
    pluginRuntime.evaluating = "";
  }
}

function unloadPluginScript(pluginId) {
  if (pluginRuntime.active === pluginId) void closePluginPanel();
  clearPluginMounts(pluginId);
  clearPluginStyles(pluginId);
  pluginRuntime.loaded.delete(pluginId);
  pluginRuntime.registry.delete(pluginId);
  pluginRuntime.apis.delete(pluginId);
  pluginRuntime.subscriptions.delete(pluginId);
}

async function syncPluginScripts() {
  if (pluginRuntime.syncing) return pluginRuntime.syncing;
  pluginRuntime.syncing = (async () => {
    const wanted = new Set(
      pluginRuntime.list
        .filter((plugin) => plugin.enabled && plugin.has_ui)
        .map((plugin) => plugin.id));
    for (const pluginId of [...pluginRuntime.loaded]) {
      if (!wanted.has(pluginId)) unloadPluginScript(pluginId);
    }
    for (const plugin of pluginRuntime.list) {
      if (plugin.enabled && plugin.has_ui) await loadPluginScript(plugin);
    }
  })();
  try {
    return await pluginRuntime.syncing;
  } finally {
    pluginRuntime.syncing = null;
  }
}

/* ------------------------------------------------------- built-in plugins */

function openBuiltinPlugins() {
  const modal = $("#builtin-plugin-modal");
  if (!modal) return;
  renderBuiltinPlugins();
  modal.classList.remove("hidden");
}

function closeBuiltinPlugins() {
  const modal = $("#builtin-plugin-modal");
  if (modal) modal.classList.add("hidden");
}

/* ------------------------------------------------------------ plugin panel */

async function openPluginPanel(pluginId) {
  const plugin = pluginMeta(pluginId);
  if (!plugin || !plugin.enabled) return;
  closeBuiltinPlugins();
  if (!pluginRuntime.loaded.has(pluginId)) {
    const ok = await loadPluginScript(plugin);
    if (!ok) return;
  }
  const definition = pluginRuntime.registry.get(pluginId) || {};
  await closePluginPanel();
  pluginRuntime.active = pluginId;
  const modal = $("#plugin-modal");
  const body = $("#plugin-modal-body");
  if (!modal || !body) return;
  const panel = plugin.panel || {};
  $("#plugin-modal-eyebrow").textContent = plugin.author
    ? `PLUGIN · ${plugin.author}` : "PLUGIN";
  $("#plugin-modal-title").textContent = panel.title || plugin.name;
  const subtitle = $("#plugin-modal-sub");
  subtitle.textContent = panel.subtitle || plugin.description || "";
  subtitle.classList.toggle("hidden", !subtitle.textContent);
  body.replaceChildren();
  modal.classList.remove("hidden");
  try {
    const result = typeof definition.mount === "function"
      ? definition.mount(body, makePluginApi(plugin)) : null;
    pluginRuntime.activeCleanup = typeof result === "function" ? result : null;
  } catch (err) {
    body.appendChild(elem("p", "plugin-row-error", String(err)));
    console.error(`Plugin ${pluginId} mount failed`, err);
  }
}

async function closePluginPanel() {
  const pluginId = pluginRuntime.active;
  if (!pluginId) return;
  const definition = pluginRuntime.registry.get(pluginId) || {};
  const cleanup = pluginRuntime.activeCleanup;
  pluginRuntime.active = "";
  pluginRuntime.activeCleanup = null;
  try {
    if (typeof cleanup === "function") cleanup();
  } catch (err) {
    console.error(`Plugin ${pluginId} cleanup failed`, err);
  }
  try {
    if (typeof definition.unmount === "function") {
      definition.unmount(makePluginApi(pluginMeta(pluginId) || { id: pluginId }));
    }
  } catch (err) {
    console.error(`Plugin ${pluginId} unmount failed`, err);
  }
  const modal = $("#plugin-modal");
  const body = $("#plugin-modal-body");
  if (modal) modal.classList.add("hidden");
  if (body) body.replaceChildren();
}

/* ------------------------------------------------------------- launcher events */

function dispatchPluginEvent(ev) {
  if (!ev || !pluginRuntime.loaded.size) return;
  for (const pluginId of pluginRuntime.loaded) {
    const definition = pluginRuntime.registry.get(pluginId) || {};
    const plugin = pluginMeta(pluginId);
    if (!plugin) continue;
    const api = makePluginApi(plugin);
    if (typeof definition.onEvent === "function") {
      try {
        definition.onEvent(ev, api);
      } catch (err) {
        console.error(`Plugin ${pluginId} event handler failed`, err);
      }
    }
    if (ev.t === "plugin" && ev.plugin === pluginId
        && typeof definition.onPluginEvent === "function") {
      try {
        definition.onPluginEvent(ev.event, ev.data, api);
      } catch (err) {
        console.error(`Plugin ${pluginId} plugin event failed`, err);
      }
    }
    const bucket = pluginRuntime.subscriptions.get(pluginId);
    if (!bucket) continue;
    const kinds = [ev.t];
    if (ev.t === "plugin") kinds.push(ev.event);
    for (const kind of kinds) {
      for (const handler of [...(bucket.get(kind) || [])]) {
        try {
          handler(ev, api);
        } catch (err) {
          console.error(`Plugin ${pluginId} subscription failed`, err);
        }
      }
    }
  }
}

/* ---------------------------------------------------------------- wiring */

function bindPlugins() {
  if (pluginRuntime.bound) return;
  pluginRuntime.bound = true;
  const open = $("#btn-plugins-open");
  if (open) open.addEventListener("click", () => openPluginFolder());
  const reload = $("#btn-plugins-reload");
  if (reload) {
    reload.addEventListener("click", async () => {
      reload.disabled = true;
      try {
        await refreshPlugins(true);
      } finally {
        reload.disabled = false;
      }
    });
  }
  const builtin = $("#btn-builtin-plugins");
  if (builtin) builtin.addEventListener("click", openBuiltinPlugins);
  $$("[data-builtin-plugins-close]").forEach((node) => {
    node.addEventListener("click", closeBuiltinPlugins);
  });
  $$("[data-plugin-close]").forEach((node) => {
    node.addEventListener("click", () => void closePluginPanel());
  });
  /* The dots menu floats over the page, so it closes on anything that would
     move it out from under the pointer. */
  document.addEventListener("pointerdown", (event) => {
    if (!pluginMenu.node) return;
    if (event.target.closest("#plugin-menu")
        || event.target.closest(".plugin-menu-btn")) return;
    pluginMenuClose();
  }, true);
  window.addEventListener("resize", pluginMenuClose);
  document.addEventListener("scroll", pluginMenuClose, true);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (pluginMenu.node) {
      pluginMenuClose();
      return;
    }
    const builtin = $("#builtin-plugin-modal");
    if (builtin && !builtin.classList.contains("hidden")) {
      event.preventDefault();
      closeBuiltinPlugins();
      return;
    }
    const modal = $("#plugin-modal");
    if (modal && !modal.classList.contains("hidden")) {
      event.preventDefault();
      void closePluginPanel();
    }
  });
}

function initPlugins() {
  bindPlugins();
  return refreshPlugins();
}
