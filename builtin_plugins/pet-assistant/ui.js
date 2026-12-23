"use strict";

/* The companion answers. A click on Axi opens a small chat that talks to any
   OpenAI-compatible endpoint; the gear inside it opens the same settings the
   plugin panel in Settings > Plugins shows. The Python half owns
   the key and the conversation, this file only draws them.

   Everything lives inside a host element that belongs to the plugin mount, so
   reloading or disabling the plugin removes the popover and every listener
   with it. */

const AXI_PRESETS = [
  { id: "openai", label: "OpenAI", base: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "openrouter", label: "OpenRouter", base: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  { id: "groq", label: "Groq", base: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  { id: "mistral", label: "Mistral", base: "https://api.mistral.ai/v1", model: "mistral-small-latest" },
  { id: "deepseek", label: "DeepSeek", base: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "ollama", label: "Ollama (local)", base: "http://localhost:11434/v1", model: "llama3.2" },
  { id: "lmstudio", label: "LM Studio (local)", base: "http://localhost:1234/v1", model: "" },
  { id: "custom", label: "Custom", base: "", model: "" },
];

const AXI_FALLBACK = {
  base_url: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  system_prompt: "",
  use_context: true,
  has_key: false,
  key_hosts: {},
};

const AXI_ERRORS = {
  auth: "The API key was rejected.",
  not_found: "The endpoint or model was not found.",
  rate: "Rate limit reached. Try again in a moment.",
  server: "The provider is having problems.",
  timeout: "The request timed out.",
  network: "Could not reach the API. Check the address and your connection.",
  bad_response: "The API returned an unexpected answer.",
  http: "The provider rejected the request.",
  no_key: "Set an API key in Settings first.",
  no_model: "Choose a model in Settings first.",
  empty: "The message is empty.",
  bad_url: "This API address is not valid.",
  confirm_expired: "That confirmation has expired. Ask again.",
  tool_limit: "Axi took too many steps. Try a narrower request.",
};

/* Tool calls are shown as thin lines, never as raw JSON. The label is what the
   player sees; a missing entry falls back to the function name. */
const AXI_TOOL_LABELS = {
  reasoning: "Reasoning",
  launcher_state: "Read the launcher state",
  list_profiles: "List builds",
  list_versions: "List Minecraft versions",
  list_loader_builds: "List loader builds",
  search_content: "Search content",
  install_content: "Install content",
  web_search: "Search the web",
  web_open: "Read a web page",
  read_logs: "Read logs",
  diagnose_profile: "Diagnose the build",
  read_profile_file: "Read a profile file",
  select_profile: "Select a build",
  create_profile: "Create a build",
  update_profile: "Update the build",
  delete_profile: "Delete the build",
  launch_game: "Launch the game",
  stop_game: "Stop the game",
  restart_game: "Restart the game",
  set_settings: "Change settings",
  list_plugins: "List plugins",
  get_plugin_docs: "Read the plugin docs",
  create_plugin: "Create a plugin",
  list_contents: "List mods and packs",
  toggle_mod: "Switch the mod",
  remove_mod: "Delete the mod",
  update_mod: "Update the mod",
  update_all_mods: "Update all mods",
  check_mod_updates: "Check mod updates",
  list_mod_versions: "List mod versions",
  change_mod_version: "Change the mod version",
  install_missing_mod: "Install the missing mod",
  fix_mod_conflicts: "Fix mod conflicts",
  toggle_pack: "Switch the pack",
  remove_pack: "Delete the pack",
  world_action: "Manage the world",
  delete_world: "Delete the world",
  list_world_backups: "List world backups",
  restore_world: "Restore the world",
  export_world: "Export the world",
  list_servers: "List servers",
  save_servers: "Save the server list",
  ping_servers: "Ping servers",
  list_profile_files: "List build files",
  search_profile_files: "Search build files",
  write_profile_file: "Write a build file",
  delete_profile_file: "Delete a build file",
  optimize_profile: "Plan optimization",
  apply_optimization: "Apply optimization",
  disable_optimization: "Undo optimization",
  network_check: "Check the network",
  check_updates: "Check launcher updates",
  duplicate_profile: "Duplicate the build",
  verify_files: "Verify game files",
  export_profile: "Export the build",
  open_profile_folder: "Open the build folder",
  select_account: "Select the account",
  remove_account: "Remove the account",
  set_plugin_enabled: "Switch the plugin",
  set_network: "Change network settings",
  update_plan: "Update the plan",
  remember: "Remember",
  forget_memory: "Forget memory",
  list_memory: "Read memory",
  steer: "Steering message",
  list_skills: "List skills",
  read_skill: "Read a skill",
  list_launcher_files: "List launcher files",
  read_launcher_file: "Read a launcher file",
  search_launcher_code: "Search launcher code",
  read_plugin_source: "Read a plugin source",
};

const AXI_CONFIRM_TEXT = {
  delete_profile: "Delete the build «{name}»? Its world and files go away.",
  create_plugin: "Create the plugin «{name}»? Plugins run code inside the launcher.",
  remove_mod: "Delete the mod «{name}» from the build?",
  remove_pack: "Delete the pack «{name}» from the build?",
  delete_world: "Delete the world «{name}»? A copy stays in the backups.",
  write_profile_file: "Overwrite «{name}» inside the build?",
  delete_profile_file: "Delete «{name}» from the build?",
  fix_mod_conflicts: "Switch off the mods behind these conflicts?",
  remove_account: "Remove the account «{name}» from the launcher?",
};

const AXI_CONFIRM_DANGER = new Set([
  "delete_profile", "remove_mod", "remove_pack", "delete_world",
  "delete_profile_file", "remove_account",
]);

const AXI_STYLE = `
.axi-host {
  position: fixed;
  inset: 0;
  z-index: 240;
  pointer-events: none;
}
.axi-host > * { pointer-events: auto; }

.axi-chat {
  position: fixed;
  display: flex;
  flex-direction: column;
  width: 372px;
  min-height: min(380px, calc(100vh - 24px));
  max-height: min(600px, calc(100vh - 24px));
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--surface);
  box-shadow: 0 24px 64px rgba(0, 0, 0, .5);
  animation: axi-pop .18s var(--ease);
}
/* A small diamond that pokes out of the card towards the companion. Its fill
   covers the card border where it joins, while the two outer borders draw the
   point of the tail. */
.axi-chat::before {
  content: "";
  position: absolute;
  width: 13px;
  height: 13px;
  border: 1px solid var(--line-strong);
  border-radius: 2px;
  background: var(--surface);
  transform: rotate(45deg);
  pointer-events: none;
}
.axi-chat[data-tail="left"]::before {
  left: -7px;
  top: calc(var(--axi-tail, 26px) - 7px);
  border-top-color: transparent;
  border-right-color: transparent;
}
.axi-chat[data-tail="right"]::before {
  right: -7px;
  top: calc(var(--axi-tail, 26px) - 7px);
  border-left-color: transparent;
  border-bottom-color: transparent;
}
.axi-chat[data-tail="up"]::before {
  top: -7px;
  left: calc(var(--axi-tail, 26px) - 7px);
  border-right-color: transparent;
  border-bottom-color: transparent;
}
.axi-chat[data-tail="down"]::before {
  bottom: -7px;
  left: calc(var(--axi-tail, 26px) - 7px);
  border-left-color: transparent;
  border-top-color: transparent;
}
/* The companion sits on the card itself, so there is nothing to point at. */
.axi-chat[data-tail="none"]::before { display: none; }
:root[data-mode="light"] .axi-chat {
  box-shadow: 0 24px 60px rgba(18, 20, 24, .2);
}

/* On its own page the card stops being a popover and takes the whole page
   area, like every other screen. The conversation itself keeps a fixed
   column width, so a wide window does not stretch the thread into very long
   lines; the tail and the companion perch are gone. */
.axi-chat.axi-inline {
  --axi-column: 784px;
  position: relative;
  inset: auto;
  width: 100%;
  max-width: none;
  height: 100%;
  max-height: none;
  min-height: 0;
  border-radius: var(--radius-card);
  box-shadow: 0 18px 48px rgba(0, 0, 0, .3);
  animation: none;
}
.axi-chat.axi-inline::before { display: none; }
/* The page has its own tabs, so the popover's close cross would only
   duplicate them. */
.axi-chat.axi-inline .axi-close { display: none; }
/* The thread, composer and the settings pages share one centred column;
   their borders and backgrounds still span the full width of the card. The
   header stays edge to edge like a page title bar. */
.axi-chat.axi-inline .axi-msgs {
  padding: 18px max(18px, calc((100% - var(--axi-column)) / 2)) 4px;
}
.axi-chat.axi-inline .axi-composer {
  padding-left: max(12px, calc((100% - var(--axi-column)) / 2));
  padding-right: max(12px, calc((100% - var(--axi-column)) / 2));
  padding-bottom: 14px;
}
.axi-chat.axi-inline .axi-settings {
  padding-left: max(14px, calc((100% - var(--axi-column)) / 2));
  padding-right: max(14px, calc((100% - var(--axi-column)) / 2));
}
.axi-chat.axi-inline .axi-bubble { max-width: min(78%, 720px); }

.axi-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 12px 11px 14px;
  border-bottom: 1px solid var(--line-soft);
}
.axi-avatar {
  position: relative;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  flex: none;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
}
.axi-avatar-img {
  width: 30px;
  height: 30px;
  object-fit: contain;
  object-position: 50% 100%;
  pointer-events: none;
}
.axi-who {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}
.axi-name {
  font-family: var(--font-display);
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: .01em;
  color: var(--fg);
}
.axi-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.3;
  color: var(--faint);
}
.axi-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--faint);
}
.axi-dot.ok {
  background: var(--accent);
}

.axi-icon-btn {
  display: grid;
  place-items: center;
  width: 29px;
  height: 29px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--dim);
  cursor: pointer;
  transition: background .15s var(--ease), color .15s var(--ease);
}
.axi-icon-btn:hover { background: var(--surface-2); color: var(--fg); }
.axi-icon-btn:disabled { cursor: default; opacity: .4; }
.axi-icon-btn:disabled:hover { background: transparent; color: var(--dim); }
.axi-icon-btn.on { background: var(--surface-3); color: var(--fg); }
.axi-icon-btn:focus-visible {
  outline: 2px solid var(--line-focus);
  outline-offset: 1px;
}
.axi-icon-btn .icon { width: 15px; height: 15px; }

.axi-body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
.axi-view-chat {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
.axi-msgs {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 13px 4px;
  overscroll-behavior: contain;
}

.axi-welcome {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
  padding: 16px 10px 20px;
  text-align: center;
}
.axi-welcome-pet {
  position: relative;
  display: grid;
  place-items: center;
  width: 86px;
  height: 86px;
  margin-bottom: 2px;
  border: 1px solid var(--line);
  border-radius: 22px;
  background: var(--surface-2);
}
.axi-welcome-pet img {
  width: 66px;
  height: 66px;
  object-fit: contain;
  object-position: 50% 100%;
  pointer-events: none;
}
.axi-welcome p {
  max-width: 280px;
  margin: 0;
  color: var(--dim);
  font-size: 12.5px;
  line-height: 1.55;
}
.axi-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: center;
  margin-top: 5px;
}
.axi-chip {
  padding: 6px 11px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--dim);
  font-size: 11.5px;
  line-height: 1.2;
  cursor: pointer;
  transition: border-color .15s var(--ease), background .15s var(--ease),
              color .15s var(--ease);
}
.axi-chip:hover {
  border-color: var(--line-strong);
  background: var(--surface-3);
  color: var(--fg);
}
/* Suggested replies under the last answer: the same chips as the welcome
   screen, aligned with the bubble instead of centred. */
.axi-replies {
  justify-content: flex-start;
  margin: -3px 0 11px 27px;
}
.axi-replies .axi-chip { text-align: left; }

/* Live status inside the assistant bubble: the same line the header shows,
   so the tool the model is running is visible right where the answer will
   appear. It disappears as soon as the first text delta arrives. */
.axi-stream-status {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--dim);
  font-size: 12px;
  line-height: 1.45;
}
.axi-stream-status.hidden { display: none; }
.axi-stream-status-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--accent);
  animation: axi-pulse 1.1s ease-in-out infinite;
}

/* Tool steps live in the thread itself: a quiet summary line names the calls
   and expands into one row per tool, each row opening its arguments and the
   answer the model got back. */
.axi-tools { margin: 0 0 6px; }
.axi-tools-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 1px 0;
  border: 0;
  background: none;
  color: var(--dim);
  font: inherit;
  font-size: 11.5px;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}
.axi-tools-head:hover { color: var(--fg); }
.axi-tools-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--accent);
  animation: axi-pulse 1.1s ease-in-out infinite;
}
.axi-tools-dot[data-state="ok"],
.axi-tools-dot[data-state="error"] { animation: none; }
.axi-tools-dot[data-state="ok"] { background: var(--accent); }
.axi-tools-dot[data-state="error"] { background: var(--danger); }
.axi-tools-title { flex: none; color: var(--fg); }
.axi-tools-count { flex: none; color: var(--faint); }
.axi-tools-tail {
  overflow: hidden;
  flex: 1;
  min-width: 0;
  color: var(--faint);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.axi-tools-chev {
  width: 13px;
  height: 13px;
  flex: none;
  opacity: .6;
  transition: transform .15s var(--ease);
}
.axi-tools.open .axi-tools-chev { transform: rotate(180deg); }
.axi-tools-list {
  display: none;
  margin: 3px 0 2px;
  padding-left: 2px;
  border-left: 1px solid var(--line-soft);
}
.axi-tools.open .axi-tools-list { display: block; }
.axi-tool { padding: 1px 0 1px 9px; }
.axi-tool-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 1px 0;
  border: 0;
  background: none;
  color: var(--dim);
  font: inherit;
  font-size: 11.5px;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
}
.axi-tool-head:hover { color: var(--fg); }
.axi-tool-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: var(--faint);
}
.axi-tool[data-state="run"] .axi-tool-dot {
  background: var(--accent);
  animation: axi-pulse 1.1s ease-in-out infinite;
}
.axi-tool[data-state="ok"] .axi-tool-dot { background: var(--accent); }
.axi-tool[data-state="error"] .axi-tool-dot { background: var(--danger); }
.axi-tool-name { flex: none; color: var(--fg); }
.axi-tool-note {
  overflow: hidden;
  flex: 1;
  min-width: 0;
  color: var(--faint);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.axi-tool-state { flex: none; color: var(--faint); font-size: 10.5px; }
.axi-tool-chev {
  width: 11px;
  height: 11px;
  flex: none;
  opacity: .5;
  transition: transform .15s var(--ease);
}
.axi-tool.open .axi-tool-chev { transform: rotate(180deg); }
.axi-tool-detail { display: none; padding: 3px 0 3px; }
.axi-tool.open .axi-tool-detail { display: block; }
.axi-tool-label {
  margin-top: 4px;
  color: var(--faint);
  font-size: 10px;
  letter-spacing: .04em;
  text-transform: uppercase;
}
.axi-tool-pre {
  max-height: 190px;
  margin: 2px 0 0;
  padding: 5px 7px;
  overflow: auto;
  border: 1px solid var(--line-soft);
  border-radius: 7px;
  background: var(--surface-deep);
  color: var(--dim);
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.axi-tool-result {
  max-height: 150px;
  margin-top: 2px;
  overflow: auto;
  color: var(--dim);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.axi-tool-empty { margin-top: 3px; color: var(--faint); font-size: 11px; }

/* A reasoning step sits in the same list as tool calls: one more quiet row
   that opens into the thoughts the model spent on that particular step. */
.axi-tool-thought {
  max-height: 320px;
  padding: 2px 0 2px 9px;
  overflow: auto;
  border-left: 1px solid var(--line-soft);
  color: var(--dim);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.axi-tool-head:disabled,
.axi-tool-head.no-details { cursor: default; }
.axi-tool-head:disabled:hover,
.axi-tool-head.no-details:hover { color: var(--dim); }

.axi-thread { padding-bottom: 6px; }
.axi-msg {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin-bottom: 9px;
}
.axi-msg-user { justify-content: flex-end; }
.axi-msg.pending { opacity: .62; }
.axi-bubble {
  max-width: 85%;
  padding: 8px 11px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface-2);
  color: var(--fg);
  font-size: 12.5px;
  line-height: 1.55;
}
.axi-msg-user .axi-bubble {
  border-color: var(--line);
  border-radius: 14px 14px 5px 14px;
  background: var(--surface-3);
}
.axi-msg-assistant .axi-bubble { border-radius: 14px 14px 14px 5px; }
.axi-msg-error .axi-bubble {
  border-color: rgba(var(--danger-rgb), .32);
  background: var(--danger-soft);
  color: var(--danger);
}
.axi-text {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.axi-mini {
  width: 20px;
  height: 20px;
  flex: none;
  margin-top: 3px;
  object-fit: contain;
  object-position: 50% 100%;
  opacity: .9;
  pointer-events: none;
}
.axi-code {
  margin: 7px 0;
  padding: 8px 10px;
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-deep);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre;
}
.axi-inline-code {
  padding: 1px 4px;
  border: 1px solid var(--line-soft);
  border-radius: 4px;
  background: var(--surface-3);
  font-family: var(--font-mono);
  font-size: .92em;
}

/* The only thread annotation left: a quiet line for a note such as a plugin
   reload notice. */
.axi-step-note {
  margin: 2px 0 9px 27px;
  color: var(--faint);
  font-size: 11.5px;
  line-height: 1.4;
}

/* The confirmation card: destructive calls pause here until the player
   chooses. */
.axi-confirm {
  max-width: 85%;
  padding: 10px 11px 9px;
  border: 1px solid var(--line-strong);
  border-radius: 14px 14px 14px 5px;
  background: var(--surface-2);
  color: var(--fg);
  font-size: 12.5px;
  line-height: 1.5;
}
.axi-confirm-title { font-weight: 600; }
.axi-confirm-note {
  margin-top: 3px;
  color: var(--dim);
  font-size: 11.5px;
}
.axi-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 7px;
  margin-top: 9px;
}
.axi-confirm-actions .btn { font-size: 11.5px; }

/* The live status in the header: "Thinking…", "Reading logs…" and so on. */
.axi-activity-sub {
  overflow: hidden;
  max-width: 190px;
  color: var(--dim);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.axi-dot.busy { animation: axi-pulse 1.1s ease-in-out infinite; }

.axi-composer {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 12px 12px;
  border-top: 1px solid var(--line-soft);
}
.axi-input-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}
.axi-input {
  width: 100%;
  min-height: 36px;
  padding: 7px 10px;
  overflow-y: hidden;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  color: var(--fg);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  outline: none;
  resize: none;
  transition: border-color .15s var(--ease);
}
.axi-input:focus {
  border-color: var(--line-focus);
}
.axi-input-hint {
  position: absolute;
  top: 8px;
  left: 11px;
  color: var(--faint);
  font-size: 12.5px;
  pointer-events: none;
}
.axi-send {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: var(--radius-btn);
  background: var(--accent);
  color: var(--accent-fg);
  cursor: pointer;
  transition: background .15s var(--ease), opacity .15s var(--ease);
}
.axi-send:hover:not(:disabled) { background: var(--accent-hover); }
.axi-send:disabled {
  cursor: default;
  opacity: .35;
}
.axi-send .icon { width: 17px; height: 17px; stroke-width: 2; }

.axi-view-settings {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
.axi-settings {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 14px 16px;
}
.axi-settings-top {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 -14px 11px;
  padding: 10px 14px 9px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--surface);
}
.axi-settings-title {
  font-family: var(--font-display);
  font-size: 12px;
  font-weight: 600;
  color: var(--fg);
}

/* Saved conversations ---------------------------------------------------- */

.axi-chats {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.axi-chat-row {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-md);
  background: var(--surface-2);
  transition: border-color .14s var(--ease), background .14s var(--ease);
}
.axi-chat-row:hover { background: var(--surface-3); }
.axi-chat-row.on {
  border-color: var(--line-strong);
  background: var(--surface-3);
}
.axi-chat-row.armed { border-color: rgba(var(--danger-rgb), .55); }
.axi-chat-open {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.axi-chat-open:focus-visible {
  outline: 2px solid var(--line-focus);
  outline-offset: 1px;
}
.axi-chat-title {
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.axi-chat-row.on .axi-chat-title { color: var(--fg); }
.axi-chat-meta { color: var(--faint); font-size: 10.5px; }
.axi-chat-row .axi-icon-btn {
  flex: none;
  width: 26px;
  height: 26px;
}
.axi-chat-row.armed .axi-icon-btn.armed { color: var(--danger); }
.axi-chat-rename {
  height: 26px;
  padding: 0 8px;
  font-size: 12px;
}
.axi-chats-empty {
  margin: 0;
  padding: 18px 4px;
  color: var(--faint);
  font-size: 12px;
  text-align: center;
}

.axi-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
/* Settings are cards, like the launcher's own settings screen: one quiet
   surface per group, a small eyebrow title and fields underneath. The
   card class already supplies the surface and border, so only spacing is
   added here; a second surface fill would swallow the inputs. */
.axi-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
}
.axi-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.axi-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 7px;
}
.axi-field .field-label {
  font-size: 11px;
  text-transform: uppercase;
}
.axi-key-tail { color: var(--faint); }
.axi-model-row .vsel { flex: 1; min-width: 0; }
.axi-model-row .btn { flex: none; }
.axi-model-custom { width: 100%; }
.axi-textarea {
  width: 100%;
  min-height: 92px;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-btn);
  background: var(--surface-2);
  color: var(--fg);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.55;
  outline: none;
  resize: vertical;
  transition: border-color .15s var(--ease);
}
.axi-textarea:hover { border-color: var(--line-strong); }
.axi-textarea:focus {
  border-color: var(--line-focus);
}
.axi-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 1px;
}
.axi-note {
  min-width: 0;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.4;
}
.axi-note.ok { color: var(--dim); }
.axi-note.error { color: var(--danger); }
.axi-danger { color: var(--danger); }

.axi-log-view {
  margin-top: 16px;
  padding-top: 13px;
  border-top: 1px solid var(--line-soft);
}
.axi-log-head {
  display: flex;
  align-items: center;
  gap: 7px;
}
.axi-log-title {
  color: var(--fg);
  font-size: 12px;
  font-weight: 600;
}
.axi-log-count {
  margin-right: auto;
  color: var(--faint);
  font-size: 11px;
}
.axi-log-lines {
  margin-top: 8px;
  max-height: 190px;
  overflow: auto;
  padding: 7px 9px;
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  background: var(--surface-2);
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.55;
}
.axi-log-line {
  display: flex;
  align-items: baseline;
  gap: 7px;
}
.axi-log-line + .axi-log-line { margin-top: 2px; }
.axi-log-time { flex: none; color: var(--faint); }
.axi-log-text {
  color: var(--dim);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.axi-log-line[data-level="warn"] .axi-log-text { color: #d9a53a; }
.axi-log-line[data-level="error"] .axi-log-text { color: var(--danger); }
.axi-log-empty { color: var(--faint); font-size: 11px; }

/* The logs are a full page of their own, so the list gets most of the card. */
.axi-view-logs .axi-log-view {
  margin-top: 2px;
  padding-top: 0;
  border-top: 0;
}
.axi-view-logs .axi-log-lines { max-height: min(430px, 52vh); }

.axi-panel {
  display: grid;
  grid-template-columns: minmax(0, 224px) minmax(0, 1fr);
  align-items: start;
  gap: 24px;
}
.axi-hero {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 9px;
  padding: 4px 0;
}
.axi-hero-pet {
  position: relative;
  display: grid;
  place-items: center;
  width: 96px;
  height: 96px;
  border: 1px solid var(--line);
  border-radius: 24px;
  background: var(--surface-2);
}
.axi-hero-pet img {
  width: 74px;
  height: 74px;
  object-fit: contain;
  object-position: 50% 100%;
}
.axi-hero h3 {
  margin: 1px 0 0;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 600;
  color: var(--fg);
}
.axi-hero-lead {
  margin: 0;
  color: var(--dim);
  font-size: 12px;
  line-height: 1.55;
}
.axi-hero-status {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--faint);
  font-size: 11.5px;
}
.axi-hero-model {
  overflow: hidden;
  max-width: 190px;
  color: var(--dim);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.axi-hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}

/* Agent additions: the message thread sits in a wrapper so the jump-to-latest
   button can float over it; below it the dock shows the plan, queue, memory
   and the context meter above the composer. */
.axi-msgs-wrap {
  position: relative;
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
.axi-scroll-btn {
  position: absolute;
  right: 12px;
  bottom: 10px;
  z-index: 4;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 50%;
  background: var(--surface-2);
  color: var(--fg);
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(0, 0, 0, .22);
}
.axi-scroll-btn .icon {
  width: 15px;
  height: 15px;
  transform: rotate(90deg);
}
.axi-dock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 12px;
}
.axi-plan, .axi-queue, .axi-memory {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 9px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-md);
  background: var(--surface-2);
}
.axi-plan-head, .axi-queue-head, .axi-memory-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 1px;
  color: var(--dim);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: .04em;
  text-transform: uppercase;
}
.axi-plan-head .axi-icon-btn, .axi-memory-head .axi-icon-btn,
.axi-queue-item .axi-icon-btn {
  width: 22px;
  height: 22px;
}
.axi-plan-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--dim);
  font-size: 11.5px;
  line-height: 1.45;
}
.axi-plan-dot {
  width: 7px;
  height: 7px;
  flex: none;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--line-strong);
}
.axi-plan-row[data-status="active"] { color: var(--fg); }
.axi-plan-row[data-status="active"] .axi-plan-dot {
  background: var(--accent);
  animation: axi-pulse 1.1s ease-in-out infinite;
}
.axi-plan-row[data-status="done"] { color: var(--faint); text-decoration: line-through; }
.axi-plan-row[data-status="done"] .axi-plan-dot { background: #4caf7a; }
.axi-queue-item {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--fg);
  font-size: 11.5px;
  line-height: 1.45;
}
.axi-queue-text {
  overflow: hidden;
  flex: 1;
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.axi-memory-item {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  color: var(--dim);
  font-size: 11.5px;
  line-height: 1.45;
}
.axi-memory-item span {
  overflow-wrap: anywhere;
  flex: 1;
  min-width: 0;
}
.axi-ctxbar {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 2px 2px;
  color: var(--faint);
  font-size: 10.5px;
}
.axi-ctx-text { white-space: nowrap; }
.axi-ctx-stats { margin-left: auto; white-space: nowrap; }
.axi-ctx-track {
  position: relative;
  height: 4px;
  flex: 1;
  min-width: 24px;
  overflow: hidden;
  border-radius: 2px;
  background: var(--surface-3);
}
.axi-ctx-fill {
  position: absolute;
  inset: 0 auto 0 0;
  width: 0;
  border-radius: 2px;
  background: var(--line-strong);
  transition: width .25s var(--ease), background .25s var(--ease);
}
.axi-ctx-fill.warn { background: #d9a53a; }
.axi-ctxbar.high .axi-ctx-fill { background: var(--danger); }
.axi-ctx-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--dim);
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
}
.axi-ctx-btn:hover:not(:disabled) { color: var(--fg); border-color: var(--line-strong); }
.axi-ctx-btn:disabled { cursor: default; opacity: .45; }
.axi-ctx-btn .icon { width: 11px; height: 11px; }
.axi-send.axi-ghost-btn {
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--fg);
}
.axi-send.axi-ghost-btn:hover:not(:disabled) { background: var(--surface-3); }
.axi-send.axi-stop-btn {
  border: 1px solid rgba(var(--danger-rgb), .4);
  background: var(--danger-soft);
  color: var(--danger);
}
.axi-send.axi-stop-btn:hover:not(:disabled) { background: var(--danger-soft); }
.axi-unfinished {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin: 0 0 10px 27px;
  padding: 9px 11px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-md);
  background: var(--surface-2);
  font-size: 11.5px;
  line-height: 1.5;
}
.axi-unfinished-title { color: var(--fg); font-weight: 600; }
.axi-unfinished-text { color: var(--dim); overflow-wrap: anywhere; }
.axi-unfinished-actions { display: flex; gap: 7px; justify-content: flex-end; }

@keyframes axi-pop {
  from { opacity: 0; transform: translateY(5px) scale(.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes axi-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .4; transform: scale(.78); }
}

@media (max-width: 720px) {
  .axi-panel { grid-template-columns: 1fr; gap: 16px; }
  .axi-hero { flex-direction: row; flex-wrap: wrap; align-items: center; }
  .axi-hero-pet { width: 72px; height: 72px; }
  .axi-hero-pet img { width: 56px; height: 56px; }
  .axi-hero h3, .axi-hero-lead, .axi-hero-status, .axi-hero-actions { flex-basis: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .axi-chat { animation: none; }
  .axi-dot.busy { animation: none; }
  .axi-send, .axi-chip, .axi-icon-btn { transition: none; }
}
`;

const axi = {
  host: null,
  chat: null,
  chatView: null,
  settingsView: null,
  settingsSlot: null,
  msgs: null,
  thread: null,
  welcome: null,
  input: null,
  inputHint: null,
  send: null,
  logsBtn: null,
  gear: null,
  closeBtn: null,
  avatarImg: null,
  activityEl: null,
  keyState: null,
  dot: null,
  avatars: [],
  settingsForm: null,
  panelRefresh: null,
  forms: new Set(),
  listeners: [],
  open: false,
  view: "chat",
  busy: false,
  stopping: false,
  stick: true,
  pending: "",
  stream: null,
  turn: "",
  confirm: null,
  queue: [],
  plan: [],
  context: null,
  unfinished: null,
  stats: null,
  trusted: [],
  showMemory: false,
  logsPanel: null,
  activity: "",
  note: "",
  reloadTimer: 0,
  error: "",
  errorDetail: "",
  messages: [],
  chats: [],
  chatId: "",
  settings: null,
  defaults: null,
  loaded: false,
  loading: null,
  loadError: "",
  models: null,
  modelsBase: "",
  positionFrame: 0,
  positionForce: false,
  placed: null,
  inline: false,
  screenObserver: null,
  uid: 0,
};

/* --------------------------------------------------------------- helpers */

const el = (tag, cls, text) => api.element(tag, cls, text);

function icon(id) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  const href = typeof window.materialIconHref === "function"
    ? window.materialIconHref(id) : "#" + id;
  use.setAttribute("href", href);
  if (href.indexOf("#m3-") === 0) {
    svg.classList.add("m3-icon");
    use.dataset.classicHref = "#" + id;
  }
  svg.appendChild(use);
  return svg;
}

function iconButton(id, label) {
  const button = el("button", "axi-icon-btn");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.appendChild(icon(id));
  return button;
}

function setText(node, text) {
  if (!node) return;
  const value = String(text == null ? "" : text);
  if (node.textContent !== value) node.textContent = value;
}

function tr(text) {
  const i18n = window.I18n;
  if (i18n && typeof i18n.translate === "function") {
    const translated = i18n.translate(text);
    if (translated) return translated;
  }
  return text;
}

function listen(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  axi.listeners.push([target, type, handler, options]);
}

function currentSettings() {
  return axi.settings || axi.defaults || AXI_FALLBACK;
}

function normalizeBase(value) {
  let text = String(value || "").trim();
  if (!text) return "";
  if (text.indexOf("://") === -1) {
    const host = text.split("/")[0].split(":")[0].toLowerCase();
    const local = host === "localhost" || host === "127.0.0.1"
      || host === "::1" || host === "0.0.0.0" || host.slice(-6) === ".local";
    text = (local ? "http://" : "https://") + text;
  }
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (!url.hostname) return "";
    const path = url.pathname.replace(/\/+$/, "");
    return url.protocol + "//" + url.host + path;
  } catch (err) {
    return "";
  }
}

