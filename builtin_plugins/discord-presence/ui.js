/* Discord Presence — publishes the launcher state to Discord Rich Presence.
 *
 * The Python side owns the Discord IPC pipe; this panel only edits the
 * settings and previews what friends see on the profile card.
 */

const DP_STATUS = {
  connected: "Connected",
  connecting: "Connecting to Discord…",
  waiting: "Waiting for Discord",
  no_id: "No application ID",
  disabled: "Presence is off",
  error: "Discord rejected the presence",
};

const DP_HINTS = {
  connected: "Your Discord profile shows the activity below.",
  waiting: "Start Discord — the presence connects by itself.",
  no_id: "Paste the Application ID of your Discord app above.",
  disabled: "Turn Presence on to publish an activity.",
};

const DP_SWITCHES = [
  ["enabled", "Show presence", "Publish your activity to Discord."],
  ["show_when_idle", "Show while in the launcher",
    "Keep the presence on when no game is running."],
  ["show_build", "Show the build name",
    "Include the selected build in the activity."],
  ["show_version", "Show the Minecraft version",
    "Add the game version and mod loader."],
  ["show_elapsed", "Show play time",
    "Count the time since the game started."],
];

const DP_CSS = String.raw`
.dp-panel {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 2px 2px 6px;
}
.dp-status {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-2);
}
.dp-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--faint);
  transition: background-color .2s var(--ease), box-shadow .2s var(--ease);
}
.dp-dot[data-state="connected"] {
  background: var(--accent);
  box-shadow: 0 0 0 4px var(--accent-soft);
}
.dp-dot[data-state="error"] {
  background: var(--danger);
  box-shadow: 0 0 0 4px var(--danger-soft);
}
.dp-dot[data-state="waiting"],
.dp-dot[data-state="connecting"],
.dp-dot[data-state="no_id"] {
  background: var(--gold);
}
.dp-status-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.dp-status-text {
  color: var(--fg);
  font-size: 13px;
  font-weight: 600;
}
.dp-hint {
  margin: 0;
  color: var(--dim);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dp-status .btn { flex: none; }

.dp-section {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.dp-label {
  color: var(--faint);
  font-size: 11.5px;
  font-weight: 500;
}

.dp-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background:
    radial-gradient(120% 140% at 0% 0%, rgba(var(--accent-rgb), .07),
                    transparent 62%),
    var(--surface-2);
}
.dp-card.empty {
  background: var(--surface-2);
}
.dp-card-icon {
  flex: none;
  width: 46px;
  height: 46px;
  padding: 7px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  object-fit: contain;
}
.dp-card-lines {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dp-card-app {
  color: var(--faint);
  font-size: 10.5px;
  letter-spacing: .04em;
}
.dp-card-detail {
  color: var(--fg);
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dp-card-state {
  color: var(--dim);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.dp-card.empty .dp-card-detail { color: var(--faint); font-weight: 500; }

.dp-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dp-row {
  display: flex;
  gap: 8px;
}
.dp-row .input {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 12.5px;
  letter-spacing: .02em;
}
.dp-note {
  margin: 0;
  color: var(--faint);
  font-size: 11.5px;
  line-height: 1.55;
}
.dp-error {
  margin: 0;
  color: var(--danger);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dp-error:empty { display: none; }

.dp-switches {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-2);
}
.dp-switch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 14px;
}
.dp-switch + .dp-switch { border-top: 1px solid var(--line-soft); }
.dp-switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dp-switch-title {
  color: var(--fg);
  font-size: 12.5px;
  font-weight: 600;
}
.dp-switch-desc {
  color: var(--faint);
  font-size: 11.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
`;

api.style(DP_CSS);

let dpPaint = null;

function dpHintFor(data) {
  const state = data.state || "waiting";
  if (state === "error") return data.error || DP_STATUS.error;
  return DP_HINTS[state] || "";
}

