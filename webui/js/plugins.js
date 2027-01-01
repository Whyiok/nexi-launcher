(function () {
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

/* Built-in plugins live with the launcher. The main card lists only the
   plugins people installed; the bundled ones sit in their own modal so they
   never crowd that list. Both kinds can be switched off. */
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
    plugin.valid, plugin.enabled, plugin.builtin,
    plugin.has_ui, plugin.error, plugin.avatar,
    plugin.permissions_declared, plugin.permissions,
    plugin.needed_permissions, plugin.permissions_analyzed,
    plugin.unused_permissions, plugin.undeclared_permissions,
    plugin.granted_permissions, plugin.missing_permissions,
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

/* Everything a row draws except the parts that change when a plugin is
   switched on or off (the switch itself, the action count and the runtime
   error): those are painted in place so the row is not rebuilt and the
   switch can animate between its states. */
function pluginRowSignature(plugin) {
  return JSON.stringify([
    plugin.id, plugin.name, plugin.version, plugin.author, plugin.folder,
    plugin.valid, plugin.builtin, plugin.has_ui,
    plugin.avatar,
    plugin.permissions_declared, plugin.permissions,
    plugin.needed_permissions, plugin.permissions_analyzed,
    plugin.unused_permissions, plugin.undeclared_permissions,
    plugin.granted_permissions, plugin.missing_permissions,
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

async function applyPluginPayload(payload) {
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
  // Wait for the enabled ui.js scripts too: callers such as the boot splash
  // (and a reload) must finish with every plugin element already mounted.
  await syncPluginScripts();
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

/* ------------------------------------------------------------ permissions */

const PLUGIN_PERMISSION_ORDER = [
  "state",
  "accounts.read", "accounts.manage", "accounts.login", "accounts.nexi",
  "accounts.nexi.social",
  "plugins.read", "plugins.manage", "plugins.call",
  "ui.mount", "ui.style",
  "game.launch", "game.control", "game.repair",
  "content.search", "content.manage",
  "mods.read", "mods.manage",
  "instances.read", "instances.manage", "instances.settings",
  "files.read", "files.manage",
  "worlds.read", "worlds.manage",
  "servers.read", "servers.manage",
  "packs.read", "packs.manage",
  "logs.read", "logs.open",
  "network.read", "network.manage",
  "skins.read", "skins.manage",
  "shared.read", "shared.manage",
  "vcs.read", "vcs.manage",
  "window.read", "window.manage",
  "settings.manage", "setup.manage", "optimize.manage",
  "update.check", "update.install",
  "background.manage", "launcher.other",
];

const PLUGIN_PERMISSION_LABELS = {
  "state": "Read launcher state",
  "accounts.read": "Read accounts",
  "accounts.manage": "Manage accounts",
  "accounts.login": "Sign in to accounts",
  "accounts.nexi": "Use Nexi account features",
  "accounts.nexi.social": "Use Nexi friends, presence and play time",
  "plugins.read": "Read plugins",
  "plugins.manage": "Manage plugins",
  "plugins.call": "Call plugin actions",
  "ui.mount": "Add content to launcher screens",
  "ui.style": "Change launcher styles",
  "game.launch": "Launch the game",
  "game.control": "Stop or restart the game",
  "game.repair": "Repair the game and crashes",
  "content.search": "Search and inspect content",
  "content.manage": "Install and update content",
  "mods.read": "Read mods and packs",
  "mods.manage": "Install, update and toggle mods and packs",
  "instances.read": "Read builds and versions",
  "instances.manage": "Create, change and delete builds",
  "instances.settings": "Change build settings",
  "files.read": "Read build files",
  "files.manage": "Edit build files",
  "worlds.read": "Read worlds and the map",
  "worlds.manage": "Change, restore and export worlds",
  "servers.read": "List and ping servers",
  "servers.manage": "Save the server list",
  "packs.read": "Read resource packs",
  "packs.manage": "Change and toggle resource packs",
  "logs.read": "Read and share logs",
  "logs.open": "Open log files",
  "network.read": "Check the network",
  "network.manage": "Change proxy and DNS settings",
  "skins.read": "Read skins and capes",
  "skins.manage": "Change skins and capes",
  "shared.read": "Read shared builds",
  "shared.manage": "Publish and sync shared builds",
  "vcs.read": "Read version history",
  "vcs.manage": "Create, restore and sync versions",
  "window.read": "Read the window state",
  "window.manage": "Move, resize and close the window",
  "settings.manage": "Change launcher settings",
  "setup.manage": "Run and change first-time setup",
  "optimize.manage": "Plan and apply optimizations",
  "update.check": "Check for launcher updates",
  "update.install": "Install updates and restart the launcher",
  "background.manage": "Change the launcher background",
  "launcher.other": "Call other launcher methods",
};

const PLUGIN_PERMISSION_DESCRIPTIONS = {
  "state": "See the active build, profiles, the account list summary and settings.",
  "accounts.read": "See the account list, account details and which account is active.",
  "accounts.manage": "Add, change, select, reorder and remove accounts, and register custom account types or sign-in providers.",
  "accounts.login": "Start and stop sign-ins for the account types the launcher supports.",
  "accounts.nexi": "Sign in to Nexi, open its profile and link or unlink accounts.",
  "accounts.nexi.social": "See friends, send presence and play time to Nexi and open site profiles.",
  "plugins.read": "List installed plugins and read their scripts.",
  "plugins.manage": "Reload, enable, disable, import and remove plugins.",
  "plugins.call": "Run actions registered by other plugins.",
  "ui.mount": "Draw its own blocks inside launcher screens and the accounts pane.",
  "ui.style": "Add CSS that restyles launcher screens.",
  "game.launch": "Start the game with the selected build and account.",
  "game.control": "Stop or restart a running game and cancel launches.",
  "game.repair": "Diagnose crashes and verify or repair game files.",
  "content.search": "Search, inspect and open content pages.",
  "content.manage": "Install, remove and update content, packs and loaders.",
  "mods.read": "Search mods, read their status, versions and conflicts.",
  "mods.manage": "Install, remove, update, toggle mods and fix conflicts.",
  "instances.read": "List builds, versions, profiles and screenshots.",
  "instances.manage": "Create, import, duplicate, select, export and delete builds.",
  "instances.settings": "Change RAM, Java, JVM arguments, backups and the build account.",
  "files.read": "List and read files inside a build.",
  "files.manage": "Write, rename, delete, restore and import build files.",
  "worlds.read": "Read world info, the map, map tiles and world backups.",
  "worlds.manage": "Run world actions, restore, export and import worlds.",
  "servers.read": "List servers and ping them.",
  "servers.manage": "Replace the saved server list.",
  "packs.read": "Read resource pack state.",
  "packs.manage": "Save, toggle and run resource pack actions.",
  "logs.read": "Read and share game or launcher logs.",
  "logs.open": "Open game or launcher log files in the system viewer.",
  "network.read": "Read the network log and run network checks.",
  "network.manage": "Clear the network log and change proxy or DNS settings.",
  "skins.read": "Read skin state, history and capes.",
  "skins.manage": "Pick, apply and change skins and capes.",
  "shared.read": "See shared builds and whether sharing is available.",
  "shared.manage": "Publish, join, sync and manage members of shared builds.",
  "vcs.read": "Read version control state and differences.",
  "vcs.manage": "Create, restore, delete and sync versions.",
  "window.read": "Read the launcher window state.",
  "window.manage": "Minimize, maximize, activate, resize and close the launcher window.",
  "settings.manage": "Change themes, language, RAM, Java, pet, layout and other launcher settings.",
  "setup.manage": "Read setup defaults and apply the first-time setup.",
  "optimize.manage": "Plan, apply and undo game optimizations.",
  "update.check": "Check whether a launcher update is available.",
  "update.install": "Download updates and restart the launcher.",
  "background.manage": "Pick, apply, clear and open launcher backgrounds.",
  "launcher.other": "Call launcher methods that do not belong to a more specific permission.",
};

const PLUGIN_METHOD_PERMISSION_GROUPS = {
  "state": ["state", "language", "_running_slugs", "poll"],
  "accounts.read": ["_accounts", "_account_by_id", "_active_account"],
  "accounts.manage": ["_upsert_account", "_update_account", "_save",
    "account_remove", "account_select", "account_reorder"],
  "accounts.login": ["ms_login", "ms_cancel_login", "ms_logout", "offline", "ely"],
  "accounts.nexi": ["nexi", "nexi_login", "nexi_verify", "nexi_cancel_login",
    "nexi_logout", "nexi_profile", "nexi_browser_login",
    "nexi_browser_login_cancel", "nexi_unlink_minecraft", "nexi_link_start",
    "nexi_link_account", "nexi_handle_link", "set_nexi_base_url"],
  "accounts.nexi.social": ["nexi_friends", "nexi_friend_accept",
    "nexi_friend_decline", "site_profile_url", "nexi_send_presence",
    "nexi_sync_profile_playtime", "nexi_send_server_activity",
    "nexi_send_playtime"],
  "plugins.read": ["plugins_list", "plugins_script", "plugins_open_folder"],
  "plugins.call": ["plugins_call"],
  "plugins.manage": ["plugins_set_enabled", "plugins_reload",
    "plugins_reload_one", "plugins_delete", "plugins_import_zip"],
  "game.launch": ["play"],
  "game.control": ["game_stop", "game_kill", "game_restart", "cancel"],
  "game.repair": ["crash_fix", "crash_plan", "crash_apply", "verify_files"],
  "content.search": ["content_search", "content_status", "content_details",
    "content_open_url"],
  "content.manage": ["content_install", "content_uninstall", "content_update",
    "pack_install", "pack_uninstall", "pack_update", "modpack_install",
    "loader_install"],
  "mods.read": ["mods_search", "mods_status", "mods_check_updates",
    "mods_versions_available", "mods_conflicts", "mods_fix_plan",
    "mods_find_source", "modpack_status"],
  "mods.manage": ["mods_install", "mods_uninstall", "mods_update",
    "mods_update_all", "mods_change_version", "mods_toggle",
    "mods_set_locked",
    "mods_ignore_conflict", "mods_fix_conflicts", "mods_fix_apply",
    "mods_install_missing", "modpack_update"],
  "instances.read": ["versions", "builds", "active_instance", "profile_contents",
    "refresh_instances", "resolve_pack_icons", "screenshot_list",
    "screenshot_copy", "resolve_mod_icons", "export_scan"],
  "instances.manage": ["create", "update_instance", "duplicate_profile",
    "create_shortcut",
    "delete", "open", "open_instance", "reorder_instances", "select",
    "export_profile", "import_launcher_instance", "pick_modrinth_instance",
    "pick_prism_instance", "pick_modpack", "import_modpack",
    "import_modpack_upload", "scan_modpack", "set_profile_icon",
    "clear_profile_icon", "set_profile_banner", "clear_profile_banner",
    "pick_image"],
  "instances.settings": ["set_player", "set_ram", "set_game_defaults",
    "apply_game_defaults", "instance_set_java_args",
    "instance_set_pre_commands", "instance_apply_jvm",
    "instance_optimize", "instance_set_auto_backup", "instance_set_account",
    "create_build_template", "build_template_details",
    "template_add_mod", "template_add_pack", "template_add_pack_folder",
    "template_add_config", "template_import_options",
    "template_save_options", "template_save_defaults", "template_set_meta",
    "template_search", "template_install_modrinth",
    "template_remove_entry", "template_open_folder",
    "set_instance_template_dir", "pick_instance_template_dir",
    "apply_instance_template_to_build",
    "add_instance_dir", "remove_instance_dir", "pick_instance_dir"],
  "files.read": ["profile_files", "profile_file_read", "profile_files_search",
    "profile_file_open"],
  "files.manage": ["profile_file_write", "profile_file_rename",
    "profile_file_delete", "profile_trash", "profile_trash_restore",
    "profile_trash_empty", "profile_file_mkdir", "profile_file_create",
    "profile_file_import", "profile_file_undo", "profile_file_redo"],
  "worlds.read": ["home_state", "world_map", "world_info", "world_tile",
    "world_backups"],
  "worlds.manage": ["world_action", "world_restore", "world_export",
    "world_import", "world_import_upload", "home_world_delete",
    "set_home_favorite", "set_home_hidden"],
  "servers.read": ["servers_list", "servers_ping"],
  "servers.manage": ["servers_save", "home_server_delete"],
  "packs.read": ["packs_state"],
  "packs.manage": ["packs_save", "pack_action", "pack_toggle"],
  "logs.read": ["game_logs_read", "logs_read", "share_game_log",
    "share_launcher_log"],
  "logs.open": ["game_logs_open", "logs_open"],
  "network.read": ["network_log", "network_check"],
  "network.manage": ["network_clear", "set_proxy", "set_dns"],
  "skins.read": ["skin_state", "skin_history", "skin_capes", "skin_cape_texture"],
  "skins.manage": ["skin_history_use", "skin_history_clear", "skin_pick",
    "skin_set_image", "skin_variant", "skin_apply", "skin_cape_set",
    "skin_from_site"],
  "shared.read": ["shared_info", "shared_available"],
  "shared.manage": ["shared_publish", "shared_unpublish", "shared_add_member",
    "shared_remove_member", "shared_join", "shared_sync", "shared_auto_sync"],
  "vcs.read": ["vcs_state", "vcs_diff"],
  "vcs.manage": ["vcs_snapshot", "vcs_restore", "vcs_delete", "vcs_connect",
    "vcs_disconnect", "vcs_sync", "vcs_pull"],
  "window.read": ["window_state"],
  "window.manage": ["window_minimize", "window_toggle_maximize",
    "window_activate", "window_close", "window_resize"],
  "settings.manage": ["set_default_ram", "set_theme", "set_custom_color",
    "set_design", "set_color_mode", "set_snow", "set_hide_brand", "set_mojang_skins",
    "set_side_expanded",
    "set_side_width", "set_builds_position", "set_nav_position",
    "set_header_position", "set_language", "build_templates",
    "save_build_template", "delete_build_template", "rename_build_template",
    "set_pet", "set_pet_spot", "set_home_pick", "complete_onboarding",
    "accept_legal", "set_java", "pick_java",
    "java_custom_list", "java_custom_install", "java_custom_remove",
    "open_shared", "save_ui_cache",
    "load_ui_cache",
    "log_js", "on_close", "busy"],
  "setup.manage": ["setup_defaults", "apply_setup"],
  "optimize.manage": ["optimize_plan", "optimize_apply",
    "optimize_disable_plan", "optimize_disable"],
  "update.check": ["update_check"],
  "update.install": ["update_install", "launcher_restart"],
  "background.manage": ["background_pick", "background_use", "background_remove",
    "background_open_defaults", "background_clear"],
};

const PLUGIN_METHOD_PERMISSIONS = {};
for (const [permission, methods] of Object.entries(PLUGIN_METHOD_PERMISSION_GROUPS)) {
  for (const method of methods) PLUGIN_METHOD_PERMISSIONS[method] = permission;
}

function pluginPermissionForMethod(method) {
  const name = String(method || "").trim();
  if (name === "_event") return "";
  if (name === "plugins_set_permissions"
      || name === "plugins_set_manifest_permissions") return "admin";
  if (PLUGIN_METHOD_PERMISSIONS[name]) return PLUGIN_METHOD_PERMISSIONS[name];
  if (name.startsWith("plugins_")) return "plugins.manage";
  if (name.startsWith("account_")) return "accounts.manage";
  if (name.startsWith("ms_")) return "accounts.login";
  if (name.startsWith("nexi_")) return "accounts.nexi";
  return "launcher.other";
}

function pluginRequestedPermissions(plugin) {
  if (!plugin || !Array.isArray(plugin.permissions)) return [];
  return plugin.permissions.filter(
    (name) => PLUGIN_PERMISSION_ORDER.includes(name));
}

function pluginGrantedPermissions(plugin) {
  if (!plugin) return [];
  return Array.isArray(plugin.granted_permissions)
    ? plugin.granted_permissions : [];
}

function pluginMissingPermissions(plugin) {
  if (!plugin || plugin.builtin) return [];
  if (Array.isArray(plugin.missing_permissions)) {
    return plugin.missing_permissions;
  }
  const granted = new Set(pluginGrantedPermissions(plugin));
  return pluginRequestedPermissions(plugin)
    .filter((name) => !granted.has(name));
}

function pluginAllows(plugin, permission) {
  if (!permission) return true;
  const live = (plugin && pluginMeta(plugin.id)) || plugin;
  return pluginGrantedPermissions(live).includes(permission);
}

function pluginNeededPermissions(plugin) {
  if (!plugin || !Array.isArray(plugin.needed_permissions)) return [];
  return plugin.needed_permissions.filter(
    (name) => PLUGIN_PERMISSION_ORDER.includes(name));
}

function pluginUnusedPermissions(plugin) {
  if (!plugin || !plugin.permissions_analyzed) return [];
  if (Array.isArray(plugin.unused_permissions)) {
    return plugin.unused_permissions.filter(
      (name) => PLUGIN_PERMISSION_ORDER.includes(name));
  }
  const needed = new Set(pluginNeededPermissions(plugin));
  return pluginRequestedPermissions(plugin)
    .filter((name) => !needed.has(name));
}

function pluginUndeclaredPermissions(plugin) {
  if (!plugin || !plugin.permissions_analyzed) return [];
  if (Array.isArray(plugin.undeclared_permissions)) {
    return plugin.undeclared_permissions.filter(
      (name) => PLUGIN_PERMISSION_ORDER.includes(name));
  }
  const requested = new Set(pluginRequestedPermissions(plugin));
  return pluginNeededPermissions(plugin)
    .filter((name) => !requested.has(name));
}

function pluginPermissionList(plugin, { choices = false, editable = false } = {}) {
  const list = elem("div", "plugin-perm-list");
  const granted = new Set(pluginGrantedPermissions(plugin));
  const requested = new Set(pluginRequestedPermissions(plugin));
  const unused = new Set(pluginUnusedPermissions(plugin));
  const undeclared = new Set(pluginUndeclaredPermissions(plugin));
  const inputs = [];
  const allowInputs = [];
  const listedInputs = [];
  for (const name of PLUGIN_PERMISSION_ORDER) {
    if (!editable && !requested.has(name)) continue;
    const row = elem("div", "plugin-perm" + (editable ? " editable" : ""));
    if (unused.has(name)) row.classList.add("unused");
    if (editable) {
      const listedLabel = elem("label", "plugin-perm-check");
      const listed = document.createElement("input");
      listed.type = "checkbox";
      listed.value = name;
      listed.dataset.permission = name;
      listed.dataset.role = "listed";
      listed.checked = requested.has(name);
      listedLabel.appendChild(listed);
      listedLabel.appendChild(elem("span", null, "Listed"));
      listedInputs.push(listed);
      const allowLabel = elem("label", "plugin-perm-check");
      const allow = document.createElement("input");
      allow.type = "checkbox";
      allow.value = name;
      allow.dataset.permission = name;
      allow.dataset.role = "allow";
      allow.checked = requested.has(name) && granted.has(name);
      allow.disabled = !requested.has(name);
      allowLabel.appendChild(allow);
      allowLabel.appendChild(elem("span", null, "Allowed"));
      allowInputs.push(allow);
      listed.addEventListener("change", () => {
        allow.disabled = !listed.checked;
        if (!listed.checked) allow.checked = false;
      });
      row.appendChild(listedLabel);
      row.appendChild(allowLabel);
    } else if (choices) {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = name;
      input.dataset.permission = name;
      input.checked = granted.has(name);
      row.appendChild(input);
      inputs.push(input);
    }
    const text = elem("span", "plugin-perm-text");
    text.appendChild(elem("strong", "plugin-perm-name",
      PLUGIN_PERMISSION_LABELS[name] || name));
    text.appendChild(elem("span", "plugin-perm-desc",
      PLUGIN_PERMISSION_DESCRIPTIONS[name] || ""));
    if (unused.has(name)) {
      text.appendChild(elem("span", "plugin-perm-note",
        "Not needed by this plugin's code."));
    } else if (undeclared.has(name)) {
      text.appendChild(elem("span", "plugin-perm-note warn",
        "Needed by this plugin's code, but not listed in plugin.json."));
    }
    row.appendChild(text);
    list.appendChild(row);
  }
  return { list, inputs, allowInputs, listedInputs };
}

function reportPluginPermissionError(pluginId, message) {
  const text = message || "Could not update the plugin permissions.";
  pluginRuntime.errors.set(pluginId, text);
  renderPluginsCard();
  setStatus(text, true);
  return false;
}

async function grantPluginPermissions(pluginId, permissions, enable) {
  const result = await call("plugins_set_permissions", pluginId, permissions);
  if (result && result.cancelled) return false;
  if (!result || result.error || result.ok === false) {
    return reportPluginPermissionError(pluginId, result && result.error);
  }
  pluginRuntime.errors.delete(pluginId);
  await applyPluginPayload(result);
  if (!enable) {
    setStatus("Permissions updated.");
    return true;
  }
  return setPluginEnabled(pluginId, true);
}

async function savePluginPermissions(plugin, listed, allowed) {
  const pluginId = plugin.id;
  let latest = plugin;
  const beforeDeclared = pluginRequestedPermissions(plugin);
  if (listed.join("|") !== beforeDeclared.join("|")) {
    const result = await call("plugins_set_manifest_permissions",
      pluginId, listed);
    if (result && result.cancelled) return false;
    if (!result || result.error || result.ok === false) {
      return reportPluginPermissionError(pluginId, result && result.error);
    }
    pluginRuntime.errors.delete(pluginId);
    await applyPluginPayload(result);
    latest = pluginMeta(pluginId) || latest;
  }
  const requestedNow = new Set(pluginRequestedPermissions(latest));
  const finalAllowed = allowed.filter((name) => requestedNow.has(name));
  const currentGranted = new Set(pluginGrantedPermissions(latest));
  const grantsChanged = finalAllowed.length !== currentGranted.size
    || finalAllowed.some((name) => !currentGranted.has(name));
  if (grantsChanged) {
    const result = await call("plugins_set_permissions", pluginId,
      finalAllowed);
    if (result && result.cancelled) return false;
    if (!result || result.error || result.ok === false) {
      return reportPluginPermissionError(pluginId, result && result.error);
    }
    pluginRuntime.errors.delete(pluginId);
    await applyPluginPayload(result);
  }
  setStatus("Permissions updated.");
  return true;
}

/* Enabling a plugin that asks for permissions always shows them first. */
function askPluginPermissions(plugin) {
  const live = pluginMeta(plugin.id) || plugin;
  const requested = pluginRequestedPermissions(live);
  if (typeof manageDialogOpen !== "function") {
    void grantPluginPermissions(live.id, requested, true);
    return;
  }
  const { list } = pluginPermissionList(live);
  manageDialogOpen({
    title: "Allow permissions?",
    text: "This plugin needs these permissions to work:",
    body: list,
    ok: "Allow",
    onOk: () => {
      manageDialogClose();
      void grantPluginPermissions(live.id, requested, true);
    },
  });
}

function managePluginPermissions(plugin) {
  if (!plugin || plugin.builtin || typeof manageDialogOpen !== "function") {
    return;
  }
  const { list, allowInputs, listedInputs } = pluginPermissionList(plugin, {
    editable: true,
  });
  manageDialogOpen({
    title: "Permissions",
    text: "Choose what this plugin is allowed to do and edit the permission list stored in plugin.json. Turning a permission off can stop the plugin.",
    body: list,
    ok: "Save",
    onOk: () => {
      const listed = listedInputs.filter((input) => input.checked)
        .map((input) => input.value);
      const allowedKeys = new Set(allowInputs
        .filter((input) => input.checked)
        .map((input) => input.value));
      const allowed = listed.filter((name) => allowedKeys.has(name));
      manageDialogClose();
      void savePluginPermissions(plugin, listed, allowed);
    },
  });
}

/* ------------------------------------------------------------- settings UI */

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
   one click deep. */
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
    if (live.enabled) {
      /* Flip and animate right away; the backend answer then paints the
         row in place, so the switch never waits for the round trip. */
      toggle.classList.remove("on");
      toggle.setAttribute("aria-checked", "false");
      playSwitchFlip(toggle, false);
      disablePlugin(live);
      return;
    }
    if (pluginMissingPermissions(live).length) {
      /* A drag may have moved the knob on already; put it back while the
         permission dialog decides. */
      toggle.classList.remove("on");
      toggle.setAttribute("aria-checked", "false");
      askPluginPermissions(live);
      return;
    }
    toggle.disabled = true;
    toggle.classList.add("on");
    toggle.setAttribute("aria-checked", "true");
    playSwitchFlip(toggle, true);
    void setPluginEnabled(live.id, true);
  });
  return toggle;
}

/* A plugin wears the avatar its author ships in the plugin folder. The tile
   is a plain picture: the launcher offers no way to replace it, so the
   plugin's own artwork stays intact. */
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
  const tile = elem("div", "plugin-avatar");
  tile.setAttribute("aria-hidden", "true");
  if (plugin.avatar) {
    const image = document.createElement("img");
    image.src = plugin.avatar;
    image.alt = "";
    tile.classList.add("has-image");
    tile.appendChild(image);
  } else {
    tile.appendChild(elem("span", "plugin-avatar-letter",
      pluginInitials(plugin.name)));
  }
  return tile;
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
  const badge = elem("span", "plugin-badge hidden");
  title.appendChild(badge);
  row._pluginBadge = badge;
  main.appendChild(title);
  if (plugin.description) {
    main.appendChild(elem("p", "plugin-row-desc", plugin.description));
  }
  const metaBase = [];
  if (plugin.author) metaBase.push(plugin.author);
  if (plugin.builtin) metaBase.push("Built in");
  else if (plugin.folder) metaBase.push(plugin.folder);
  const meta = elem("span", "plugin-row-meta");
  main.appendChild(meta);
  row._pluginMeta = meta;
  row._pluginMetaBase = metaBase;
  const requestedPerms = pluginRequestedPermissions(plugin);
  const undeclaredPerms = pluginUndeclaredPermissions(plugin);
  if (!plugin.builtin && (requestedPerms.length || undeclaredPerms.length)) {
    const granted = new Set(pluginGrantedPermissions(plugin));
    const unused = new Set(pluginUnusedPermissions(plugin));
    const perms = elem("div", "plugin-row-perms");
    for (const name of requestedPerms) {
      const unusedPermission = unused.has(name);
      const chip = elem("span",
        "plugin-perm-chip"
          + (granted.has(name) ? "" : " missing")
          + (unusedPermission ? " unused" : ""),
        PLUGIN_PERMISSION_LABELS[name] || name);
      chip.title = (PLUGIN_PERMISSION_DESCRIPTIONS[name] || name)
        + (unusedPermission ? " Not used by this plugin's code." : "");
      perms.appendChild(chip);
    }
    for (const name of undeclaredPerms) {
      const chip = elem("span", "plugin-perm-chip undeclared",
        PLUGIN_PERMISSION_LABELS[name] || name);
      chip.title = "Needed by this plugin's code, but not listed in plugin.json.";
      perms.appendChild(chip);
    }
    main.appendChild(perms);
  }
  const error = elem("p", "plugin-row-error hidden");
  row._pluginError = error;
  main.appendChild(error);
  lead.appendChild(pluginAvatar(plugin));
  lead.appendChild(main);
  row.appendChild(lead);

  const actions = elem("div", "plugin-row-actions");
  if (plugin.valid) {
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
   open its panel, reload it or open its folder. The on/off switch sits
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
  if (!plugin.builtin) {
    node.appendChild(pluginMenuItem({
      label: "Permissions", icon: "i-lock",
      onSelect: () => managePluginPermissions(pluginMeta(plugin.id) || plugin),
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
  if (!plugin.builtin) {
    node.appendChild(elem("div", "ctx-sep"));
    node.appendChild(pluginMenuItem({
      label: "Delete", icon: "i-trash", danger: true,
      onSelect: () => deletePlugin(plugin),
    }));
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

function disablePlugin(plugin) {
  void setPluginEnabled(plugin.id, false);
}

/* Runs the switch's one-off slide animation. The classes are added only when
   the state really changed, so rows created already switched on stay still. */
function playSwitchFlip(toggle, enabled, fromX) {
  /* A drag already moved the knob into place; no extra flip on release. */
  if (toggle._switchingByDrag) return;
  clearTimeout(toggle._switchTimer);
  const classes = ["switch-on", "switch-off",
    "switch-settle-on", "switch-settle-off"];
  toggle.classList.remove(...classes);
  if (typeof fromX === "number") {
    /* Settle from the point where the pointer let go of the knob. */
    toggle.style.setProperty("--switch-from", `${fromX}px`);
    void toggle.offsetWidth;
    toggle.classList.add(enabled ? "switch-settle-on" : "switch-settle-off");
    toggle._switchTimer = setTimeout(() => {
      toggle.classList.remove(...classes);
      toggle.style.removeProperty("--switch-from");
      toggle._switchTimer = 0;
    }, 440);
    return;
  }
  void toggle.offsetWidth;
  toggle.classList.add(enabled ? "switch-on" : "switch-off");
  toggle._switchTimer = setTimeout(() => {
    toggle.classList.remove(...classes);
    toggle._switchTimer = 0;
  }, 620);
}

function paintPluginRow(row, plugin) {
  const enabled = !!plugin.enabled;
  row.classList.toggle("off", !enabled);
  row.classList.toggle("invalid", !plugin.valid);
  const badge = row._pluginBadge;
  if (badge) {
    const missing = pluginMissingPermissions(plugin);
    badge.textContent = !plugin.valid ? "Invalid"
      : (missing.length ? "Needs permissions" : "Disabled");
    badge.classList.toggle("error", !plugin.valid || !!missing.length);
    badge.classList.toggle("hidden", plugin.valid && enabled);
  }
  const toggle = row._pluginToggle;
  if (toggle) {
    const wasOn = toggle.classList.contains("on");
    toggle.classList.toggle("on", enabled);
    if (wasOn !== enabled) playSwitchFlip(toggle, enabled);
    toggle.setAttribute("aria-checked", enabled ? "true" : "false");
    toggle.title = enabled ? "Disable this plugin" : "Enable this plugin";
    toggle.disabled = !plugin.valid;
  }
  const meta = row._pluginMeta;
  if (meta) {
    const parts = (row._pluginMetaBase || []).slice();
    const actions = (plugin.actions || []).length;
    if (actions) parts.push(`${actions} action(s)`);
    meta.textContent = parts.join(" · ");
    meta.classList.toggle("hidden", !parts.length);
  }
  const errorNode = row._pluginError;
  if (errorNode) {
    const error = pluginRuntime.errors.get(plugin.id) || plugin.error || "";
    errorNode.textContent = error;
    errorNode.classList.toggle("hidden", !error);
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
  const live = () => pluginMeta(plugin.id) || plugin;
  const denied = (permission, method) => ({
    ok: false,
    error: `Permission denied: the plugin does not have the "${permission}"`
      + ` permission${method ? ` (needed for ${method})` : ""}.`,
  });
  const pluginApi = {
    id: plugin.id,
    meta: plugin,
    /* Call a backend action registered by this plugin's Python module. */
    call: (action, payload) =>
      call("plugins_call", plugin.id, action, payload),
    /* Call a launcher bridge method, limited to the granted permissions. */
    launcher: (method, ...args) => {
      const permission = pluginPermissionForMethod(method);
      if (!pluginAllows(live(), permission)) {
        console.warn(`Plugin ${plugin.id}: ${denied(permission, method).error}`);
        return Promise.resolve(denied(permission, method));
      }
      return call(method, ...args);
    },
    /* The current launcher state (needs the "state" permission). */
    state: () => (pluginAllows(live(), "state") ? S : null),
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
     when the plugin is disabled or reloaded. Needs the "ui.mount" permission. */
  pluginApi.mount = (target, render) => {
    if (!pluginAllows(live(), "ui.mount")) {
      console.warn(`Plugin ${plugin.id}: missing the "ui.mount" permission.`);
      return () => {};
    }
    return mountPluginContent(plugin, target, render, pluginApi);
  };
  /* Add CSS from the plugin. The style element belongs to the plugin and is
     removed when it is disabled or reloaded, so a plugin can restyle or lay
     out existing screens without changing the launcher's own stylesheet.
     Needs the "ui.style" permission. */
  pluginApi.style = (css) => {
    if (!pluginAllows(live(), "ui.style")) {
      console.warn(`Plugin ${plugin.id}: missing the "ui.style" permission.`);
      return () => {};
    }
    return installPluginStyle(plugin, css);
  };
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
    const toLoad = [
      ...pluginRuntime.list.filter((plugin) => plugin.enabled && plugin.has_ui),
    ];
    // Plugin scripts are independent: fetch and evaluate them together so a
    // slow script does not hold back the tabs/pet of the others.
    await Promise.all(toLoad.map((plugin) => loadPluginScript(plugin)));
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
  const importZip = $("#btn-plugins-import");
  if (importZip) {
    importZip.addEventListener("click", async () => {
      importZip.disabled = true;
      try {
        const result = await call("plugins_import_zip");
        if (!result || result.cancelled) return;
        if (result.error || result.ok === false) {
          setStatus(result.error || "Could not import the plugin archive.",
            true);
          return;
        }
        await applyPluginPayload(result);
        const imported = typeof result.imported === "string"
          ? result.imported : "";
        setStatus(imported ? `Plugin imported: ${imported}`
          : "Plugin imported.");
      } catch (err) {
        setStatus(`Could not import the plugin archive: ${err}`, true);
      } finally {
        importZip.disabled = false;
      }
    });
  }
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

/* Only these three entry points are used by the rest of the page. Everything
   else, including the permission confirmation helpers, stays inside this
   closure so a plugin script cannot call it directly. */
window.renderPluginsCard = renderPluginsCard;
window.dispatchPluginEvent = dispatchPluginEvent;
window.initPlugins = initPlugins;
window.playSwitchFlip = playSwitchFlip;
})();