function hostOf(value) {
  const base = normalizeBase(value);
  if (!base) return "";
  try {
    return new URL(base).host.toLowerCase();
  } catch (err) {
    return "";
  }
}

function isLocal(base) {
  try {
    const host = new URL(normalizeBase(base) || base).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1"
      || host === "0.0.0.0" || host.slice(-6) === ".local";
  } catch (err) {
    return false;
  }
}

function presetFor(base) {
  const target = normalizeBase(base);
  const found = AXI_PRESETS.find((preset) => preset.id !== "custom"
    && normalizeBase(preset.base) === target);
  return found ? found.id : "custom";
}

async function run(action, payload) {
  try {
    const result = await api.call(action, payload);
    return result && typeof result === "object" ? result : { ok: false };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

function errorText(code) {
  return AXI_ERRORS[code] || "Something went wrong. Try again.";
}

/* ------------------------------------------------------------- the chat */

function buildChat(host) {
  const chat = el("div", "axi-chat hidden");
  chat.setAttribute("role", "dialog");
  chat.setAttribute("aria-label", "Axi AI chat");
  chat.setAttribute("aria-hidden", "true");
  chat.dataset.tail = "left";

  const head = el("header", "axi-head");
  const avatar = el("span", "axi-avatar");
  const avatarImg = el("img", "axi-avatar-img");
  avatarImg.alt = "";
  avatarImg.draggable = false;
  avatar.appendChild(avatarImg);
  const who = el("div", "axi-who");
  const name = el("span", "axi-name", "Axi");
  const sub = el("span", "axi-sub");
  const dot = el("span", "axi-dot");
  const keyState = el("span", "axi-key-state", "Not set");
  const activityEl = el("span", "axi-activity-sub hidden");
  activityEl.setAttribute("aria-live", "polite");
  sub.append(dot, keyState, activityEl);
  who.append(name, sub);
  const logsBtn = iconButton("i-logs", tr("Logs"));
  const chatsBtn = iconButton("i-clock", tr("Chats"));
  const gear = iconButton("i-gear", "Settings");
  const closeBtn = iconButton("i-x", "Close");
  closeBtn.classList.add("axi-close");
  head.append(avatar, who, el("span", "spacer"), chatsBtn, logsBtn, gear,
    closeBtn);

  const body = el("div", "axi-body");
  const chatView = el("div", "axi-view-chat");
  const msgs = el("div", "axi-msgs");
  msgs.setAttribute("aria-live", "polite");

  const welcome = el("div", "axi-welcome");
  const welcomePet = el("div", "axi-welcome-pet");
  const welcomeImg = el("img");
  welcomeImg.alt = "";
  welcomeImg.draggable = false;
  welcomePet.appendChild(welcomeImg);
  const greeting = el("p", null,
    "Hi! I'm Axi. Ask about Minecraft or this launcher — I can also manage builds, install mods and write plugins.");
  const chips = el("div", "axi-chips");
  ["What builds do I have?", "Create a build for me",
    "How do I install a mod?", "Why is Java not found?"].forEach((question) => {
    const chip = el("button", "axi-chip", question);
    chip.type = "button";
    chip.addEventListener("click", () => {
      axi.input.value = chip.textContent;
      updateComposer();
      void sendMessage();
    });
    chips.appendChild(chip);
  });
  welcome.append(welcomePet, greeting, chips);

  const thread = el("div", "axi-thread");
  msgs.append(welcome, thread);

  const scrollBtn = el("button", "axi-scroll-btn hidden");
  scrollBtn.type = "button";
  scrollBtn.title = tr("Jump to the latest message");
  scrollBtn.setAttribute("aria-label", tr("Jump to the latest message"));
  scrollBtn.appendChild(icon("i-arrow-right"));
  scrollBtn.addEventListener("click", () => scrollToBottom(true));
  const msgsWrap = el("div", "axi-msgs-wrap");
  msgsWrap.append(msgs, scrollBtn);

  const dock = el("div", "axi-dock hidden");
  const planBox = el("div", "axi-plan hidden");
  const queueBox = el("div", "axi-queue hidden");
  const memoryBox = el("div", "axi-memory hidden");
  const ctxBar = el("div", "axi-ctxbar hidden");
  const ctxText = el("span", "axi-ctx-text");
  const ctxTrack = el("span", "axi-ctx-track");
  const ctxFill = el("span", "axi-ctx-fill");
  ctxTrack.appendChild(ctxFill);
  const statsEl = el("span", "axi-ctx-stats");
  const memoryBtn = el("button", "axi-ctx-btn hidden");
  memoryBtn.type = "button";
  memoryBtn.title = tr("Long-term memory");
  memoryBtn.appendChild(icon("i-spark"));
  memoryBtn.appendChild(el("span", null, tr("Memory")));
  memoryBtn.addEventListener("click", () => {
    axi.showMemory = !axi.showMemory;
    renderDock();
  });
  const compressBtn = el("button", "axi-ctx-btn");
  compressBtn.type = "button";
  compressBtn.title = tr("Compress older messages into a summary");
  compressBtn.appendChild(icon("i-archive"));
  compressBtn.appendChild(el("span", null, tr("Compress")));
  compressBtn.addEventListener("click", () => void compressContext());
  ctxBar.append(ctxText, ctxTrack, memoryBtn, compressBtn, statsEl);
  dock.append(planBox, queueBox, memoryBox, ctxBar);

  const composer = el("div", "axi-composer");
  const wrap = el("div", "axi-input-wrap");
  const input = el("textarea", "axi-input");
  input.rows = 1;
  input.spellcheck = false;
  input.setAttribute("aria-label", tr("Message Axi…"));
  const inputHint = el("span", "axi-input-hint", "Message Axi…");
  wrap.append(input, inputHint);
  const steerBtn = el("button", "axi-send axi-ghost-btn axi-steer-btn hidden");
  steerBtn.type = "button";
  steerBtn.title = tr("Steer the running turn with this message");
  steerBtn.setAttribute("aria-label", tr("Steer"));
  steerBtn.appendChild(icon("i-spark"));
  steerBtn.addEventListener("click", () => void steerMessage());
  const stopBtn = el("button", "axi-send axi-stop-btn hidden");
  stopBtn.type = "button";
  stopBtn.title = tr("Stop");
  stopBtn.setAttribute("aria-label", tr("Stop"));
  stopBtn.appendChild(icon("i-stop"));
  stopBtn.addEventListener("click", () => void stopTurn());
  const send = el("button", "axi-send");
  send.type = "button";
  send.title = "Send";
  send.setAttribute("aria-label", "Send");
  send.appendChild(icon("i-arrow-right"));
  composer.append(wrap, steerBtn, stopBtn, send);
  chatView.append(msgsWrap, dock, composer);

  const settingsView = el("div", "axi-view-settings hidden");
  const settingsSlot = el("div", "axi-settings");
  const settingsTop = el("div", "axi-settings-top");
  const back = el("button", "btn ghost sm");
  back.type = "button";
  back.appendChild(icon("i-arrow-left"));
  back.appendChild(el("span", null, tr("Back to chat")));
  const settingsTitle = el("span", "axi-settings-title", "Settings");
  settingsTop.append(back, settingsTitle);
  settingsSlot.appendChild(settingsTop);
  settingsView.appendChild(settingsSlot);

  const logsView = el("div", "axi-view-settings axi-view-logs hidden");
  const logsSlot = el("div", "axi-settings");
  const logsTop = el("div", "axi-settings-top");
  const logsBack = el("button", "btn ghost sm");
  logsBack.type = "button";
  logsBack.appendChild(icon("i-arrow-left"));
  logsBack.appendChild(el("span", null, tr("Back to chat")));
  const logsTitle = el("span", "axi-settings-title", tr("Logs"));
  logsTop.append(logsBack, logsTitle);
  logsSlot.appendChild(logsTop);
  logsView.appendChild(logsSlot);

  const historyView = el("div", "axi-view-settings axi-view-history hidden");
  const historySlot = el("div", "axi-settings");
  const historyTop = el("div", "axi-settings-top");
  const historyBack = el("button", "btn ghost sm");
  historyBack.type = "button";
  historyBack.appendChild(icon("i-arrow-left"));
  historyBack.appendChild(el("span", null, tr("Back to chat")));
  const historyTitle = el("span", "axi-settings-title", tr("Chats"));
  const newChatBtn = el("button", "btn ghost sm");
  newChatBtn.type = "button";
  newChatBtn.appendChild(icon("i-plus"));
  newChatBtn.appendChild(el("span", null, tr("New chat")));
  historyTop.append(historyBack, historyTitle, el("span", "spacer"),
    newChatBtn);
  const historyList = el("div", "axi-chats");
  historySlot.append(historyTop, historyList);
  historyView.appendChild(historySlot);

  body.append(chatView, settingsView, logsView, historyView);
  chat.append(head, body);
  host.appendChild(chat);

  axi.chat = chat;
  axi.chatView = chatView;
  axi.settingsView = settingsView;
  axi.settingsSlot = settingsSlot;
  axi.logsView = logsView;
  axi.logsSlot = logsSlot;
  axi.historyView = historyView;
  axi.historySlot = historySlot;
  axi.historyList = historyList;
  axi.newChatBtn = newChatBtn;
  axi.msgs = msgs;
  axi.msgsWrap = msgsWrap;
  axi.scrollBtn = scrollBtn;
  axi.dock = dock;
  axi.planBox = planBox;
  axi.queueBox = queueBox;
  axi.memoryBox = memoryBox;
  axi.ctxBar = ctxBar;
  axi.ctxText = ctxText;
  axi.ctxFill = ctxFill;
  axi.statsEl = statsEl;
  axi.memoryBtn = memoryBtn;
  axi.ctxBtn = compressBtn;
  msgs.addEventListener("scroll", () => {
    axi.stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 36;
    syncScrollButton();
  }, { passive: true });
  axi.thread = thread;
  axi.welcome = welcome;
  axi.input = input;
  axi.inputHint = inputHint;
  axi.send = send;
  axi.logsBtn = logsBtn;
  axi.chatsBtn = chatsBtn;
  axi.gear = gear;
  axi.closeBtn = closeBtn;
  axi.avatarImg = avatarImg;
  axi.activityEl = activityEl;
  axi.keyState = keyState;
  axi.dot = dot;
  axi.avatars = [avatarImg, welcomeImg];

  gear.addEventListener("click", () => {
    setView(axi.view === "settings" ? "chat" : "settings");
  });
  logsBtn.addEventListener("click", () => {
    setView(axi.view === "logs" ? "chat" : "logs");
  });
  chatsBtn.addEventListener("click", () => {
    setView(axi.view === "chats" ? "chat" : "chats");
  });
  back.addEventListener("click", () => setView("chat"));
  logsBack.addEventListener("click", () => setView("chat"));
  historyBack.addEventListener("click", () => setView("chat"));
  newChatBtn.addEventListener("click", () => void newChat());
  closeBtn.addEventListener("click", closeChat);
  send.addEventListener("click", () => void sendMessage());
  input.addEventListener("input", updateComposer);
  input.addEventListener("keydown", onComposerKey);

  paintAvatar();
  paintHeader();
  updateComposer();
}

function onComposerKey(event) {
  if (event.key !== "Enter" || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void sendMessage();
}

function paintAvatar() {
  const pet = document.getElementById("pet-img");
  const src = pet && pet.getAttribute("src") ? pet.getAttribute("src")
    : "axi.png";
  axi.avatars.forEach((img) => {
    if (img && img.getAttribute("src") !== src) img.setAttribute("src", src);
  });
}

function paintHeader() {
  const settings = axi.settings;
  let state = "Not set";
  let ready = false;
  if (settings) {
    ready = !!settings.has_key || isLocal(settings.base_url);
    state = ready ? "Key set" : "No key";
  }
  setText(axi.keyState, state);
  axi.dot.classList.toggle("ok", ready);
  if (axi.dot.title !== state) axi.dot.title = state;
}

/* The header line doubles as a live status: while a turn runs it names the
   current step instead of the key state, so the player sees that the model is
   thinking or working on a tool. */
function setActivity(text) {
  axi.activity = String(text || "");
  const busy = !!axi.activity;
  if (axi.activityEl) {
    setText(axi.activityEl, axi.activity);
    axi.activityEl.classList.toggle("hidden", !busy);
  }
  if (axi.keyState) axi.keyState.classList.toggle("hidden", busy);
  if (axi.dot) axi.dot.classList.toggle("busy", busy);
  /* Mirror the status next to the pending assistant message so tool steps are
     visible in the thread, not only in the header. The inline line yields to
     the answer once its text starts streaming. */
  const stream = axi.stream;
  if (stream && stream.status) {
    setText(stream.statusText, axi.activity);
    /* Once the turn starts listing tool steps the block is the status at the
       message itself, so the extra line would only repeat it. */
    const hasTools = !!(stream.tools && stream.tools.entries.length);
    const showInline = busy && !stream.text && !hasTools;
    stream.status.classList.toggle("hidden", !showInline);
  }
}

function updateComposer() {
  if (!axi.input || !axi.send) return;
  const has = !!axi.input.value.trim();
  const waiting = !!axi.confirm;
  const blocked = waiting || !!axi.reloadTimer;
  axi.send.disabled = blocked || !has;
  axi.send.title = axi.busy ? tr("Queue message") : "Send";
  if (axi.steerBtn) {
    axi.steerBtn.classList.toggle("hidden", !axi.busy);
    axi.steerBtn.disabled = blocked || !has || axi.stopping;
  }
  if (axi.stopBtn) {
    axi.stopBtn.classList.toggle("hidden", !axi.busy);
    axi.stopBtn.disabled = axi.stopping || blocked;
  }
  setText(axi.inputHint,
    waiting ? tr("Confirm or cancel the action above.") : tr("Message Axi…"));
  if (axi.busy && !waiting) setText(axi.inputHint, tr("Queue a message for Axi..."));
  axi.inputHint.classList.toggle("hidden", !waiting && !!axi.input.value);
  axi.input.style.height = "auto";
  if (axi.input.value) {
    /* The field grows with the text instead of scrolling inside itself. */
    axi.input.style.height = axi.input.scrollHeight + "px";
  } else {
    axi.input.style.height = "";
  }
}

function scrollToBottom(force) {
  if (!axi.msgs) return;
  if (!force && !axi.stick) return;
  axi.msgs.scrollTop = axi.msgs.scrollHeight;
  axi.stick = true;
  syncScrollButton();
}

function syncScrollButton() {
  const button = axi.scrollBtn;
  if (!button || !axi.msgs) return;
  button.classList.toggle("hidden", !!axi.stick);
}

/* ------------------------------------------------------------ agent dock */

function formatTokens(value) {
  const count = Number(value) || 0;
  if (count >= 1000) return (count / 1000).toFixed(count >= 10000 ? 0 : 1) + "k";
  return String(count);
}

function applyAgentState(result) {
  if (!result || typeof result !== "object") return;
  if (Array.isArray(result.queue)) axi.queue = result.queue;
  if (Array.isArray(result.plan)) axi.plan = result.plan;
  if (result.context && typeof result.context === "object") {
    axi.context = result.context;
    if (Array.isArray(result.context.plan)) axi.plan = result.context.plan;
    if (Array.isArray(result.context.queue)) axi.queue = result.context.queue;
  }
  if (result.stats && typeof result.stats === "object") axi.stats = result.stats;
  if (Array.isArray(result.trusted_tools)) axi.trusted = result.trusted_tools;
  if (Object.prototype.hasOwnProperty.call(result, "unfinished")) {
    axi.unfinished = result.unfinished && result.unfinished.text
      ? result.unfinished : null;
  }
  renderDock();
}

function renderDock() {
  if (!axi.dock) return;
  renderPlan();
  renderQueue();
  renderMemory();
  renderContext();
  const any = !!axi.plan.length || !!axi.queue.length
    || !!(axi.context && axi.context.memory && axi.context.memory.length)
    || !!axi.context || !!axi.stats;
  axi.dock.classList.toggle("hidden", !any);
}

function renderPlan() {
  const box = axi.planBox;
  if (!box) return;
  box.replaceChildren();
  const steps = Array.isArray(axi.plan) ? axi.plan : [];
  box.classList.toggle("hidden", !steps.length);
  if (!steps.length) return;
  const head = el("div", "axi-plan-head");
  head.appendChild(el("span", null, tr("Plan")));
  head.appendChild(el("span", "spacer"));
  if (!axi.busy) {
    const clear = iconButton("i-x", tr("Clear plan"));
    clear.addEventListener("click", () => void setPlan([]));
    head.appendChild(clear);
  }
  box.appendChild(head);
  steps.forEach((step) => {
    const row = el("div", "axi-plan-row");
    row.dataset.status = step.status || "pending";
    row.appendChild(el("span", "axi-plan-dot"));
    row.appendChild(el("span", "axi-plan-text", String(step.text || "")));
    box.appendChild(row);
  });
}

function renderQueue() {
  const box = axi.queueBox;
  if (!box) return;
  box.replaceChildren();
  const items = Array.isArray(axi.queue) ? axi.queue : [];
  box.classList.toggle("hidden", !items.length);
  if (!items.length) return;
  const head = el("div", "axi-queue-head");
  head.appendChild(el("span", null, tr("Queued") + ": " + items.length));
  head.appendChild(el("span", "spacer"));
  if (!axi.busy) {
    const clear = iconButton("i-x", tr("Clear queue"));
    clear.addEventListener("click", () => void clearQueue());
    head.appendChild(clear);
  }
  box.appendChild(head);
  items.forEach((item) => {
    const row = el("div", "axi-queue-item");
    const text = el("span", "axi-queue-text", String(item.text || ""));
    text.title = String(item.text || "");
    text.setAttribute("data-i18n-skip", "");
    row.appendChild(text);
    if (axi.busy) {
      const steer = iconButton("i-play", tr("Send now as a steering message"));
      steer.addEventListener("click", () => void steerQueued(item));
      row.appendChild(steer);
    } else {
      const sendNow = iconButton("i-arrow-right", tr("Send now"));
      sendNow.addEventListener("click", () => void sendQueuedNow(item));
      row.appendChild(sendNow);
    }
    const remove = iconButton("i-x", tr("Remove from queue"));
    remove.addEventListener("click", () => void removeQueued(item.id));
    row.appendChild(remove);
    box.appendChild(row);
  });
}

function renderMemory() {
  const box = axi.memoryBox;
  if (!box) return;
  box.replaceChildren();
  const items = (axi.context && Array.isArray(axi.context.memory))
    ? axi.context.memory : [];
  const show = axi.showMemory && items.length > 0;
  box.classList.toggle("hidden", !show);
  if (!show) return;
  const head = el("div", "axi-memory-head");
  head.appendChild(el("span", null, tr("Memory") + ": " + items.length));
  head.appendChild(el("span", "spacer"));
  const clear = iconButton("i-x", tr("Forget everything"));
  clear.addEventListener("click", () => void forgetMemory("*"));
  head.appendChild(clear);
  box.appendChild(head);
  items.forEach((item) => {
    const row = el("div", "axi-memory-item");
    const text = el("span", null, String(item));
    text.setAttribute("data-i18n-skip", "");
    row.appendChild(text);
    const remove = iconButton("i-x", tr("Forget this"));
    remove.addEventListener("click", () => void forgetMemory(String(item)));
    row.appendChild(remove);
    box.appendChild(row);
  });
}

function renderContext() {
  const bar = axi.ctxBar;
  if (!bar) return;
  const ctx = axi.context;
  if (!ctx && !axi.stats) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  const percent = ctx ? Math.max(0, Math.min(100, Number(ctx.percent) || 0)) : 0;
  const tokens = ctx ? Number(ctx.tokens_estimate) || 0 : 0;
  let text = tr("Context") + ": " + percent + "%";
  if (tokens) text += " · ~" + formatTokens(tokens) + " " + tr("tokens");
  if (ctx && ctx.summarized_messages) {
    text += " · " + tr("Compressed") + ": " + ctx.summarized_messages;
  }
  setText(axi.ctxText, text);
  if (axi.ctxFill) {
    axi.ctxFill.style.width = percent + "%";
    axi.ctxFill.classList.toggle("warn", percent >= 75 && percent < 92);
  }
  bar.classList.toggle("high", percent >= 92);
  if (axi.memoryBtn) {
    const count = ctx && Array.isArray(ctx.memory) ? ctx.memory.length : 0;
    axi.memoryBtn.classList.toggle("hidden", !count);
    setText(axi.memoryBtn.lastChild, tr("Memory") + " (" + count + ")");
  }
  if (axi.statsEl) {
    const stats = axi.stats;
    let statsText = "";
    if (axi.busy && stats) {
      const parts = [];
      if (stats.steps) parts.push(tr("Steps") + ": " + stats.steps);
      if (stats.tokens) parts.push(formatTokens(stats.tokens) + " " + tr("tokens"));
      if (stats.steer) parts.push(tr("Steering") + ": " + stats.steer);
      statsText = parts.join(" · ");
    }
    setText(axi.statsEl, statsText);
  }
}

async function setPlan(steps) {
  const result = await run("plan", { steps: steps || [] });
  if (result && result.ok) {
    if (Array.isArray(result.plan)) axi.plan = result.plan;
    renderDock();
  }
}

async function queueAdd(text) {
  const result = await run("queue", { op: "add", text });
  if (result && result.ok && Array.isArray(result.queue)) {
    axi.queue = result.queue;
    renderDock();
    return true;
  }
  if (result && result.code === "queue_full") {
    axi.note = "The queue is full (20 messages).";
    renderThread();
  }
  return false;
}

async function removeQueued(id) {
  const result = await run("queue", { op: "remove", id });
  if (result && result.ok && Array.isArray(result.queue)) {
    axi.queue = result.queue;
    renderDock();
  }
}

async function clearQueue() {
  const result = await run("queue", { op: "clear" });
  if (result && result.ok && Array.isArray(result.queue)) {
    axi.queue = result.queue;
    renderDock();
  }
}

async function steerQueued(item) {
  if (!item || !axi.busy) return;
  const result = await run("steer", { text: String(item.text || "") });
  if (result && result.ok) {
    await removeQueued(item.id);
    axi.note = "Steering: " + String(item.text || "").slice(0, 70);
    renderThread();
    return;
  }
  if (result && result.code === "no_turn") void maybeDrainQueue();
}

async function sendQueuedNow(item) {
  if (!item || axi.busy) return;
  await removeQueued(item.id);
  if (!axi.busy) void startTurn(String(item.text || ""));
}

async function forgetMemory(query) {
  const result = await run("memory", { op: "forget", query });
  if (result && result.ok && result.context) {
    axi.context = result.context;
    const memory = result.context.memory || [];
    if (!memory.length) axi.showMemory = false;
    renderDock();
  }
}

async function compressContext() {
  if (axi.busy || !axi.ctxBtn) return;
  axi.ctxBtn.disabled = true;
  setActivity(tr("Compressing:"));
  const result = await run("compress");
  if (axi.ctxBtn) axi.ctxBtn.disabled = false;
  setActivity("");
  if (result && result.ok) {
    if (result.context) axi.context = result.context;
    axi.note = result.compressed
      ? "Context compressed: " + result.compressed + " messages summarized."
      : "Nothing to compress yet.";
    renderDock();
    renderThread();
    return;
  }
  if (result && (result.code || result.error)) {
    axi.error = result.code || "unknown";
    axi.errorDetail = result.detail || result.error || "";
    renderThread();
  }
}

async function stopTurn() {
  if (!axi.busy || axi.stopping) return;
  axi.stopping = true;
  setActivity(tr("Stopping:"));
  updateComposer();
  const result = await run("stop");
  if (!result || !result.ok || !result.stopping) {
    axi.stopping = false;
    updateComposer();
  }
}

async function steerMessage() {
  if (!axi.busy || !axi.input) return;
  const text = axi.input.value.trim();
  if (!text) return;
  const result = await run("steer", { text });
  if (result && result.ok) {
    axi.input.value = "";
    updateComposer();
    axi.note = "Steering: " + text.slice(0, 70);
    renderThread();
    return;
  }
  if (result && result.code === "no_turn") {
    axi.input.value = "";
    updateComposer();
    await queueAdd(text);
  }
}

async function maybeDrainQueue() {
  if (axi.busy || axi.confirm || axi.reloadTimer || axi.stopping) return;
  const queue = Array.isArray(axi.queue) ? axi.queue : [];
  if (!queue.length) return;
  const next = queue[0];
  await removeQueued(next.id);
  if (axi.busy || axi.confirm || axi.reloadTimer || axi.stopping) return;
  void startTurn(String(next.text || ""));
}

function miniAvatar() {
  const img = el("img", "axi-mini");
  img.alt = "";
  img.draggable = false;
  img.setAttribute("src", axi.avatarImg.getAttribute("src") || "axi.png");
  return img;
}

/* ------------------------------------------------------------- tool steps */

/* Tool calls belong to the assistant message that follows them: a summary
   line opens into one row per call, and a row opens into the arguments plus
   the answer the tool gave. The same markup serves the live turn and the
   history replayed after it. */
function toolValueText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (err) {
    return String(value);
  }
}

function toolPhase(step) {
  if (!step) return "run";
  if (step.phase === "start") return "run";
  if (step.phase === "done") {
    if (step.ok === null) return "wait";
    return step.ok === false ? "error" : "ok";
  }
  return step.ok === false ? "error" : "ok";
}

function createToolsBlock() {
  const box = el("div", "axi-tools");
  const head = el("button", "axi-tools-head");
  head.type = "button";
  head.setAttribute("aria-expanded", "false");
  const dot = el("span", "axi-tools-dot");
  dot.setAttribute("data-state", "run");
  const title = el("span", "axi-tools-title", tr("Tools"));
  const count = el("span", "axi-tools-count");
  const tail = el("span", "axi-tools-tail");
  const chev = icon("i-chev");
  chev.classList.add("axi-tools-chev");
  head.append(dot, title, count, tail, chev);
  const list = el("div", "axi-tools-list");
  box.append(head, list);
  const block = { box, head, dot, count, tail, list, entries: [], open: false };
  head.addEventListener("click", () => {
    block.open = !block.open;
    box.classList.toggle("open", block.open);
    head.setAttribute("aria-expanded", block.open ? "true" : "false");
  });
  return block;
}

function refreshToolsBlock(block) {
  if (!block) return;
  const total = block.entries.length;
  setText(block.count, total ? String(total) : "");
  const running = block.entries.filter((entry) => entry.phase === "run");
  const failed = block.entries.some((entry) => entry.phase === "error");
  block.dot.setAttribute("data-state",
    running.length ? "run" : failed ? "error" : "ok");
  const last = running[running.length - 1]
    || block.entries[block.entries.length - 1];
  let tail = "";
  if (last) {
    tail = toolLabel(last.name);
    if (last.phase === "run") tail += "…";
    else if (last.phase === "wait") tail = tr("Waiting");
  }
  setText(block.tail, tail);
}

function isReasonStep(step) {
  return !!(step && (step.kind === "reasoning" || step.name === "reasoning"));
}

function toolHasDetails(entry) {
  if (entry.kind === "reasoning") return !!String(entry.text || "").trim();
  const args = entry.args && typeof entry.args === "object" ? entry.args : {};
  return Object.keys(args).length > 0 || !!String(entry.text || "");
}

function syncToolHead(entry) {
  const has = toolHasDetails(entry);
  entry.hasDetails = has;
  if (!has && entry.open) {
    entry.open = false;
    entry.item.classList.remove("open");
  }
  entry.head.disabled = !has;
  entry.head.classList.toggle("no-details", !has);
  entry.head.setAttribute("aria-expanded",
    has && entry.open ? "true" : "false");
  if (entry.chev) entry.chev.style.display = has ? "" : "none";
}

function renderToolDetail(entry) {
  if (entry.kind === "reasoning") {
    if (entry.thought) entry.thought.textContent = String(entry.text || "");
    return;
  }
  const box = entry.detail;
  box.replaceChildren();
  const args = entry.args && typeof entry.args === "object" ? entry.args : {};
  const argsText = Object.keys(args).length ? toolValueText(args) : "";
  const resultText = String(entry.text || "");
  if (argsText) {
    box.appendChild(el("div", "axi-tool-label", tr("Arguments")));
    box.appendChild(el("pre", "axi-tool-pre", argsText));
  }
  if (resultText) {
    box.appendChild(el("div", "axi-tool-label", tr("Result")));
    box.appendChild(el("div", "axi-tool-result", resultText));
  }
}

function updateToolEntry(entry) {
  entry.item.setAttribute("data-state", entry.phase);
  if (entry.kind === "reasoning") {
    setText(entry.stateEl, "");
    const line = (String(entry.text || "").trim().split("\n")
      .find((part) => part.trim()) || "").trim();
    const note = line.length > 90 ? line.slice(0, 90) + "…" : line;
    setText(entry.note, note);
    entry.note.title = "";
  } else {
    setText(entry.stateEl,
      entry.phase === "run" ? tr("Running…")
        : entry.phase === "error" ? tr("Failed")
          : entry.phase === "wait" ? tr("Waiting") : tr("Done"));
    let note = entry.text ? entry.text.split("\n")[0] : "";
    if (note.length > 90) note = note.slice(0, 90) + "…";
    setText(entry.note, note);
    entry.note.title = entry.text;
  }
  renderToolDetail(entry);
  syncToolHead(entry);
  if (entry.kind === "reasoning" && entry.thought && entry.phase === "run"
      && entry.open && entry.thoughtStick) {
    entry.thought.scrollTop = entry.thought.scrollHeight;
  }
}

function applyToolStep(entry, step) {
  if (entry.kind === "reasoning") {
    entry.text = String((step && step.text) || "");
    entry.phase = step && step.phase === "start" ? "run" : "ok";
  } else {
    entry.phase = toolPhase(step);
    entry.args = step && step.args && typeof step.args === "object"
      ? step.args : {};
    entry.text = String((step && step.text) || "");
  }
  updateToolEntry(entry);
}

function scheduleEntryPaint(entry) {
  if (!entry || entry.paintFrame) return;
  entry.paintFrame = requestAnimationFrame(() => {
    entry.paintFrame = 0;
    updateToolEntry(entry);
    scrollToBottom();
  });
}

function addToolStep(block, step) {
  const reason = isReasonStep(step);
  const item = el("div", "axi-tool");
  if (reason) {
    item.dataset.kind = "reason";
    item.classList.add("axi-tool-reason");
  }
  const head = el("button", "axi-tool-head");
  head.type = "button";
  head.setAttribute("aria-expanded", "false");
  const dot = el("span", "axi-tool-dot");
  const name = el("span", "axi-tool-name",
    reason ? tr("Reasoning") : toolLabel(step && step.name));
  const note = el("span", "axi-tool-note");
  const state = el("span", "axi-tool-state");
  const chev = icon("i-chev");
  chev.classList.add("axi-tool-chev");
  head.append(dot, name, note, state, chev);
  const detail = el("div", "axi-tool-detail");
  let thought = null;
  if (reason) {
    thought = el("div", "axi-tool-thought");
    detail.appendChild(thought);
  }
  item.append(head, detail);
  const entry = {
    kind: reason ? "reasoning" : "tool",
    name: reason ? "reasoning" : (step && step.name),
    phase: "run", args: {}, text: "",
    item, head, note, stateEl: state, detail, chev, thought,
    open: false, hasDetails: false, thoughtStick: true, paintFrame: 0,
  };
  if (thought) {
    thought.addEventListener("scroll", () => {
      entry.thoughtStick = thought.scrollHeight - thought.scrollTop
        - thought.clientHeight < 24;
    }, { passive: true });
  }
  head.addEventListener("click", () => {
    if (!entry.hasDetails) return;
    entry.open = !entry.open;
    item.classList.toggle("open", entry.open);
    head.setAttribute("aria-expanded", entry.open ? "true" : "false");
    if (entry.open && thought) {
      if (entry.phase === "run") {
        entry.thoughtStick = true;
        thought.scrollTop = thought.scrollHeight;
      } else {
        thought.scrollTop = 0;
        entry.thoughtStick = true;
      }
    }
  });
  block.list.appendChild(item);
  block.entries.push(entry);
  applyToolStep(entry, step);
  refreshToolsBlock(block);
  return entry;
}

function toolsBlock(steps) {
  const block = createToolsBlock();
  (steps || []).forEach((step) => addToolStep(block, step));
  refreshToolsBlock(block);
  return block;
}

function appendStepsRow(steps) {
  if (!steps || !steps.length) return;
  const row = el("div", "axi-msg axi-msg-assistant");
  row.appendChild(miniAvatar());
  const bubble = el("div", "axi-bubble");
  bubble.appendChild(toolsBlock(steps).box);
  row.appendChild(bubble);
  axi.thread.appendChild(row);
}

/* --------------------------------------------------------------- reasoning */

/* Reasoning arrives as steps in the same list as tool calls: each model step
   gets its own row with the thoughts it produced, so separate steps never
   glue together. Older chats kept one combined reasoning string; appendMessage
   turns it into one reasoning row at the top of their tools list. */

/* The next steps the model offered: one click sends that reply as it is. */
function replyChips(choices) {
  const chips = el("div", "axi-chips axi-replies");
  choices.forEach((choice) => {
    const chip = el("button", "axi-chip", String(choice));
    chip.type = "button";
    chip.addEventListener("click", () => {
      if (axi.busy || axi.confirm || axi.reloadTimer) return;
      axi.input.value = String(choice);
      updateComposer();
      void sendMessage();
    });
    chips.appendChild(chip);
  });
  return chips;
}

function appendMessage(role, text, pending, steps, choices, reasoning) {
  const row = el("div", "axi-msg axi-msg-" + role);
  if (pending) row.classList.add("pending");
  if (role === "assistant") row.appendChild(miniAvatar());
  const bubble = el("div", "axi-bubble");
  const body = el("div", "axi-text");
  body.setAttribute("data-i18n-skip", "");
  renderRich(body, text);
  if (role === "assistant") {
    const own = Array.isArray(steps) ? steps.slice() : [];
    if (reasoning && !own.some(isReasonStep)) {
      own.unshift({
        kind: "reasoning", name: "reasoning", ok: true,
        text: String(reasoning),
      });
    }
    if (own.length) bubble.appendChild(toolsBlock(own).box);
  }
  bubble.appendChild(body);
  row.appendChild(bubble);
  axi.thread.appendChild(row);
  if (role === "assistant" && choices && choices.length) {
    axi.thread.appendChild(replyChips(choices));
  }
}

function appendError() {
  if (!axi.error) return;
  const row = el("div", "axi-msg axi-msg-assistant axi-msg-error");
  row.appendChild(miniAvatar());
  const bubble = el("div", "axi-bubble");
  const text = el("div", "axi-text", errorText(axi.error));
  if (axi.errorDetail) text.title = axi.errorDetail;
  bubble.appendChild(text);
  row.appendChild(bubble);
  axi.thread.appendChild(row);
}

function toolLabel(name) {
  return tr(AXI_TOOL_LABELS[name] || String(name || "Tool"));
}

/* ---------------------------------------------------------- live stream */

/* The backend emits plugin events while the answer is still being produced:
   text deltas, the model's reasoning and one step per tool call. The thread
   shows the calls in a small block at the assistant message, and the answer
   text grows under it. */
function beginStream(turn) {
  const row = el("div", "axi-msg axi-msg-assistant");
  row.appendChild(miniAvatar());
  const bubble = el("div", "axi-bubble");
  const status = el("div", "axi-stream-status");
  const statusDot = el("span", "axi-stream-status-dot");
  const statusText = el("span", "axi-stream-status-text");
  status.append(statusDot, statusText);
  const body = el("div", "axi-text");
  body.setAttribute("data-i18n-skip", "");
  bubble.append(status, body);
  row.appendChild(bubble);

  const stream = {
    turn: String(turn || ""),
    row,
    bubble,
    body,
    status,
    statusText,
    text: "",
    steps: new Map(),
    tools: null,
    paintFrame: 0,
  };

  axi.stream = stream;
  if (axi.thread) axi.thread.appendChild(row);
  setActivity(tr("Thinking…"));
}

function ensureStreamTools(stream) {
  if (!stream.tools) {
    stream.tools = createToolsBlock();
    stream.bubble.insertBefore(stream.tools.box, stream.body);
  }
  return stream.tools;
}

function finishLiveReasoning(block, keep) {
  if (!block) return;
  block.entries.forEach((entry) => {
    if (entry.kind === "reasoning" && entry.phase === "run"
        && entry !== keep) {
      entry.phase = "ok";
      entry.item.setAttribute("data-state", "ok");
    }
  });
}

/* Each reasoning step streams into its own row in the tools list. Pieces of
   the same step append to the same row; a new step id starts a new row. */
function streamThought(piece, id) {
  const stream = axi.stream;
  if (!stream || !piece) return;
  const tools = ensureStreamTools(stream);
  const key = "reason:" + String(id || "current");
  let entry = stream.steps.get(key);
  if (!entry) {
    finishLiveReasoning(tools, null);
    entry = addToolStep(tools, {
      kind: "reasoning", name: "reasoning", text: "", phase: "start",
    });
    stream.steps.set(key, entry);
  }
  entry.text += String(piece);
  scheduleEntryPaint(entry);
  scrollToBottom();
  setActivity(tr("Thinking…"));
}

/* The choices fence is plumbing: keep it out of the streamed answer so it does
   not flash before the finished message is rebuilt from history. */
function streamVisibleText(text) {
  const value = String(text || "");
  const at = value.toLowerCase().indexOf("```choices");
  if (at >= 0) return value.slice(0, at);
  return value.replace(/```(?:c(?:h(?:o(?:i(?:c(?:e(?:s)?)?)?)?)?)?)?$/i, "");
}

function scheduleStreamPaint() {
  const stream = axi.stream;
  if (!stream || stream.paintFrame) return;
  stream.paintFrame = requestAnimationFrame(() => {
    if (axi.stream !== stream) return;
    stream.paintFrame = 0;
    stream.body.replaceChildren();
    renderRich(stream.body, streamVisibleText(stream.text));
    scrollToBottom();
  });
}

function streamDelta(piece) {
  const stream = axi.stream;
  if (!stream || !piece) return;
  const first = !stream.text;
  stream.text += String(piece);
  stream.row.classList.remove("hidden");
  if (first) {
    finishLiveReasoning(stream.tools, null);
    setActivity(tr("Writing…"));
  }
  scheduleStreamPaint();
}

/* Each tool call is drawn in the message: the first one opens the block, then
   the same rows are updated when the tool answers. */
function streamStep(data) {
  const stream = axi.stream;
  if (!stream) return;
  const name = String((data && data.name) || "");
  const tools = ensureStreamTools(stream);
  if (!data || data.phase === "start") {
    finishLiveReasoning(tools, null);
    if (data && data.id && name) {
      stream.steps.set(String(data.id), addToolStep(tools, {
        id: data.id, name, args: data.args, phase: "start",
      }));
    }
    refreshToolsBlock(tools);
    scrollToBottom();
    if (name) setActivity(toolLabel(name) + "…");
    return;
  }
  setActivity(tr("Thinking…"));
  if (!data || !data.id) return;
  const entry = stream.steps.get(String(data.id));
  if (!entry) return;
  applyToolStep(entry, data);
  refreshToolsBlock(tools);
  scrollToBottom();
}

function finishStream() {
  const stream = axi.stream;
  axi.stream = null;
  setActivity("");
  if (!stream) return;
  if (stream.paintFrame) cancelAnimationFrame(stream.paintFrame);
  stream.paintFrame = 0;
  if (stream.tools) {
    stream.tools.entries.forEach((entry) => {
      if (entry.paintFrame) cancelAnimationFrame(entry.paintFrame);
      entry.paintFrame = 0;
    });
  }
  stream.row.remove();
}

function clearStream() {
  if (axi.stream) finishStream();
  axi.turn = "";
}

function onAxiEvent(event, data) {
  if (event !== "axi" || !data || typeof data !== "object") return;
  const stream = axi.stream;
  if (!stream || String(data.turn || "") !== stream.turn) return;
  if (data.kind === "delta") {
    streamDelta(data.text);
  } else if (data.kind === "step") {
    streamStep(data);
  } else if (data.kind === "thought") {
    streamThought(data.text, data.id);
  } else if (data.kind === "status") {
    const raw = String(data.text || "");
    const key = raw.replace(/:$/, "");
    setActivity(AXI_TOOL_LABELS[key] ? toolLabel(key) + ":" : tr(raw));
  } else if (data.kind === "stats") {
    axi.stats = {
      steps: Number(data.steps) || 0,
      tokens: Number(data.tokens) || 0,
      elapsed: Number(data.elapsed) || 0,
    };
    renderContext();
  } else if (data.kind === "plan") {
    if (Array.isArray(data.steps)) {
      axi.plan = data.steps;
      renderDock();
    }
  } else if (data.kind === "steered") {
    const texts = Array.isArray(data.texts) ? data.texts : [];
    if (texts.length) {
      axi.note = "Steering: "
        + String(texts[texts.length - 1]).slice(0, 70);
      renderThread();
    }
  }
}

function confirmQuestion(call) {
  const name = String((call && call.name) || "");
  const args = call && call.args && typeof call.args === "object"
    ? call.args : {};
  const value = name === "delete_profile"
    ? args.profile
    : (args.world || args.filename || args.path || args.account || args.name
      || args.id || args.profile);
  const template = AXI_CONFIRM_TEXT[name];
  if (template) {
    return tr(template).replace("{name}", String(value || toolLabel(name)));
  }
  return tr("Run «{name}»?").replace("{name}", toolLabel(name));
}

function appendConfirm(confirm) {
  const calls = Array.isArray(confirm.calls) ? confirm.calls : [];
  const row = el("div", "axi-msg axi-msg-assistant");
  row.appendChild(miniAvatar());
  const card = el("div", "axi-confirm");
  card.setAttribute("data-i18n-skip", "");
  card.appendChild(el("div", "axi-confirm-title",
    tr("Axi needs your permission")));
  calls.forEach((call) => {
    card.appendChild(el("p", "axi-confirm-note", confirmQuestion(call)));
  });
  const actions = el("div", "axi-confirm-actions");
  const cancel = el("button", "btn ghost sm", tr("Cancel"));
  cancel.type = "button";
  const danger = calls.some((call) => call && AXI_CONFIRM_DANGER.has(call.name));
  const allow = el("button", danger ? "btn danger sm" : "btn primary sm",
    tr("Allow"));
  allow.type = "button";
  cancel.addEventListener("click", () => void resolveConfirm(false));
  allow.addEventListener("click", () => void resolveConfirm(true));
  const always = el("button", "btn ghost sm", tr("Always allow"));
  always.type = "button";
  always.title = tr("Do not ask again for this tool");
  always.addEventListener("click",
    () => void resolveConfirm(true, { trust: true }));
  actions.append(cancel, always, allow);
  card.appendChild(actions);
  row.appendChild(card);
  axi.thread.appendChild(row);
}

function renderThread() {
  if (!axi.thread) return;
  axi.thread.replaceChildren();
  /* Tool calls travel either as their own entries (a turn that stopped on a
     confirmation or an error) or inside the assistant message that follows
     them. Both end up in the same block above that answer. */
  let steps = [];
  /* Only the newest answer keeps its suggestion buttons: older ones would
     clutter the thread and send stale replies. */
  let lastAnswer = -1;
  axi.messages.forEach((message, index) => {
    if (message && message.role === "assistant"
        && typeof message.text === "string" && message.text) {
      lastAnswer = index;
    }
  });
  axi.messages.forEach((message, index) => {
    if (!message || typeof message !== "object") return;
    if (message.role === "tool") {
      steps.push(message);
      return;
    }
    if (message.role !== "user" && message.role !== "assistant") return;
    if (typeof message.text !== "string" || !message.text) return;
    if (message.role === "user") {
      appendStepsRow(steps);
      steps = [];
      appendMessage("user", message.text);
      return;
    }
    const own = steps.concat(Array.isArray(message.steps)
      ? message.steps : []);
    steps = [];
    const choices = !axi.busy && !axi.confirm && !axi.reloadTimer
      && index === lastAnswer && Array.isArray(message.choices)
      ? message.choices : [];
    appendMessage("assistant", message.text, false, own, choices,
      message.reasoning);
  });
  if (axi.pending) appendMessage("user", axi.pending, true);
  appendStepsRow(steps);
  if (axi.unfinished && !axi.busy && !axi.confirm) appendUnfinished();
  if (axi.confirm) appendConfirm(axi.confirm);
  if (axi.stream) {
    axi.thread.appendChild(axi.stream.row);
  }
  if (axi.note) axi.thread.appendChild(el("div", "axi-step-note", tr(axi.note)));
  appendError();
  axi.welcome.classList.toggle("hidden",
    !!(axi.messages.length || axi.pending || axi.busy || axi.confirm
      || axi.stream || axi.unfinished));
  renderDock();
  scrollToBottom(true);
  schedulePosition();
}

/* An unfinished turn is kept on disk; after a restart or a crash the player
   can continue it from the same messages and tool steps. */
function appendUnfinished() {
  const snap = axi.unfinished;
  const card = el("div", "axi-unfinished");
  card.setAttribute("data-i18n-skip", "");
  card.appendChild(el("div", "axi-unfinished-title",
    tr("An unfinished turn was restored")));
  const text = el("div", "axi-unfinished-text",
    String(snap.text || "").slice(0, 300));
  card.appendChild(text);
  const actions = el("div", "axi-unfinished-actions");
  const dismiss = el("button", "btn ghost sm", tr("Discard"));
  dismiss.type = "button";
  dismiss.addEventListener("click", () => void discardUnfinished());
  const resume = el("button", "btn primary sm", tr("Continue"));
  resume.type = "button";
  resume.disabled = !!axi.reloadTimer;
  resume.addEventListener("click", () => void restoreTurn());
  actions.append(dismiss, resume);
  card.appendChild(actions);
  axi.thread.appendChild(card);
}

/* Text from the model is untrusted; build nodes instead of HTML. A tiny bit
   of markdown (fences, inline code, bold, italic) is enough for answers about
   Minecraft. */
function renderRich(target, text) {
  const source = String(text == null ? "" : text);
  const parts = source.split("```");
  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      let code = part;
      const newline = code.indexOf("\n");
      if (newline >= 0) {
        const head = code.slice(0, newline).trim();
        if (/^[a-z0-9+#._-]{0,20}$/i.test(head)) code = code.slice(newline + 1);
      }
      const block = el("pre", "axi-code");
      block.appendChild(el("code", null, code.replace(/\n$/, "")));
      target.appendChild(block);
      return;
    }
    if (part) target.appendChild(inlineMarkdown(part));
  });
}

function inlineMarkdown(text) {
  const fragment = document.createDocumentFragment();
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match.index > last) {
      fragment.appendChild(document.createTextNode(text.slice(last, match.index)));
    }
    const token = match[0];
    if (token.slice(0, 2) === "**") {
      fragment.appendChild(el("strong", null, token.slice(2, -2)));
    } else if (token.charAt(0) === "`") {
      fragment.appendChild(el("code", "axi-inline-code", token.slice(1, -1)));
    } else {
      fragment.appendChild(el("em", null, token.slice(1, -1)));
    }
    last = match.index + token.length;
  }
  if (last < text.length) {
    fragment.appendChild(document.createTextNode(text.slice(last)));
  }
  return fragment;
}