NexiPlugins.register({
  mount(root, pluginApi) {
    root.classList.add("dp-panel");
    let settings = null;

    /* Status ------------------------------------------------------------ */
    const statusCard = pluginApi.element("div", "dp-status");
    const dot = pluginApi.element("span", "dp-dot");
    dot.dataset.state = "waiting";
    const statusMain = pluginApi.element("div", "dp-status-main");
    const statusText = pluginApi.element("span", "dp-status-text",
      DP_STATUS.waiting);
    const hint = pluginApi.element("p", "dp-hint", DP_HINTS.waiting);
    statusMain.append(statusText, hint);
    const reconnect = pluginApi.element("button", "btn ghost sm", "Reconnect");
    reconnect.type = "button";
    statusCard.append(dot, statusMain, reconnect);
    root.appendChild(statusCard);

    /* Activity preview --------------------------------------------------- */
    const previewSection = pluginApi.element("div", "dp-section");
    const previewLabel = pluginApi.element("span", "dp-label", "Activity");
    const card = pluginApi.element("div", "dp-card empty");
    card.setAttribute("data-i18n-skip", "1");
    const cardIcon = pluginApi.element("img", "dp-card-icon");
    cardIcon.src = "star_icon.svg";
    cardIcon.alt = "";
    const cardLines = pluginApi.element("div", "dp-card-lines");
    const cardApp = pluginApi.element("span", "dp-card-app", "Nexi Launcher");
    const cardDetail = pluginApi.element("span", "dp-card-detail",
      "Nothing right now");
    const cardState = pluginApi.element("span", "dp-card-state");
    cardState.classList.add("hidden");
    cardLines.append(cardApp, cardDetail, cardState);
    card.append(cardIcon, cardLines);
    previewSection.append(previewLabel, card);
    root.appendChild(previewSection);

    /* Application ID ----------------------------------------------------- */
    const appSection = pluginApi.element("div", "dp-section");
    const appLabel = pluginApi.element("span", "dp-label", "Application");
    const field = pluginApi.element("label", "dp-field");
    const fieldLabel = pluginApi.element("span", "dp-label",
      "Discord application ID");
    const row = pluginApi.element("div", "dp-row");
    const input = pluginApi.element("input", "input");
    input.type = "text";
    input.inputMode = "numeric";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "123456789012345678";
    const saveButton = pluginApi.element("button", "btn primary", "Save");
    saveButton.type = "button";
    row.append(input, saveButton);
    const note = pluginApi.element("p", "dp-note",
      "Discord takes the name and icon of the activity from this application."
      + " Create one at discord.com/developers/applications — no bot or token"
      + " is needed.");
    const error = pluginApi.element("p", "dp-error");
    field.append(fieldLabel, row, note, error);
    appSection.append(appLabel, field);
    root.appendChild(appSection);

    /* Switches ------------------------------------------------------------ */
    const settingsSection = pluginApi.element("div", "dp-section");
    const settingsLabel = pluginApi.element("span", "dp-label", "Settings");
    const switches = pluginApi.element("div", "dp-switches");
    const switchButtons = new Map();
    for (const [key, title, description] of DP_SWITCHES) {
      const item = pluginApi.element("div", "dp-switch");
      const textBox = pluginApi.element("div", "dp-switch-text");
      textBox.append(
        pluginApi.element("span", "dp-switch-title", title),
        pluginApi.element("span", "dp-switch-desc", description));
      const toggle = pluginApi.element("button", "mod-switch");
      toggle.type = "button";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", title);
      toggle.addEventListener("click", () => {
        if (!settings) return;
        const next = Object.assign({}, settings);
        next[key] = !next[key];
        void saveSettings(next);
      });
      switchButtons.set(key, toggle);
      item.append(textBox, toggle);
      switches.appendChild(item);
    }
    settingsSection.append(settingsLabel, switches);
    root.appendChild(settingsSection);

    /* Painting ------------------------------------------------------------ */
    let lastId = "";
    const syncInput = (force = false) => {
      const value = settings.client_id || "";
      const untouched = input.value === lastId;
      if (force || (document.activeElement !== input && untouched)) {
        input.value = value;
      }
      lastId = value;
    };

    const paint = (data) => {
      if (!data) return;
      if (data.settings) {
        settings = data.settings;
        syncInput();
      }
      const state = data.state || "waiting";
      dot.dataset.state = state;
      statusText.textContent = DP_STATUS[state] || DP_STATUS.waiting;
      if (state === "error") {
        hint.setAttribute("data-i18n-skip", "1");
        hint.textContent = dpHintFor(data);
      } else {
        hint.removeAttribute("data-i18n-skip");
        hint.textContent = dpHintFor(data);
      }
      const preview = data.preview || {};
      const detail = preview.details || "Nothing right now";
      card.classList.toggle("empty", !preview.details);
      cardDetail.textContent = detail;
      cardState.textContent = preview.state || "";
      cardState.classList.toggle("hidden", !preview.state);
      if (settings) {
        for (const [key, toggle] of switchButtons) {
          const on = !!settings[key];
          toggle.classList.toggle("on", on);
          toggle.setAttribute("aria-checked", on ? "true" : "false");
        }
      }
    };

    const saveSettings = async (next) => {
      error.textContent = "";
      const result = await pluginApi.call("save", next);
      if (result && result.ok) {
        settings = result.settings || next;
        syncInput(true);
        paint(result);
        pluginApi.status("Saved.");
      } else if (result) {
        error.textContent = result.error || "Could not save the settings.";
      }
    };

    const saveId = () => {
      const value = input.value.trim();
      void saveSettings({ client_id: value });
    };

    saveButton.addEventListener("click", saveId);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveId();
      }
    });
    reconnect.addEventListener("click", async () => {
      const result = await pluginApi.call("reconnect");
      if (result && result.ok) paint(result);
    });

    dpPaint = paint;
    pluginApi.call("get").then((result) => {
      if (result && result.ok) {
        paint(result);
      } else if (result) {
        error.textContent = result.error || "";
      }
    });

    return () => {
      dpPaint = null;
      root.classList.remove("dp-panel");
    };
  },

  onPluginEvent(kind, data) {
    if (kind === "presence" && dpPaint) dpPaint(data);
  },
});
