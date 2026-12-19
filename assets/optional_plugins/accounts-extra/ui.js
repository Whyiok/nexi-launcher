"use strict";

/* Offline & Ely.by accounts — plugin UI.
 *
 * Two surfaces share the same code:
 *
 * * the plugin modal (Settings → Plugins → Open) lists the accounts and lets
 *   the player add a nickname or start the browser sign-in;
 * * the Accounts tab itself: the plugin adds an offline card next to the
 *   account list and an Ely.by button beside the Microsoft one, together with
 *   its own stylesheet. Everything is removed again when the plugin is
 *   disabled, and the launcher's own CSS is left alone.
 *
 * Ely.by sign-in is browser-only: no password ever reaches the launcher.
 */

(function () {
  const STRINGS = {
    en: {
      accounts: "Accounts in the launcher",
      empty: "No offline or Ely.by accounts yet. Add one below.",
      use: "Use",
      active: "Active",
      remove: "Remove",
      offline: "Offline account",
      offlineHint: "Only a nickname — no password. Servers with online-mode "
        + "will not accept it, and Minecraft does not verify the player.",
      offlinePaneHint: "Play with a nickname, without a Microsoft account.",
      nickname: "Nickname",
      add: "Add",
      addOffline: "Add and play offline",
      ely: "Ely.by",
      elyHint: "Sign in with your Ely.by account in the browser. The launcher "
        + "keeps only the session token, encrypted.",
      addEly: "Sign in with Ely.by",
      browserShort: "Sign in in the browser",
      signIn: "Sign in in the browser",
      cancel: "Cancel",
      working: "Opening the browser…",
      waiting: "Finish signing in in the browser window.",
      cancelled: "Sign-in cancelled.",
      signedIn: "Signed in to Ely.by.",
      addFailed: "Could not add the offline account.",
      offlineActive: "Offline account {name} is active.",
      startFailed: "Could not start browser sign-in.",
      signInFailed: "Ely.by sign-in failed.",
    },
    ru: {
      accounts: "Аккаунты в лаунчере",
      empty: "Оффлайн- и Ely.by-аккаунтов пока нет. Добавьте ниже.",
      use: "Выбрать",
      active: "Активен",
      remove: "Удалить",
      offline: "Оффлайн-аккаунт",
      offlineHint: "Только никнейм, без пароля. Серверы с online-mode его не "
        + "примут, а Minecraft не проверяет игрока.",
      offlinePaneHint: "Играть по никнейму, без аккаунта Microsoft.",
      nickname: "Никнейм",
      add: "Добавить",
      addOffline: "Добавить и играть оффлайн",
      ely: "Ely.by",
      elyHint: "Войдите в аккаунт Ely.by в браузере. Лаунчер хранит только "
        + "токен сессии, в зашифрованном виде.",
      addEly: "Войти через Ely.by",
      browserShort: "Войти через браузер",
      signIn: "Войти через браузер",
      cancel: "Отмена",
      working: "Открываем браузер…",
      waiting: "Завершите вход в окне браузера.",
      cancelled: "Вход отменён.",
      signedIn: "Вход в Ely.by выполнен.",
      addFailed: "Не удалось добавить оффлайн-аккаунт.",
      offlineActive: "Оффлайн-аккаунт {name} активен.",
      startFailed: "Не удалось начать вход через браузер.",
      signInFailed: "Не удалось войти в Ely.by.",
    },
  };

  const STYLE_ID = "nexi-offline-ely-style";

  const pluginApi = typeof api !== "undefined" ? api : null;

  let styleInstalled = false;

  function strings(api) {
    const state = (api && typeof api.state === "function" && api.state()) || {};
    return STRINGS[state.language === "ru" ? "ru" : "en"];
  }

  const PANE_CSS = `
      .oe-panel { display: flex; flex-direction: column; gap: 18px; }
      .oe-section { display: flex; flex-direction: column; gap: 10px;
        padding: 16px; border: 1px solid var(--line);
        border-radius: 12px; background: var(--glass-card); }
      .oe-head { display: flex; align-items: baseline; gap: 8px; }
      .oe-title { font-size: 13px; font-weight: 600; color: var(--fg);
        letter-spacing: .01em; }
      .oe-count { font-size: 11.5px; color: var(--faint); }
      .oe-text { margin: 0; font-size: 12.5px; line-height: 1.55;
        color: var(--dim); }
      .oe-rows { display: flex; flex-direction: column; gap: 6px; }
      .oe-row { display: flex; align-items: center; gap: 10px;
        padding: 8px 10px; border-radius: 10px;
        background: rgba(255, 255, 255, .02);
        border: 1px solid var(--line-soft); }
      .oe-row.on { border-color: var(--line-strong);
        background: rgba(255, 255, 255, .04); }
      .oe-avatar { width: 28px; height: 28px; border-radius: 8px;
        display: grid; place-items: center; flex: none;
        background: var(--surface-deep); border: 1px solid var(--line);
        color: var(--dim); font-size: 12.5px; font-weight: 600; }
      .oe-name { font-size: 13px; color: var(--fg); }
      .oe-kind { font-size: 11.5px; color: var(--faint); }
      .oe-row-actions { margin-left: auto; display: flex; gap: 6px;
        align-items: center; }
      .oe-badge { font-size: 11px; color: var(--dim); padding: 3px 8px;
        border: 1px solid var(--line); border-radius: 999px; }
      .oe-actions { display: flex; gap: 8px; align-items: flex-end;
        flex-wrap: wrap; }
      .oe-actions .field { flex: 1; min-width: 160px; }
      .oe-status { margin: 0; font-size: 12px; color: var(--dim); }
      .oe-status.error { color: #ff8a8a; }

      /* Ely.by's wordmark: a wide mark that sits on the tile's usual
         background and takes the theme colour, like every other icon. */
      .account-add-icon .icon.ely-logo {
        width: 21px; height: auto; fill: currentColor; stroke: none; }

      /* Accounts tab: the plugin lays out the roster itself, so the
         launcher's stylesheet stays untouched. */
      .account-roster.oe-roster { display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(250px, 300px);
        gap: 14px; align-items: start; }
      .account-roster.oe-roster .oe-left { display: flex;
        flex-direction: column; gap: 7px; min-width: 0; }
      .account-roster.oe-roster .oe-add-row { display: flex;
        flex-direction: column; gap: 7px; }
      .oe-add-row .account-add-btn { flex: none; width: 100%; min-width: 0; }
      @media (max-width: 860px) {
        .account-roster.oe-roster {
          grid-template-columns: minmax(0, 1fr); }
      }
      .oe-pane-card { display: flex; flex-direction: column; gap: 10px;
        padding: 14px; border: 1px solid var(--line-soft);
        border-radius: 12px; background: var(--surface-2); }
      .oe-pane-card .oe-head { justify-content: space-between; }
      .oe-pane-form { display: flex; flex-direction: column; gap: 10px; }
      .oe-pane-form .field { min-width: 0; }
      .oe-pane-form .input { width: 100%; }
      .oe-pane-form .btn { width: 100%; }
      .oe-pane-note { margin: 0; font-size: 11.5px; line-height: 1.5;
        color: var(--faint); }
      .oe-pane-note.error { color: #ff8a8a; }
    `;

  function installStyle(api) {
    if (styleInstalled || !api) return;
    if (typeof api.style === "function") {
      styleInstalled = true;
      api.style(PANE_CSS);
      return;
    }
    if (document.getElementById(STYLE_ID)) return;
    styleInstalled = true;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = PANE_CSS;
    document.head.appendChild(style);
  }

  function kindLabel(account, s) {
    const label = String((account && account.label) || "");
    if (label) return label;
    return account.type === "ely" ? s.ely : s.offline;
  }

  /* --------------------------------------------------------- offline form */

  function offlineForm(api, s, pane = false) {
    const form = document.createElement("form");
    form.className = pane ? "oe-pane-form" : "oe-actions";
    const field = document.createElement("label");
    field.className = "field";
    const caption = document.createElement("span");
    caption.className = "field-label";
    caption.textContent = s.nickname;
    const input = api.element("input", "input");
    input.type = "text";
    input.maxLength = 16;
    input.placeholder = "Steve";
    input.autocomplete = "off";
    input.spellcheck = false;
    field.append(caption, input);
    const submit = api.element("button", "btn primary",
      pane ? s.add : s.addOffline);
    submit.type = "submit";
    form.append(field, submit);
    const note = document.createElement("p");
    note.className = pane ? "oe-pane-note" : "oe-status";
    if (pane) form.appendChild(note);

    const setNote = (text, error) => {
      note.textContent = text;
      note.classList.toggle("error", !!error);
    };

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      const result = await api.call("offline_add", { name: input.value });
      submit.disabled = false;
      if (result && result.ok) {
        input.value = "";
        setNote("", false);
        api.status(s.offlineActive.replace("{name}", result.name));
      } else {
        setNote(String((result && result.error) || s.addFailed), true);
      }
    });
    return { form, input, setNote };
  }

  /* ------------------------------------------------------------ Ely.by */

  function elyTile(api, s) {
    const button = api.element("button", "account-add-btn");
    button.type = "button";
    const icon = api.element("span", "account-add-icon");
    /* Ely.by's wordmark, traced from the service's own logo ("Ely" with the
       hooked y), so the button shows the brand instead of a generic globe.
       The mark keeps the tile's own background and follows the theme colour. */
    icon.innerHTML = '<svg class="icon ely-logo" viewBox="0 0 296 279">'
      + '<path d="M3 14L106 14L109 15L109 34L108 35L28 35L27 36L27 101L28 102L98 102'
      + 'L98 122L28 122L27 123L27 196L28 197L110 197L110 217L0 217L0 15L2 15Z'
      + 'M135 0L162 0L162 217L135 217L135 1Z'
      + 'M184 67L213 67L215 74L215 79L218 87L219 96L222 103L222 108L225 117L225 122'
      + 'L228 130L228 135L232 147L232 152L235 160L235 165L236 166L237 173L239 175'
      + 'L243 162L244 154L247 146L248 138L250 134L253 117L257 107L257 102L259 98'
      + 'L260 90L262 86L263 77L265 73L266 67L296 67L291 82L291 86L288 92L287 99'
      + 'L285 102L284 110L282 113L281 120L278 127L278 131L276 134L274 144L268 161'
      + 'L268 165L264 175L264 179L262 182L261 190L259 193L258 200L255 207L255 211'
      + 'L252 217L251 224L248 231L248 235L245 241L245 245L241 252L240 256L238 258'
      + 'L238 260L235 263L235 265L232 269L224 275L213 279L202 279L193 276L195 259'
      + 'L196 257L209 257L216 251L224 232L224 228L227 221L227 213L224 206L223 199'
      + 'L220 193L220 189L217 183L217 179L214 172L214 168L204 138L203 131L201 128'
      + 'L201 124L197 115L197 111L194 104L193 97L191 94L191 90L188 83L188 79L184 71'
      + 'L184 68Z"/>'
      + "</svg>";
    const text = api.element("span", "account-add-text");
    text.appendChild(api.element("span", "account-add-title", s.addEly));
    text.appendChild(api.element("span", "account-add-sub", s.browserShort));
    const plus = api.element("span", "account-add-plus");
    plus.innerHTML = '<svg class="icon"><use href="#i-plus"/></svg>';
    button.append(icon, text, plus);
    button.addEventListener("click", () => startBrowser(api, s));
    return button;
  }

  async function startBrowser(api, s) {
    api.status(s.working);
    const result = await api.call("ely_browser_login", {});
    if (!result || !result.ok) {
      api.status(String((result && result.error) || s.startFailed), true);
      return;
    }
    api.status(s.waiting);
  }

  /* --------------------------------------------------------- account avatars */

  /* Ely.by exposes the full skin PNG, so the head is cropped from it with the
     launcher's existing `.skin-head` styles. The face is the second tile of
     the 8×8 skin atlas, so its position is the same percentage at any
     resolution (64×64, 128×128 HD, …). */
  function elySkinUrl(account) {
    return "https://skinsystem.ely.by/skins/"
      + encodeURIComponent(String(account.name)) + ".png";
  }

  function paintElyHead(container, account) {
    if (!container || !account || account.type !== "ely" || !account.name) {
      return;
    }
    const url = elySkinUrl(account);
    const probe = new Image();
    probe.addEventListener("load", () => {
      if (!container.isConnected || !probe.naturalWidth) return;
      const head = document.createElement("div");
      head.className = "skin-head";
      head.style.backgroundImage = `url("${url}")`;
      head.style.backgroundPosition = "14.2857% 14.2857%";
      container.replaceChildren(head);
    });
    probe.src = url;
  }

  /* The launcher draws Microsoft heads itself and falls back to the first
     letter for other account types. The plugin wraps the shared
     `accountAvatar` helper so Ely.by accounts get their real head in the
     account list, the rail and the popover. Disabling the plugin restores the
     original helper. */
  function patchAccountAvatars(api) {
    if (typeof window.accountAvatar !== "function") return;
    if (window.accountAvatar.__nexiOfflineEly) return;
    const original = window.accountAvatar;
    const patched = function (account) {
      if (!account || account.type !== "ely" || !account.name) {
        return original(account);
      }
      const avatar = document.createElement("span");
      avatar.className = "account-avatar";
      avatar.textContent = String(account.name).slice(0, 1);
      paintElyHead(avatar, account);
      return avatar;
    };
    patched.__nexiOfflineEly = true;
    window.accountAvatar = patched;
    if (api && typeof api.mount === "function") {
      // A detached anchor gives the plugin runtime a cleanup slot.
      api.mount(document.createElement("span"), () => () => {
        if (window.accountAvatar === patched) window.accountAvatar = original;
      });
    }
    /* The rail was painted before plugins load and caches its account key, so
       rebuild it directly; `refreshState` alone would keep the old letter. */
    const state = (api && typeof api.state === "function" && api.state()) || {};
    const accounts = (state.accounts || []).filter(
      (item) => item.type !== "nexi");
    const active = accounts.find((item) => item.active)
      || accounts.find((item) => item.id === state.active_account) || null;
    const holder = document.getElementById("skin-tab-head");
    if (holder && active) holder.replaceChildren(patched(active));
    if (typeof window.fillAccount === "function") window.fillAccount();
    if (typeof window.refreshState === "function") {
      window.refreshState().catch(() => {});
    }
  }

  /* ------------------------------------------------- accounts tab slots */

  /* The Accounts tab is ordinary DOM; the plugin adds its card and Ely.by
     button itself, and declares its layout in its own stylesheet. Disabling
     the plugin restores the original markup. */
  function installAccountPane(api) {
    if (!api || typeof api.mount !== "function") return;
    const msButton = document.getElementById("btn-ms-open");
    const list = document.getElementById("account-list");
    const roster = msButton && msButton.closest(".account-roster");
    if (!roster || !list) return;
    const s = strings(api);

    const pane = document.createElement("div");
    pane.className = "oe-pane-card";
    const head = document.createElement("div");
    head.className = "oe-head";
    head.appendChild(Object.assign(document.createElement("span"),
      { className: "oe-title", textContent: s.offline }));
    pane.appendChild(head);
    pane.appendChild(Object.assign(document.createElement("p"),
      { className: "oe-pane-note", textContent: s.offlinePaneHint }));
    pane.appendChild(offlineForm(api, s, true).form);
    roster.appendChild(pane);
    roster.classList.add("oe-roster");

    // The list and both add buttons form one column, so the buttons sit right
    // under the accounts instead of being pushed down by the taller card.
    const left = document.createElement("div");
    left.className = "oe-left";
    list.before(left);
    left.appendChild(list);
    const row = document.createElement("div");
    row.className = "oe-add-row";
    row.append(msButton, elyTile(api, s));
    left.appendChild(row);

    api.mount(pane, (root) => () => root.remove());
    api.mount(left, () => () => {
      if (left.parentNode) left.before(list, msButton);
      left.remove();
      roster.classList.remove("oe-roster");
      if (pane.parentNode) pane.remove();
    });
  }

  /* -------------------------------------------------------- plugin modal */

  function renderModal(root, api, s) {
    const state = api.state() || {};
    const accounts = (state.accounts || []).filter(
      (item) => item.type === "offline" || item.type === "ely");
    root.replaceChildren();
    const panel = document.createElement("div");
    panel.className = "oe-panel";
    root.appendChild(panel);

    const listSection = document.createElement("section");
    listSection.className = "oe-section";
    const head = document.createElement("div");
    head.className = "oe-head";
    head.appendChild(Object.assign(document.createElement("span"),
      { className: "oe-title", textContent: s.accounts }));
    head.appendChild(Object.assign(document.createElement("span"),
      { className: "oe-count", textContent: String(accounts.length) }));
    listSection.appendChild(head);
    if (!accounts.length) {
      listSection.appendChild(Object.assign(document.createElement("p"),
        { className: "oe-text", textContent: s.empty }));
    } else {
      const rows = document.createElement("div");
      rows.className = "oe-rows";
      for (const account of accounts) {
        const row = document.createElement("div");
        row.className = "oe-row" + (account.active ? " on" : "");
        const avatar = Object.assign(document.createElement("span"),
          { className: "oe-avatar",
            textContent: String(account.name || "?").slice(0, 1) });
        paintElyHead(avatar, account);
        row.appendChild(avatar);
        const text = document.createElement("div");
        text.appendChild(Object.assign(document.createElement("div"),
          { className: "oe-name", textContent: account.name || "?" }));
        text.appendChild(Object.assign(document.createElement("div"),
          { className: "oe-kind", textContent: kindLabel(account, s) }));
        row.appendChild(text);
        const actions = document.createElement("div");
        actions.className = "oe-row-actions";
        if (account.active) {
          actions.appendChild(Object.assign(document.createElement("span"),
            { className: "oe-badge", textContent: s.active }));
        } else {
          const use = api.element("button", "btn ghost sm", s.use);
          use.type = "button";
          use.addEventListener("click", async () => {
            await api.launcher("account_select", account.id);
            renderModal(root, api, s);
          });
          actions.appendChild(use);
        }
        const remove = api.element("button", "btn ghost sm", s.remove);
        remove.type = "button";
        remove.addEventListener("click", async () => {
          await api.launcher("account_remove", account.id);
          renderModal(root, api, s);
        });
        actions.appendChild(remove);
        row.appendChild(actions);
        rows.appendChild(row);
      }
      listSection.appendChild(rows);
    }
    panel.appendChild(listSection);

    const offlineSection = document.createElement("section");
    offlineSection.className = "oe-section";
    const offlineHead = document.createElement("div");
    offlineHead.className = "oe-head";
    offlineHead.appendChild(Object.assign(document.createElement("span"),
      { className: "oe-title", textContent: s.offline }));
    offlineSection.appendChild(offlineHead);
    offlineSection.appendChild(Object.assign(document.createElement("p"),
      { className: "oe-text", textContent: s.offlineHint }));
    const offline = offlineForm(api, s, false);
    offlineSection.append(offline.form, offline.note);
    panel.appendChild(offlineSection);

    const elySection = document.createElement("section");
    elySection.className = "oe-section";
    const elyHead = document.createElement("div");
    elyHead.className = "oe-head";
    elyHead.appendChild(Object.assign(document.createElement("span"),
      { className: "oe-title", textContent: s.ely }));
    elySection.appendChild(elyHead);
    elySection.appendChild(Object.assign(document.createElement("p"),
      { className: "oe-text", textContent: s.elyHint }));
    const actions = document.createElement("div");
    actions.className = "oe-actions";
    const signIn = api.element("button", "btn primary", s.signIn);
    signIn.type = "button";
    const cancel = api.element("button", "btn ghost", s.cancel);
    cancel.type = "button";
    cancel.classList.add("hidden");
    actions.append(signIn, cancel);
    const status = document.createElement("p");
    status.className = "oe-status";
    elySection.append(actions, status);
    panel.appendChild(elySection);

    const setStatus = (text, error) => {
      status.textContent = text;
      status.classList.toggle("error", !!error);
    };
    signIn.addEventListener("click", async () => {
      signIn.disabled = true;
      setStatus(s.working, false);
      const result = await api.call("ely_browser_login", {});
      signIn.disabled = false;
      if (!result || !result.ok) {
        setStatus(String((result && result.error) || s.startFailed), true);
        return;
      }
      cancel.classList.remove("hidden");
      setStatus(s.waiting, false);
    });
    cancel.addEventListener("click", async () => {
      await api.call("ely_cancel_login", {});
      cancel.classList.add("hidden");
      setStatus(s.cancelled, false);
    });
    const offLogin = api.on("ely_login", (ev) => {
      const data = (ev && ev.data) || {};
      if (data.status === "ok") {
        cancel.classList.add("hidden");
        setStatus(s.signedIn, false);
      } else if (data.status === "error") {
        cancel.classList.add("hidden");
        setStatus(String(data.message || s.signInFailed), true);
      } else if (data.status === "cancelled") {
        cancel.classList.add("hidden");
        setStatus(s.cancelled, false);
      } else if (data.status === "waiting") {
        setStatus(s.waiting, false);
      }
    });
    return offLogin;
  }

  installStyle(pluginApi);
  installAccountPane(pluginApi);
  patchAccountAvatars(pluginApi);

  NexiPlugins.register({
    mount(root, api) {
      const s = strings(api);
      let offLogin = null;
      const draw = () => {
        if (typeof offLogin === "function") offLogin();
        offLogin = renderModal(root, api, s);
      };
      const offRefresh = api.on("refresh", draw);
      draw();
      return () => {
        offRefresh();
        if (typeof offLogin === "function") offLogin();
      };
    },

    onPluginEvent(kind, data, api) {
      if (kind !== "ely_login" || !data) return;
      const s = strings(api);
      if (data.status === "waiting") api.status(s.waiting);
      else if (data.status === "ok") api.status(s.signedIn);
      else if (data.status === "cancelled") api.status(s.cancelled);
      else if (data.status === "error") {
        api.status(String(data.message || s.signInFailed), true);
      }
    },
  });
})();