async function sendMessage() {
  if (axi.confirm || axi.reloadTimer || !axi.input) return;
  const text = axi.input.value.trim();
  if (!text) {
    axi.input.focus();
    return;
  }
  if (axi.busy) {
    /* While a turn runs the message joins the queue; the next turn starts
       automatically when this one ends. */
    axi.input.value = "";
    updateComposer();
    await queueAdd(text);
    return;
  }
  await startTurn(text);
}

async function startTurn(text) {
  if (!text) return;
  if (axi.busy) {
    await queueAdd(text);
    return;
  }
  if (axi.confirm || axi.reloadTimer) return;
  if (!axi.loaded && !axi.settings) {
    const loaded = await loadState();
    if (!loaded) {
      axi.error = "unknown";
      axi.errorDetail = axi.loadError;
      renderThread();
      return;
    }
  }
  axi.error = "";
  axi.errorDetail = "";
  axi.note = "";
  axi.stopping = false;
  axi.pending = text;
  axi.busy = true;
  axi.input.value = "";
  axi.stats = { steps: 0, tokens: 0, elapsed: 0 };
  clearStream();
  axi.turn = newTurn();
  beginStream(axi.turn);
  updateComposer();
  renderThread();
  const result = await run("chat", {
    text, stream: true, turn: axi.turn,
  });
  finishStream();
  applyResult(result, text);
  updateComposer();
  renderThread();
  paintHeader();
  if (!axi.busy) void maybeDrainQueue();
}

function newTurn() {
  return "t" + Date.now().toString(36) + "-"
    + Math.random().toString(36).slice(2, 9);
}

/* The model paused on a destructive call. The backend holds the turn, so this
   only has to send the answer and draw whatever comes back. */
async function resolveConfirm(approve, options) {
  if (!axi.confirm || axi.busy) return;
  const token = axi.confirm.token;
  const text = axi.pending;
  const trust = !!(options && options.trust);
  axi.confirm = null;
  axi.busy = true;
  axi.stopping = false;
  axi.note = "";
  axi.error = "";
  axi.errorDetail = "";
  axi.stats = { steps: 0, tokens: 0, elapsed: 0 };
  clearStream();
  axi.turn = newTurn();
  beginStream(axi.turn);
  updateComposer();
  renderThread();
  const result = await run("chat", {
    confirm: token, approve: !!approve, trust, stream: true, turn: axi.turn,
  });
  finishStream();
  applyResult(result, text);
  updateComposer();
  renderThread();
  paintHeader();
  if (!axi.busy) void maybeDrainQueue();
}

async function restoreTurn() {
  if (axi.busy || !axi.unfinished || axi.confirm) return;
  const text = String(axi.unfinished.text || "");
  axi.unfinished = null;
  axi.error = "";
  axi.errorDetail = "";
  axi.note = "";
  axi.stopping = false;
  axi.pending = text;
  axi.busy = true;
  axi.stats = { steps: 0, tokens: 0, elapsed: 0 };
  clearStream();
  axi.turn = newTurn();
  beginStream(axi.turn);
  updateComposer();
  renderThread();
  const result = await run("restore_turn", { stream: true, turn: axi.turn });
  finishStream();
  applyResult(result, text);
  updateComposer();
  renderThread();
  paintHeader();
  if (!axi.busy) void maybeDrainQueue();
}

async function discardUnfinished() {
  const result = await run("discard_turn");
  if (result && result.ok) {
    applyAgentState(result);
    renderThread();
  }
}

function applyResult(result, pendingText) {
  axi.busy = false;
  axi.stopping = false;
  clearStream();
  if (axi.logsPanel) void axi.logsPanel.refresh();
  if (result && result.ok) {
    if (Array.isArray(result.messages)) axi.messages = result.messages;
    if (Array.isArray(result.chats)) axi.chats = result.chats;
    if (result.chat) axi.chatId = result.chat;
    applyAgentState(result);
    const next = result.confirm;
    axi.confirm = next && next.token ? next : null;
    // A new question keeps the player's words visible above the card.
    axi.pending = axi.confirm ? (pendingText || "") : "";
    if (result.stopped) axi.note = "Turn stopped.";
    if (axi.confirm) {
      requestAnimationFrame(() => scrollToBottom(true));
    } else if (result.plugins_changed) {
      schedulePluginsReload();
    }
    return;
  }
  axi.confirm = null;
  axi.pending = "";
  const kept = !!(result && Array.isArray(result.messages));
  if (kept) axi.messages = result.messages;
  applyAgentState(result);
  axi.error = (result && result.code) || "unknown";
  axi.errorDetail = (result && (result.detail || result.error)) || "";
  /* When the turn failed before it left the page (no key, no model) the
     words are not stored yet, so hand them back to the composer. */
  if (pendingText && !kept && !axi.input.value) axi.input.value = pendingText;
}

/* create_plugin only writes files. Reloading the plugin list rebuilds every
   plugin UI, this chat included, so the note explains why the card closes. */
function schedulePluginsReload() {
  if (axi.reloadTimer) return;
  axi.note = "Reloading the launcher plugins…";
  axi.reloadTimer = setTimeout(() => {
    axi.reloadTimer = 0;
    const refresh = window.refreshPlugins;
    closeChat();
    if (typeof refresh === "function") {
      void refresh(true);
    } else if (api.launcher) {
      void api.launcher("plugins_reload");
    }
  }, 1800);
}

/* ------------------------------------------------------------- lifecycle */

function openChat() {
  if (!axi.chat || axi.open) return;
  axi.open = true;
  axi.placed = null;
  setView("chat");
  axi.chat.classList.remove("hidden");
  axi.chat.setAttribute("aria-hidden", "false");
  paintAvatar();
  paintHeader();
  setActivity("");
  renderThread();
  if (axi.inline) {
    /* The chat is a page of its own now, so opening it means visiting that
       page; no floating card and no companion hop. */
    if (typeof window.setScreen === "function") window.setScreen("axi");
    void loadState().then(() => {
      paintHeader();
      renderThread();
    });
    requestAnimationFrame(() => {
      if (axi.open && axi.view === "chat") {
        axi.input.focus({ preventScroll: true });
      }
    });
    return;
  }
  positionChat(true);
  void loadState().then(() => {
    paintHeader();
    renderThread();
  });
  schedulePosition();
  requestAnimationFrame(() => {
    if (axi.open && axi.view === "chat") axi.input.focus({ preventScroll: true });
  });
}

function closeChat(options) {
  if (!axi.chat || !axi.open) return;
  axi.open = false;
  axi.placed = null;
  setActivity("");
  axi.chat.classList.add("hidden");
  axi.chat.setAttribute("aria-hidden", "true");
  if (axi.chat.contains(document.activeElement)) {
    try { document.activeElement.blur(); } catch (err) { /* noop */ }
  }
  if (axi.inline && !(options && options.keepScreen)
      && typeof window.setScreen === "function") {
    /* Closing from inside the page leaves an empty assistant screen behind,
       so step back Home. Navigating between tabs keeps its own screen. */
    const section = document.getElementById("screen-axi");
    if (section && section.classList.contains("active")) {
      window.setScreen("home");
    }
  }
}

function setView(view) {
  axi.view = view === "settings" || view === "logs" || view === "chats"
    ? view : "chat";
  if (!axi.chat) return;
  axi.chatView.classList.toggle("hidden", axi.view !== "chat");
  axi.settingsView.classList.toggle("hidden", axi.view !== "settings");
  axi.logsView.classList.toggle("hidden", axi.view !== "logs");
  axi.historyView.classList.toggle("hidden", axi.view !== "chats");
  axi.gear.classList.toggle("on", axi.view === "settings");
  axi.logsBtn.classList.toggle("on", axi.view === "logs");
  if (axi.chatsBtn) axi.chatsBtn.classList.toggle("on", axi.view === "chats");
  if (axi.view === "settings") {
    ensureSettingsForm();
  } else if (axi.view === "logs") {
    ensureLogsView();
  } else if (axi.view === "chats") {
    void refreshChats();
  } else if (axi.open) {
    requestAnimationFrame(() => {
      if (axi.open && axi.view === "chat") {
        axi.input.focus({ preventScroll: true });
      }
    });
  }
  schedulePosition();
}

function ensureSettingsForm() {
  if (!axi.settingsForm) {
    const form = createSettingsForm();
    axi.settingsSlot.appendChild(form.node);
    axi.settingsForm = form;
    form.syncFromSettings();
  } else {
    axi.settingsForm.syncKey();
  }
  schedulePosition();
}

/* The log view lives in its own page behind the header button: it is created
   the first time the button is pressed and reloaded on every visit. */
function ensureLogsView() {
  if (!axi.logsPanel) {
    axi.logsPanel = createLogView({ title: false });
    axi.logsSlot.appendChild(axi.logsPanel.node);
  }
  if (axi.logsPanel) void axi.logsPanel.refresh();
  schedulePosition();
}

function schedulePosition(force) {
  if (axi.inline) return;
  if (force) axi.positionForce = true;
  if (axi.positionFrame) return;
  axi.positionFrame = requestAnimationFrame(() => {
    axi.positionFrame = 0;
    const hard = !!axi.positionForce;
    axi.positionForce = false;
    positionChat(hard);
  });
}

/* Where the companion normally rests. The pet itself may be sitting on the
   card while the chat is open, so measuring the perch keeps the anchor stable
   and the card still while answers stream in. */
function chatAnchorRect() {
  try {
    if (typeof petPerchRect === "function" && typeof petSpot === "string") {
      const rect = petPerchRect(petSpot);
      if (rect && Number.isFinite(rect.left)) {
        /* The top bar perch only carries its edges, the docks are DOMRects. */
        const width = rect.width || rect.right - rect.left;
        const height = rect.height || rect.bottom - rect.top;
        if (width > 0 && height > 0) {
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width,
            height,
          };
        }
      }
    }
  } catch (err) { /* the launcher pet may be unavailable */ }
  const topbar = document.querySelector(".topbar");
  if (topbar) return topbar.getBoundingClientRect();
  return null;
}

function positionChat(force) {
  if (!axi.open || !axi.chat || axi.inline) return;
  const margin = 12;
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const width = Math.min(372, window.innerWidth - margin * 2);
  axi.chat.style.width = width + "px";
  const maxHeight = Math.max(240,
    Math.min(600, window.innerHeight - margin * 2));
  axi.chat.style.maxHeight = maxHeight + "px";

  let left;
  let top;
  let tail = "right";
  let axis = 26;
  if (!force && axi.placed) {
    /* Once the card is placed it stays put; only the reader scrolls. */
    left = axi.placed.left;
    top = axi.placed.top;
    tail = axi.placed.tail;
    axis = axi.placed.axis;
  } else {
    const rect = chatAnchorRect();
    const height = Math.min(axi.chat.offsetHeight || 420, maxHeight);
    left = window.innerWidth - width - margin;
    top = margin;
    let centerX = null;
    /* The companion lives in the top bar or at the bottom of the main menu,
       so the card usually sits below or above its perch. Side placement is
       the fallback for a perch that was dragged somewhere in between. */
    if (rect && rect.width && rect.height) {
      centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const below = window.innerHeight - rect.bottom - margin * 2;
      const above = rect.top - margin * 2;
      const room = Math.min(360, Math.max(280, height));
      if (below >= room && centerY < window.innerHeight * 0.6) {
        tail = "up";
        top = rect.bottom + 10;
        left = centerX - width * 0.3;
      } else if (above >= room && centerY > window.innerHeight * 0.4) {
        tail = "down";
        top = rect.top - 10 - height;
        left = centerX - width * 0.3;
      } else if (rect.right + 10 + width <= window.innerWidth - margin) {
        tail = "left";
        left = rect.right + 10;
        top = centerY - height * 0.35;
        axis = clamp(centerY - top, 20, height - 20);
      } else if (rect.left - 10 - width >= margin) {
        tail = "right";
        left = rect.left - 10 - width;
        top = centerY - height * 0.35;
        axis = clamp(centerY - top, 20, height - 20);
      } else {
        const lower = rect.top > window.innerHeight / 2;
        tail = lower ? "down" : "up";
        left = centerX - width / 2;
        top = lower ? rect.top - 10 - height : rect.bottom + 10;
      }
    }
    left = clamp(left, margin, window.innerWidth - width - margin);
    top = clamp(top, margin,
      Math.max(margin, window.innerHeight - height - margin));
    if (rect && rect.width) {
      if (tail === "up" || tail === "down") {
        axis = clamp((rect.left + rect.width / 2) - left, 20, width - 20);
      }
    }
    axi.placed = { left: Math.round(left), top: Math.round(top), tail, axis };
  }

  /* Grow downwards into whatever room is left, keeping the top edge fixed. */
  const room = Math.max(200, window.innerHeight - top - margin);
  axi.chat.style.maxHeight = Math.min(maxHeight, room) + "px";
  axi.chat.style.left = Math.round(left) + "px";
  axi.chat.style.top = Math.round(top) + "px";
  axi.chat.dataset.tail = tail;
  axi.chat.style.setProperty("--axi-tail", Math.round(axis) + "px");
}

function onDocumentPointerDown(event) {
  const target = event.target;
  /* On the assistant page the chat is part of the page, so a click anywhere
     else must not walk the player off it. */
  if (axi.inline) return;
  if (!axi.open || !axi.chat) return;
  if (axi.chat.contains(target)) return;
  /* Patting the companion neither opens nor closes the chat. */
  const pet = target && target.closest ? target.closest("#pet") : null;
  if (pet) return;
  closeChat();
}

function onDocumentPointerUp() {
  schedulePosition();
}

function onDocumentKeyDown(event) {
  if (event.key !== "Escape" || !axi.open) return;
  const modal = document.getElementById("plugin-modal");
  if (modal && !modal.classList.contains("hidden")) return;
  event.preventDefault();
  closeChat();
}

function bindEvents() {
  listen(document, "pointerdown", onDocumentPointerDown, true);
  listen(document, "pointerup", onDocumentPointerUp, true);
  listen(document, "keydown", onDocumentKeyDown, true);
  listen(window, "resize", () => schedulePosition(true));
  listen(window, "scroll", schedulePosition, true);
}

function teardown() {
  closeChat();
  for (const entry of axi.listeners) {
    try {
      entry[0].removeEventListener(entry[1], entry[2], entry[3]);
    } catch (err) { /* noop */ }
  }
  axi.listeners = [];
  if (axi.positionFrame) cancelAnimationFrame(axi.positionFrame);
  axi.positionFrame = 0;
  if (axi.reloadTimer) clearTimeout(axi.reloadTimer);
  axi.reloadTimer = 0;
  for (const form of [...axi.forms]) form.destroy();
  axi.forms.clear();
  axi.settingsForm = null;
  axi.panelRefresh = null;
  axi.stream = null;
  axi.turn = "";
  axi.busy = false;
  axi.logsPanel = null;
  axi.activity = "";
  axi.placed = null;
  axi.positionForce = false;
  unmountInline();
}

/* -------------------------------------------------------------- settings */

function clockTime(at) {
  const date = new Date((Number(at) || 0) * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

function createLogView(options) {
  const node = el("div", "axi-log-view");
  const head = el("div", "axi-log-head");
  /* The page already carries a "Logs" heading, so the embedded view can skip
     its own title. */
  const title = options && options.title === false
    ? null : el("span", "axi-log-title", tr("Logs"));
  const count = el("span", "axi-log-count", "");
  const refresh = el("button", "btn ghost sm", tr("Refresh"));
  refresh.type = "button";
  const clear = el("button", "btn ghost sm axi-danger", tr("Clear"));
  clear.type = "button";
  if (title) head.append(title, count, refresh, clear);
  else head.append(count, refresh, clear);
  const lines = el("div", "axi-log-lines");
  lines.setAttribute("data-i18n-skip", "");
  node.append(head, lines);

  let busy = false;

  function paint(items) {
    count.textContent = items.length ? String(items.length) : "";
    lines.replaceChildren();
    if (!items.length) {
      lines.appendChild(el("span", "axi-log-empty", tr("No log entries yet.")));
      return;
    }
    items.forEach((item) => {
      if (!item || typeof item !== "object") return;
      const row = el("div", "axi-log-line");
      row.dataset.level = String(item.level || "info");
      row.append(
        el("span", "axi-log-time", clockTime(item.at)),
        el("span", "axi-log-text", String(item.text || "")),
      );
      lines.appendChild(row);
    });
    lines.scrollTop = lines.scrollHeight;
  }

  async function load() {
    if (busy) return;
    busy = true;
    const result = await run("logs");
    busy = false;
    if (!result || !result.ok) {
      paint([]);
      count.textContent = tr("Log unavailable");
      return;
    }
    paint(Array.isArray(result.lines) ? result.lines : []);
  }

  async function clearAll() {
    if (busy) return;
    busy = true;
    const result = await run("clear_logs");
    busy = false;
    if (result && result.ok) void load();
  }

  refresh.addEventListener("click", () => void load());
  clear.addEventListener("click", () => void clearAll());
  paint([]);
  return { node, refresh: load };
}

function createSettingsForm() {
  const settings = currentSettings();
  const node = el("div", "axi-form");
  const id = (name) => "axi-" + name + "-" + (++axi.uid);
  const CUSTOM = "__axi_custom_model";
  let busy = false;
  let noteTimer = 0;

  /* ----------------------------------------------------------- connection */

  const conn = el("section", "card axi-card");
  const connHead = el("div", "axi-card-head");
  const connPill = el("span", "status-pill");
  connHead.append(el("span", "eyebrow", tr("Connection")), connPill);

  const preset = el("select", "input");
  preset.id = id("preset");
  preset.setAttribute("aria-label", tr("Provider"));
  AXI_PRESETS.forEach((item) => {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = tr(item.label);
    preset.appendChild(option);
  });
  preset.value = presetFor(settings.base_url);

  const base = el("input", "input");
  base.type = "url";
  base.id = id("base");
  base.spellcheck = false;
  base.autocomplete = "off";
  base.value = settings.base_url || AXI_FALLBACK.base_url;

  const key = el("input", "input");
  key.type = "password";
  key.id = id("key");
  key.spellcheck = false;
  key.autocomplete = "new-password";
  key.placeholder = "sk-…";
  key.setAttribute("aria-label", tr("API key"));
  const reveal = el("button", "btn ghost sm", tr("Show"));
  reveal.type = "button";
  const remove = el("button", "btn ghost sm axi-danger", tr("Remove key"));
  remove.type = "button";
  const keyRow = el("div", "input-row");
  keyRow.append(key, reveal, remove);
  const keyHint = el("span", "hint");
  const keyNote = el("span", "hint",
    tr("The key is stored encrypted for this Windows user."));

  const model = el("select", "input");
  model.id = id("model");
  model.setAttribute("aria-label", tr("Model"));
  const custom = el("input", "input axi-model-custom hidden");
  custom.type = "text";
  custom.id = id("model-custom");
  custom.spellcheck = false;
  custom.autocomplete = "off";
  custom.placeholder = "model-id";
  custom.setAttribute("aria-label", tr("Custom model"));
  const refresh = el("button", "btn ghost sm", tr("Refresh"));
  refresh.type = "button";
  refresh.title = tr("Load models");
  const modelRow = el("div", "input-row axi-model-row");
  modelRow.append(model, refresh);

  /* ------------------------------------------------------------ assistant */

  const prompt = el("textarea", "axi-textarea");
  prompt.id = id("prompt");
  prompt.rows = 4;
  prompt.spellcheck = false;
  prompt.value = settings.system_prompt || "";

  const check = el("input");
  check.type = "checkbox";
  check.id = id("context");
  check.checked = settings.use_context !== false;
  const checkLabel = el("label", "setting-check");
  checkLabel.htmlFor = check.id;
  checkLabel.append(check, el("span", null, tr("Use launcher context")));

  const assist = el("section", "card axi-card");
  const assistHead = el("div", "axi-card-head");
  assistHead.append(el("span", "eyebrow", tr("Assistant")));

  const saveBtn = el("button", "btn primary", tr("Save"));
  saveBtn.type = "button";
  const note = el("span", "axi-note");
  const foot = el("div", "axi-foot");
  foot.append(saveBtn, note);

  function field(label, control) {
    const box = el("div", "axi-field");
    if (label) box.appendChild(el("span", "field-label", label));
    box.appendChild(control);
    return box;
  }

  function fieldNode(label, ...children) {
    const box = el("div", "axi-field");
    if (label) box.appendChild(el("span", "field-label", label));
    children.forEach((child) => {
      if (child) box.appendChild(child);
    });
    return box;
  }

  function contextField() {
    const box = el("div", "axi-field");
    box.append(checkLabel,
      el("span", "hint", tr("Send the active profile and version to the model")));
    return box;
  }

  conn.append(
    connHead,
    field(tr("Provider"), preset),
    field(tr("Base URL"), base),
    fieldNode(tr("API key"), keyRow, keyHint, keyNote),
    fieldNode(tr("Model"), modelRow, custom),
  );
  assist.append(
    assistHead,
    field(tr("System prompt"), prompt),
    contextField(),
  );
  node.append(conn, assist, foot);

  /* The launcher turns every native select into its own dropdown; the plugin
     asks for the same upgrade so the settings match the rest of the app. An
     older launcher without the helper simply keeps the styled native select. */
  const upgrade = (select) => {
    if (typeof window.upgradeSelect === "function") {
      try { window.upgradeSelect(select); } catch (err) { /* native stays */ }
    }
  };
  upgrade(preset);
  upgrade(model);

  /* ---------------------------------------------------------- model picker */

  function modelValues() {
    return Array.isArray(axi.models) ? axi.models.slice() : [];
  }

  function currentModel() {
    if (model.value === CUSTOM) return custom.value.trim();
    return String(model.value || "").trim();
  }

  function applyModel(name) {
    const value = String(name || "").trim();
    if (!value) {
      custom.value = "";
      custom.classList.add("hidden");
      model.value = "";
      return;
    }
    const known = Array.from(model.options)
      .some((option) => option.value === value && option.value !== CUSTOM);
    if (known) {
      custom.value = "";
      custom.classList.add("hidden");
      model.value = value;
      return;
    }
    custom.value = value;
    custom.classList.remove("hidden");
    model.value = CUSTOM;
  }

  function paintModels(preferred) {
    const values = modelValues();
    const pick = preferred !== undefined
      ? String(preferred || "")
      : (currentModel() || String((currentSettings().model || "")));
    /* A saved model is not always on the endpoint's list (OpenAI-compatible
       proxies often have no /models route). Keep it as an option so the picker
       still shows the current choice instead of flipping to the manual field. */
    if (pick && pick !== CUSTOM && !values.includes(pick)) values.unshift(pick);
    model.replaceChildren();
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = tr("Choose a model");
    model.appendChild(empty);
    values.forEach((name) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      model.appendChild(option);
    });
    const customOption = document.createElement("option");
    customOption.value = CUSTOM;
    customOption.textContent = tr("Custom model…");
    model.appendChild(customOption);
    applyModel(pick);
  }

  function savedKey() {
    const hosts = currentSettings().key_hosts || {};
    const host = hostOf(base.value);
    return host ? hosts[host] || "" : "";
  }

  function paintKey() {
    const saved = savedKey();
    connPill.textContent = saved ? tr("Key set") : tr("No key");
    connPill.classList.toggle("on", !!saved);
    keyHint.replaceChildren();
    if (saved) {
      keyHint.appendChild(document.createTextNode(
        tr("Key saved for this server")));
      keyHint.appendChild(el("span", "axi-key-tail", " · " + saved));
    } else {
      keyHint.appendChild(document.createTextNode(
        tr("API key is not set yet.")));
    }
    remove.classList.toggle("hidden", !saved);
  }

  function setNote(text, tone) {
    clearTimeout(noteTimer);
    note.className = "axi-note" + (tone ? " " + tone : "");
    note.textContent = text;
    note.title = "";
    if (tone === "ok") {
      noteTimer = setTimeout(() => {
        noteTimer = 0;
        note.className = "axi-note";
        note.textContent = "";
      }, 4200);
    }
  }

  function setError(result, fallback) {
    const text = result && result.code === "bad_url"
      ? tr("This API address is not valid.") : fallback;
    setNote(text, "error");
    if (result && result.detail) note.title = result.detail;
    else if (result && result.error) note.title = result.error;
  }

  async function save(options) {
    if (busy) return;
    const opts = options || {};
    busy = true;
    saveBtn.disabled = true;
    setNote("Saving…");
    const payload = {
      base_url: base.value,
      model: currentModel(),
      system_prompt: prompt.value,
      use_context: !!check.checked,
      clear_key: !!opts.clearKey,
    };
    if (key.value.trim()) payload.api_key = key.value.trim();
    const result = await run("save_settings", payload);
    busy = false;
    saveBtn.disabled = false;
    if (result && result.ok) {
      axi.settings = result.settings || axi.settings;
      key.value = "";
      if (axi.panelRefresh) axi.panelRefresh();
      syncOtherForms(formApi);
      /* A different endpoint usually has a different model list, so drop the
         old one instead of showing its models for the new address. */
      const target = normalizeBase(base.value);
      if (axi.modelsBase !== target) {
        axi.models = null;
        axi.modelsBase = "";
        paintModels(axi.settings.model || "");
        void loadModels({ auto: true });
      } else {
        paintModels();
      }
      paintKey();
      setNote(opts.note || "Saved.", "ok");
      paintHeader();
    } else {
      setError(result, tr("Could not save the settings."));
    }
  }

  async function loadModels(options) {
    if (busy) return;
    const opts = options || {};
    const target = normalizeBase(base.value);
    if (!target) {
      if (!opts.auto) setNote(tr("This API address is not valid."), "error");
      return;
    }
    busy = true;
    refresh.disabled = true;
    if (!opts.auto) setNote("Loading…");
    const payload = { base_url: base.value };
    if (key.value.trim()) payload.api_key = key.value.trim();
    const result = await run("models", payload);
    busy = false;
    refresh.disabled = false;
    if (result && result.ok && Array.isArray(result.models)) {
      axi.models = result.models;
      axi.modelsBase = target;
      paintModels(currentModel());
      if (!opts.auto) {
        if (result.models.length) setNote("Model list updated.", "ok");
        else setNote("The model list is empty.");
      }
    } else if (!opts.auto) {
      setError(result, tr("Could not load the model list."));
    }
  }

  function syncFromSettings() {
    const next = currentSettings();
    preset.value = presetFor(next.base_url);
    base.value = next.base_url || AXI_FALLBACK.base_url;
    prompt.value = next.system_prompt || "";
    check.checked = next.use_context !== false;
    /* The password field never holds a stored key, so it starts empty. */
    key.value = "";
    const target = normalizeBase(base.value);
    if (axi.modelsBase !== target) {
      axi.models = null;
      axi.modelsBase = "";
    }
    paintModels(next.model || "");
    paintKey();
  }

  preset.addEventListener("change", () => {
    const picked = AXI_PRESETS.find((item) => item.id === preset.value);
    if (!picked) return;
    if (picked.id === "custom") {
      /* Custom keeps the typed address; the field is where the editing
         happens, so put the caret there. */
      base.focus();
      return;
    }
    base.value = picked.base;
    axi.models = null;
    axi.modelsBase = "";
    paintModels(picked.model || "");
    paintKey();
    void loadModels({ auto: true });
  });
  model.addEventListener("change", () => {
    if (model.value === CUSTOM) {
      custom.classList.remove("hidden");
      custom.focus();
      return;
    }
    custom.classList.add("hidden");
  });
  /* Editing the address by hand moves the provider picker to "Custom" (or to
     the matching preset), so the picker never names the wrong provider. */
  base.addEventListener("input", () => {
    preset.value = presetFor(base.value);
    paintKey();
  });
  reveal.addEventListener("click", () => {
    const show = key.type === "password";
    key.type = show ? "text" : "password";
    setText(reveal, show ? tr("Hide") : tr("Show"));
  });
  remove.addEventListener("click", () => {
    key.value = "";
    void save({ clearKey: true, note: "Key removed." });
  });
  refresh.addEventListener("click", () => void loadModels());
  saveBtn.addEventListener("click", () => void save());

  const formApi = {
    node,
    syncFromSettings,
    syncKey: paintKey,
    setNote,
    loadModels,
    destroy() {
      clearTimeout(noteTimer);
      axi.forms.delete(formApi);
    },
  };
  axi.forms.add(formApi);
  paintModels(settings.model || "");
  paintKey();
  /* The model list is read once per endpoint, quietly: a provider without a
     /models route must not turn the settings page into an error. */
  if (axi.modelsBase !== normalizeBase(base.value)) {
    void loadModels({ auto: true });
  }
  return formApi;
}

function syncOtherForms(except) {
  for (const form of axi.forms) {
    if (form === except) continue;
    /* The panel in Settings > Plugins and the chat's own settings are two
       editors of the same record. After a save the other editor must show the
       stored values, otherwise it would offer stale fields the player could
       save back over the fresh ones. */
    try { form.syncFromSettings(); } catch (err) { /* noop */ }
  }
}

async function clearHistory(note) {
  const result = await run("clear_history");
  if (!result || !result.ok) return false;
  axi.messages = [];
  axi.pending = "";
  axi.confirm = null;
  axi.error = "";
  axi.errorDetail = "";
  axi.stats = null;
  if (Array.isArray(result.chats)) axi.chats = result.chats;
  if (result.active) axi.chatId = result.active;
  applyAgentState(result);
  renderThread();
  renderChats();
  if (note) {
    note.className = "axi-note ok";
    note.textContent = "History cleared.";
    note.title = "";
    setTimeout(() => {
      note.className = "axi-note";
      note.textContent = "";
    }, 4200);
  }
  return true;
}

/* ------------------------------------------------------------ saved chats */

function chatStamp(chat) {
  const at = Number(chat && chat.updated ? chat.updated : 0);
  if (!at) return "";
  const date = new Date(at * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getDate() === now.getDate()
    && date.getMonth() === now.getMonth()
    && date.getFullYear() === now.getFullYear();
  if (sameDay) {
    return date.toLocaleTimeString(undefined,
      { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString();
}

function chatMeta(chat) {
  const count = Number(chat && chat.count ? chat.count : 0);
  const parts = [count ? tr("Messages") + ": " + count : tr("Empty")];
  const stamp = chatStamp(chat);
  if (stamp) parts.push(stamp);
  return parts.join(" · ");
}

function chatEditable() {
  return !axi.busy && !axi.confirm && !axi.reloadTimer;
}

function renderChats() {
  const list = axi.historyList;
  if (!list) return;
  list.replaceChildren();
  if (axi.newChatBtn) axi.newChatBtn.disabled = !chatEditable();
  const chats = Array.isArray(axi.chats) ? axi.chats : [];
  if (!chats.length) {
    const empty = el("p", "axi-chats-empty", tr("No saved chats yet."));
    list.appendChild(empty);
    return;
  }
  chats.forEach((chat) => {
    const row = el("div", "axi-chat-row" + (chat.active ? " on" : ""));
    const open = el("div", "axi-chat-open");
    open.tabIndex = 0;
    open.setAttribute("role", "button");
    const title = el("span", "axi-chat-title",
      chat.title || tr("New chat"));
    title.setAttribute("data-i18n-skip", "");
    const meta = el("span", "axi-chat-meta", chatMeta(chat));
    meta.setAttribute("data-i18n-skip", "");
    open.append(title, meta);
    open.addEventListener("click", () => void selectChat(chat.id));
    open.addEventListener("keydown", (event) => {
      if (event.target !== open) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void selectChat(chat.id);
      }
    });
    const rename = iconButton("i-edit", tr("Rename"));
    rename.addEventListener("click", () => startRename(row, chat));
    const remove = iconButton("i-trash", tr("Delete chat"));
    let armed = false;
    remove.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        row.classList.add("armed");
        remove.classList.add("armed");
        remove.title = tr("Click again to delete");
        setTimeout(() => {
          armed = false;
          row.classList.remove("armed");
          remove.classList.remove("armed");
          remove.title = tr("Delete chat");
        }, 3000);
        return;
      }
      void deleteChat(chat.id);
    });
    if (!chatEditable()) {
      remove.disabled = true;
      rename.disabled = true;
    }
    row.append(open, rename, remove);
    list.appendChild(row);
  });
}

function applyChatResult(result) {
  if (!result || !result.ok) return false;
  if (Array.isArray(result.chats)) axi.chats = result.chats;
  if (result.active) axi.chatId = result.active;
  axi.messages = Array.isArray(result.messages) ? result.messages : [];
  axi.pending = "";
  axi.confirm = null;
  axi.note = "";
  axi.error = "";
  axi.errorDetail = "";
  axi.stats = null;
  applyAgentState(result);
  clearStream();
  renderThread();
  renderChats();
  updateComposer();
  return true;
}

async function refreshChats() {
  const result = await run("chats");
  if (result && result.ok) {
    if (Array.isArray(result.chats)) axi.chats = result.chats;
    if (result.active) axi.chatId = result.active;
  }
  renderChats();
}

async function selectChat(id) {
  if (!id) return;
  if (id === axi.chatId) {
    setView("chat");
    return;
  }
  if (!chatEditable()) return;
  const result = await run("select_chat", { id });
  if (!applyChatResult(result)) return;
  setView("chat");
}

async function newChat() {
  if (!chatEditable()) return;
  const result = await run("new_chat");
  if (!applyChatResult(result)) return;
  setView("chat");
  if (axi.input) axi.input.focus({ preventScroll: true });
}

async function deleteChat(id) {
  if (!chatEditable()) return;
  const result = await run("delete_chat", { id });
  if (!applyChatResult(result)) return;
  if (axi.view === "chat") renderThread();
}

async function renameChat(id, title) {
  const result = await run("rename_chat", { id, title });
  if (result && result.ok && Array.isArray(result.chats)) {
    axi.chats = result.chats;
  }
  renderChats();
}

function startRename(row, chat) {
  if (!row || row.querySelector(".axi-chat-rename")) return;
  const open = row.querySelector(".axi-chat-open");
  if (!open) return;
  const title = open.querySelector(".axi-chat-title");
  const meta = open.querySelector(".axi-chat-meta");
  const input = el("input", "input axi-chat-rename");
  input.type = "text";
  input.value = chat.title || "";
  input.maxLength = 80;
  input.setAttribute("data-i18n-skip", "");
  input.setAttribute("aria-label", tr("Rename"));
  if (title) title.classList.add("hidden");
  if (meta) meta.classList.add("hidden");
  open.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (keep) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.remove();
    if (title) title.classList.remove("hidden");
    if (meta) meta.classList.remove("hidden");
    if (keep && value && value !== (chat.title || "")) {
      await renameChat(chat.id, value);
    }
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      void finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      void finish(false);
    }
  });
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("blur", () => void finish(true));
}

/* ----------------------------------------------------------- plugin panel */

function mountPanel(root, panelApi) {
  root.classList.add("axi-panel-host");
  root.replaceChildren();
  const wrap = el("div", "axi-panel");
  const hero = el("div", "axi-hero");

  const pet = el("div", "axi-hero-pet");
  const petImg = el("img");
  petImg.alt = "";
  petImg.draggable = false;
  pet.appendChild(petImg);
  axi.avatars.push(petImg);

  const title = el("h3", null, "Axi");
  const lead = el("p", "axi-hero-lead",
    "Click Axi in the launcher to open the chat. Axi can read logs, manage builds, install mods and write plugins; destructive steps ask for confirmation first.");
  const status = el("div", "axi-hero-status");
  const statusDot = el("span", "axi-dot");
  const statusText = el("span", null, "Not set");
  const statusModel = el("span", "axi-hero-model");
  status.append(statusDot, statusText, statusModel);
  const actions = el("div", "axi-hero-actions");
  const open = el("button", "btn primary", "Open chat");
  open.type = "button";
  const forget = el("button", "btn ghost", "Clear history");
  forget.type = "button";
  const heroNote = el("span", "axi-note");
  actions.append(open, forget);
  hero.append(pet, title, lead, status, actions, heroNote);

  const form = createSettingsForm();
  wrap.append(hero, form.node);
  root.appendChild(wrap);

  function paintSummary() {
    const settings = axi.settings;
    const ready = settings
      ? (!!settings.has_key || isLocal(settings.base_url)) : false;
    setText(statusText, settings ? (ready ? "Key set" : "No key") : "Not set");
    statusDot.classList.toggle("ok", ready);
    setText(statusModel, settings && settings.model ? settings.model : "");
    statusModel.classList.toggle("hidden",
      !(settings && settings.model));
  }

  open.addEventListener("click", () => {
    if (typeof closePluginPanel === "function") void closePluginPanel();
    openChat();
  });
  forget.addEventListener("click", () => void clearHistory(heroNote));

  axi.panelRefresh = paintSummary;
  paintSummary();
  paintAvatar();
  void loadState().then(() => {
    form.syncFromSettings();
    paintSummary();
  });

  return () => {
    const index = axi.avatars.indexOf(petImg);
    if (index !== -1) axi.avatars.splice(index, 1);
    axi.forms.delete(form);
    form.destroy();
    if (axi.panelRefresh === paintSummary) axi.panelRefresh = null;
  };
}

/* ------------------------------------------------------------- launcher */

function loadState() {
  if (axi.loaded) return Promise.resolve(true);
  if (axi.loading) return axi.loading;
  axi.loadError = "";
  axi.loading = (async () => {
    const results = await Promise.all([run("settings"), run("history")]);
    const settings = results[0];
    const history = results[1];
    if (settings && settings.ok) {
      axi.settings = settings.settings || null;
      axi.defaults = settings.defaults || null;
      axi.loaded = !!axi.settings;
      if (axi.settings && Array.isArray(axi.settings.trusted_tools)) {
        axi.trusted = axi.settings.trusted_tools;
      }
    } else {
      axi.loaded = false;
      axi.loadError = (settings && (settings.error || settings.detail)) || "";
    }
    if (history && history.ok && Array.isArray(history.messages)) {
      axi.messages = history.messages;
    }
    if (history && history.ok && Array.isArray(history.chats)) {
      axi.chats = history.chats;
      if (history.active) axi.chatId = history.active;
    }
    if (history && history.ok) applyAgentState(history);
    if (axi.panelRefresh) axi.panelRefresh();
    if (axi.settingsForm) axi.settingsForm.syncFromSettings();
    paintHeader();
    renderThread();
    return axi.loaded;
  })();
  const pending = axi.loading;
  pending.then(() => { axi.loading = null; },
    () => { axi.loading = null; });
  return pending;
}

/* ------------------------------------------------------- assistant page */

/* When the launcher has an assistant page, the chat card moves there instead
   of floating over the window. The card keeps every view (chat, settings,
   logs, chats); only its frame and the way it opens change. */
function inlineHost() {
  return document.getElementById("axi-screen-host");
}

function syncInlineScreen() {
  const section = document.getElementById("screen-axi");
  if (!section) return;
  if (section.classList.contains("active")) {
    if (!axi.open) openChat();
    return;
  }
  if (axi.open) closeChat({ keepScreen: true });
}

function mountInline() {
  const host = inlineHost();
  if (!host || !axi.chat) return false;
  host.appendChild(axi.chat);
  axi.chat.classList.add("axi-inline");
  axi.chat.dataset.tail = "none";
  axi.inline = true;
  const tab = document.querySelector('.tab[data-screen="axi"]');
  if (tab) tab.hidden = false;
  const section = document.getElementById("screen-axi");
  if (section && typeof MutationObserver === "function") {
    axi.screenObserver = new MutationObserver(syncInlineScreen);
    axi.screenObserver.observe(section,
      { attributes: true, attributeFilter: ["class"] });
  }
  syncInlineScreen();
  return true;
}

function unmountInline() {
  if (axi.screenObserver) axi.screenObserver.disconnect();
  axi.screenObserver = null;
  if (!axi.inline) return;
  const section = document.getElementById("screen-axi");
  if (section && section.classList.contains("active")
      && typeof window.setScreen === "function") {
    window.setScreen("home");
  }
  axi.inline = false;
  const tab = document.querySelector('.tab[data-screen="axi"]');
  if (tab) tab.hidden = true;
  if (axi.chat) axi.chat.remove();
}

function install() {
  api.style(AXI_STYLE);
  const host = document.createElement("div");
  host.className = "axi-host";
  document.body.appendChild(host);
  api.mount(host, (slot) => {
    axi.host = slot;
    buildChat(slot);
    mountInline();
    bindEvents();
    void loadState();
    return () => {
      teardown();
      slot.remove();
    };
  });
}

NexiPlugins.register({
  mount(root, panelApi) {
    return mountPanel(root, panelApi);
  },
  onPluginEvent(event, data) {
    onAxiEvent(event, data);
  },
});
install();
