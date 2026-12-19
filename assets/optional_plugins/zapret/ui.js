"use strict";

/* Zapret panel for Nexi Launcher.
 *
 * The panel checks for an existing zapret installation, remembers the
 * folder and strategy, adds the launcher's hosts to the general user list and
 * starts or stops zapret through the Windows service (or the preset .bat
 * files). Long operations run in the plugin's Python thread and report back
 * through "zapret" plugin events, so the window stays usable while Windows
 * asks for administrator rights.
 *
 * All text is about zapret itself and the network list.
 */

(function () {
  const STRINGS = {
    en: {
      checking: "Checking…",
      notChecked: "Not checked yet.",
      refresh: "Refresh",
      status: "Status",
      folder: "Folder",
      choose: "Choose…",
      open: "Open",
      strategy: "STRATEGY",
      autostart: "Start zapret together with the launcher",
      start: "Start",
      startAgain: "Apply the addresses again",
      downloadStart: "Download & start",
      confirmDownload: "Confirm download",
      stop: "Stop",
      cancel: "Cancel",
      clearLog: "Clear log",
      project: "Project page",
      notFound: "not found",
      notInstalled: "Not installed",
      serviceRunning: "service running",
      serviceStopped: "service stopped",
      running: "running",
      notRunning: "not running",
      notFoundHint: "zapret was not found. Downloading puts it in the "
        + "launcher's data folder and configures the general list "
        + "automatically.",
      rootlessHint: "The zapret service is running, but its folder could not "
        + "be read. Choose the folder manually.",
      missingHint: "{count} launcher address(es) missing from {list}.",
      allHint: "All launcher addresses are already in {list}.",
      warning: "Uses unsigned third-party binaries (WinDivert). Antivirus may "
        + "flag them, Windows will ask for administrator rights, and the "
        + "network may briefly drop when zapret restarts.",
      clickDownload: "Click again to download the latest zapret release and "
        + "configure it.",
      confirmAgain: "Click again to confirm.",
      downloading: "Downloading zapret — confirm the administrator prompt…",
      applying: "Applying the list and starting zapret — confirm the "
        + "administrator prompt…",
      cancelling: "Cancelling…",
      cancelled: "Cancelled.",
      suggestTitle: "Something failed to load",
      suggestText: "{hosts} did not load. Add {what} to the list and start "
        + "zapret?",
      thisAddress: "this address",
      theseAddresses: "these addresses",
      suggestButton: "Start zapret and add the address",
      using: "Using {root}.",
      strategySet: "Strategy: {name}.",
      autoOn: "zapret will start together with the launcher.",
      autoOff: "zapret will not start automatically.",
      checkFailed: "Could not check zapret.",
      busy: "Another task is already running.",
      inspectFailed: "Could not inspect zapret.",
    },
    ru: {
      checking: "Проверяем…",
      notChecked: "Ещё не проверяли.",
      refresh: "Обновить",
      status: "Состояние",
      folder: "Папка",
      choose: "Выбрать…",
      open: "Открыть",
      strategy: "СТРАТЕГИЯ",
      autostart: "Запускать zapret вместе с лаунчером",
      start: "Запустить",
      startAgain: "Применить адреса снова",
      downloadStart: "Скачать и запустить",
      confirmDownload: "Подтвердить скачивание",
      stop: "Остановить",
      cancel: "Отмена",
      clearLog: "Очистить журнал",
      project: "Страница проекта",
      notFound: "не найден",
      notInstalled: "Не найден",
      serviceRunning: "служба запущена",
      serviceStopped: "служба остановлена",
      running: "запущен",
      notRunning: "не запущен",
      notFoundHint: "zapret не найден. При скачивании он попадёт в папку "
        + "данных лаунчера, а общий список настроится сам.",
      rootlessHint: "Служба zapret запущена, но её папку прочитать не "
        + "удалось. Выберите папку вручную.",
      missingHint: "{count} адрес(ов) лаунчера нет в {list}.",
      allHint: "Все адреса лаунчера уже есть в {list}.",
      warning: "Используются сторонние неподписанные файлы (WinDivert). "
        + "Антивирус может ругаться, Windows запросит права администратора, "
        + "а сеть ненадолго прервётся при перезапуске zapret.",
      clickDownload: "Нажмите ещё раз, чтобы скачать свежий zapret и "
        + "настроить его.",
      confirmAgain: "Нажмите ещё раз для подтверждения.",
      downloading: "Скачиваем zapret — подтвердите запрос администратора…",
      applying: "Применяем список и запускаем zapret — подтвердите запрос "
        + "администратора…",
      cancelling: "Отменяем…",
      cancelled: "Отменено.",
      suggestTitle: "Что-то не загрузилось",
      suggestText: "{hosts} не загрузились. Добавить {what} в список и "
        + "запустить zapret?",
      thisAddress: "этот адрес",
      theseAddresses: "эти адреса",
      suggestButton: "Запустить zapret и добавить адрес",
      using: "Используется {root}.",
      strategySet: "Стратегия: {name}.",
      autoOn: "zapret будет запускаться вместе с лаунчером.",
      autoOff: "zapret не будет запускаться сам.",
      checkFailed: "Не удалось проверить zapret.",
      busy: "Другая задача уже выполняется.",
      inspectFailed: "Не удалось проверить zapret.",
    },
  };

  const CSS = `
    .zp { display: flex; flex-direction: column; gap: 14px; }
    .zp-head { display: flex; align-items: center; gap: 12px; }
    .zp-title { font-size: 14px; font-weight: 600; color: var(--fg); }
    .zp-sub { font-size: 11.5px; color: var(--faint); margin-top: 2px; }
    .zp-head .btn { margin-left: auto; }
    .zp-card { display: flex; flex-direction: column; gap: 12px;
      padding: 16px; border: 1px solid var(--line); border-radius: 12px;
      background: var(--glass-card); }
    .zp-row { display: flex; align-items: flex-start; gap: 12px;
      flex-wrap: wrap; }
    .zp-row > div:first-child { flex: 1; min-width: 180px; }
    .zp-name { font-size: 13px; color: var(--fg); margin-bottom: 3px; }
    .zp-actions { display: flex; gap: 6px; align-items: center;
      flex-wrap: wrap; }
    .zp-path { display: flex; align-items: center; gap: 8px;
      padding: 8px 10px; border: 1px solid var(--line-soft);
      border-radius: 10px; background: rgba(255, 255, 255, .02);
      flex-wrap: wrap; }
    .zp-path code { font-family: var(--font-mono); font-size: 11.5px;
      color: var(--dim); overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; flex: 1; min-width: 120px; }
    .zp-check { display: flex; align-items: center; gap: 8px;
      font-size: 12.5px; color: var(--dim); }
    .zp-suggest { display: flex; align-items: flex-start; gap: 12px;
      padding: 12px; border: 1px solid var(--line); border-radius: 10px;
      background: rgba(255, 255, 255, .02); flex-wrap: wrap; }
    .zp-suggest > div { flex: 1; min-width: 160px; }
    .zp-warn { color: var(--warn); }
    .zp-statusline { margin: 0; min-height: 17px; }
    .zp-log { min-height: 96px; max-height: 200px; overflow-y: auto;
      font-family: var(--font-mono); font-size: 11.5px;
      white-space: pre-wrap; word-break: break-word; }
    .zp-foot { display: flex; gap: 6px; flex-wrap: wrap; }
    .zp .hidden { display: none !important; }
  `;

  function strings(api) {
    const state = (api && typeof api.state === "function" && api.state()) || {};
    return STRINGS[state.language === "ru" ? "ru" : "en"];
  }

  function fmt(text, values) {
    return String(text || "").replace(/\{(\w+)\}/g, (match, key) => (
      Object.prototype.hasOwnProperty.call(values, key)
        ? String(values[key]) : match));
  }

  function node(tag, cls, text) {
    const elem = document.createElement(tag);
    if (cls) elem.className = cls;
    if (text !== undefined) elem.textContent = text;
    return elem;
  }

  function button(api, cls, text) {
    const elem = api && typeof api.element === "function"
      ? api.element("button", cls, text) : node("button", cls, text);
    elem.type = "button";
    return elem;
  }

  function build(root, api, s) {
    const wrap = node("div", "zp");
    const head = node("div", "zp-head");
    const headText = node("div");
    headText.append(node("div", "zp-title", "Zapret"),
                    node("div", "zp-sub", s.checking));
    const refresh = button(api, "btn ghost", s.refresh);
    head.append(headText, refresh);

    const card = node("div", "zp-card");

    const row = node("div", "zp-row");
    const rowText = node("div");
    rowText.append(node("div", "zp-name", s.status),
                   node("p", "hint", s.notChecked));
    const actions = node("div", "zp-actions");
    const apply = button(api, "btn primary", s.start);
    const stop = button(api, "btn ghost hidden", s.stop);
    const cancel = button(api, "btn ghost hidden", s.cancel);
    actions.append(apply, stop, cancel);
    row.append(rowText, actions);

    const pathRow = node("div", "zp-path");
    const pathLabel = node("span", "path-label", s.folder);
    const pathText = node("code", "", "—");
    const pick = node("button", "link", s.choose);
    const open = node("button", "link", s.open);
    pick.type = "button";
    open.type = "button";
    pathRow.append(pathLabel, pathText, pick, open);

    const presetRow = node("label", "field hidden");
    presetRow.appendChild(node("span", "field-label", s.strategy));
    const preset = node("select", "input");
    presetRow.appendChild(preset);

    const autoLabel = node("label", "zp-check");
    const auto = node("input");
    auto.type = "checkbox";
    autoLabel.append(auto, node("span", "", s.autostart));

    const suggestRow = node("div", "zp-suggest hidden");
    const suggestText = node("div");
    suggestText.append(node("div", "zp-name", s.suggestTitle),
                       node("p", "hint", ""));
    const suggestButton = button(api, "btn primary", s.suggestButton);
    suggestRow.append(suggestText, suggestButton);

    const warning = node("p", "hint zp-warn", s.warning);

    const progress = node("div", "progress");
    const bar = node("div", "bar");
    progress.appendChild(bar);

    const status = node("p", "hint zp-statusline", s.notChecked);
    const log = node("div", "log console zp-log");

    const foot = node("div", "zp-foot");
    const clear = button(api, "btn ghost", s.clearLog);
    const site = button(api, "btn ghost", s.project);
    foot.append(clear, site);

    card.append(row, pathRow, presetRow, autoLabel, suggestRow, warning,
                progress, status, log, foot);
    wrap.append(head, card);
    root.appendChild(wrap);

    return {
      root: wrap, sub: headText.lastChild, refresh,
      apply, stop, cancel, pathText, pick, open, presetRow, preset,
      auto, suggestRow, suggestText: suggestText.lastChild, suggestButton,
      bar, status, log, clear, site, rowHint: rowText.lastChild,
    };
  }

  function mount(root, api) {
    const s = strings(api);
    if (api && typeof api.style === "function") api.style(CSS);
    const ui = build(root, api, s);

    const view = {
      status: null, suggest: [], loading: false, busy: false, task: "",
      confirm: false, confirmTimer: null, presetKey: "", lines: [],
      unmounted: false, poll: null,
    };

    const setStatus = (text, error = false) => {
      if (view.unmounted || !ui.status) return;
      ui.status.textContent = text;
      ui.status.classList.toggle("error", !!error);
      if (text) appendLog(text);
    };

    const appendLog = (line) => {
      const text = String(line || "").trim();
      if (!text) return;
      view.lines.push(text);
      if (view.lines.length > 2000) view.lines.splice(0, view.lines.length - 2000);
      ui.log.textContent = view.lines.join("\n");
      ui.log.scrollTop = ui.log.scrollHeight;
    };

    const setProgress = (done, total) => {
      if (!total) {
        ui.bar.style.width = "";
        ui.bar.classList.add("indeterminate");
        return;
      }
      ui.bar.classList.remove("indeterminate");
      ui.bar.style.width = `${Math.round((done / total) * 100)}%`;
    };

    const resetConfirm = () => {
      view.confirm = false;
      if (view.confirmTimer) {
        window.clearTimeout(view.confirmTimer);
        view.confirmTimer = null;
      }
      ui.apply.classList.remove("confirm");
      draw();
    };

    const active = (status = view.status) => !!status
      && (!!status.running || status.service === "running");

    const fillPresets = (status) => {
      const presets = (status && status.presets) || [];
      const key = presets.join("|");
      if (key !== view.presetKey) {
        view.presetKey = key;
        ui.preset.replaceChildren();
        for (const name of presets) {
          const option = node("option", "", name.replace(/\.bat$/i, ""));
          option.value = name;
          ui.preset.appendChild(option);
        }
      }
      const wanted = (status && status.preset) || "";
      if (wanted && ui.preset.value !== wanted) ui.preset.value = wanted;
    };

    function draw() {
      if (view.unmounted) return;
      const status = view.status;
      const busy = view.busy || !!(status && status.busy);
      const found = !!(status && status.found && status.root);
      const rootless = !!(status && status.found && !status.root);
      const isActive = found && active(status);

      ui.auto.checked = !!(status && status.auto);
      ui.auto.disabled = !status || busy;

      const suggested = (view.suggest || []).filter(Boolean);
      ui.suggestRow.classList.toggle("hidden", !suggested.length);
      if (suggested.length) {
        ui.suggestText.textContent = fmt(s.suggestText, {
          hosts: suggested.join(", "),
          what: suggested.length > 1 ? s.theseAddresses : s.thisAddress,
        });
      }
      ui.suggestButton.disabled = busy || !found;

      if (!status) {
        ui.sub.textContent = s.checking;
        ui.status.textContent = s.inspectFailed;
        ui.status.classList.add("error");
        ui.pathText.textContent = "—";
        ui.pathText.removeAttribute("title");
        ui.apply.textContent = s.start;
        ui.apply.disabled = true;
        ui.stop.classList.add("hidden");
        ui.cancel.classList.add("hidden");
        ui.pick.disabled = true;
        ui.open.disabled = true;
        ui.presetRow.classList.add("hidden");
        return;
      }

      const service = status.service || "absent";
      const strategy = status.strategy
        || (status.preset || "").replace(/\.bat$/i, "");
      const pieces = [];
      if (!found) pieces.push(status.service === "running"
        ? s.serviceRunning : s.notInstalled);
      else {
        pieces.push(String(status.version || "").trim()
          ? `zapret ${String(status.version).trim()}` : "zapret");
        if (service === "running") pieces.push(s.serviceRunning);
        else if (service === "stopped") pieces.push(s.serviceStopped);
        else if (status.running) pieces.push(s.running);
        else pieces.push(s.notRunning);
        if (strategy) pieces.push(strategy);
      }
      ui.sub.textContent = pieces.join(" · ");
      ui.rowHint.textContent = !found
        ? (status.service === "running" ? s.serviceRunning : s.notInstalled)
        : isActive
          ? (service === "running" ? s.serviceRunning : s.running)
          : s.notRunning;
      ui.status.classList.remove("error");

      if (!found) {
        ui.status.textContent = status.service === "running"
          ? s.rootlessHint : s.notFoundHint;
        ui.pathText.textContent = s.notFound;
        ui.pathText.removeAttribute("title");
      } else {
        const missing = (status.missing || []).length;
        const listName = (status.list_path || "").split(/[\\/]/).pop()
          || "list";
        ui.status.textContent = missing
          ? fmt(s.missingHint, { count: missing, list: listName })
          : fmt(s.allHint, { list: listName });
        ui.pathText.textContent = status.root;
        ui.pathText.title = status.root;
      }

      ui.apply.textContent = rootless
        ? s.start
        : !found
          ? (view.confirm ? s.confirmDownload : s.downloadStart)
          : isActive ? s.startAgain : s.start;
      ui.apply.classList.toggle("confirm", !!view.confirm);
      ui.apply.disabled = busy || rootless;

      ui.stop.classList.toggle("hidden", !isActive || busy);
      ui.stop.disabled = busy;
      ui.cancel.classList.toggle("hidden", !busy);
      ui.cancel.disabled = false;

      ui.pick.disabled = busy;
      ui.open.disabled = busy || !found;
      ui.presetRow.classList.toggle("hidden", !found);
      fillPresets(status);
      const serviceBound = service === "running" || service === "stopped";
      ui.preset.disabled = busy || !found || serviceBound;
      ui.preset.title = serviceBound
        ? "The zapret service starts the strategy saved in its own settings."
        : "";
    }

    const startPoll = () => {
      if (view.poll) return;
      view.poll = window.setInterval(async () => {
        if (!view.busy) {
          window.clearInterval(view.poll);
          view.poll = null;
          return;
        }
        const result = await api.call("status", {});
        if (view.unmounted) return;
        if (result && result.ok && result.status) {
          view.status = result.status;
          view.suggest = Array.isArray(result.suggest) ? result.suggest : [];
          if (!result.status.busy) {
            view.busy = false;
            window.clearInterval(view.poll);
            view.poll = null;
          }
          draw();
        }
      }, 2500);
    };

    async function refresh() {
      if (view.loading) return;
      view.loading = true;
      try {
        const result = await api.call("status", {});
        if (view.unmounted) return;
        if (result && result.ok && result.status) {
          view.status = result.status;
          view.suggest = Array.isArray(result.suggest) ? result.suggest : [];
          view.busy = !!result.status.busy;
          draw();
          if (view.busy) startPoll();
        } else {
          view.status = null;
          view.suggest = [];
          setStatus(String((result && result.error) || s.checkFailed), true);
        }
      } catch (err) {
        if (!view.unmounted) setStatus(String(err || s.checkFailed), true);
      } finally {
        view.loading = false;
        draw();
      }
    }

    async function apply(extra = "") {
      if (view.busy) return;
      const status = view.status || {};
      const needsDownload = !status.found;
      if (needsDownload && !view.confirm) {
        view.confirm = true;
        if (view.confirmTimer) window.clearTimeout(view.confirmTimer);
        view.confirmTimer = window.setTimeout(() => {
          view.confirm = false;
          view.confirmTimer = null;
          draw();
        }, 8000);
        setStatus(needsDownload ? s.clickDownload : s.confirmAgain);
        draw();
        return;
      }
      resetConfirm();
      const payload = { download: needsDownload, extra: String(extra || "") };
      view.busy = true;
      view.task = "apply";
      draw();
      setStatus(needsDownload ? s.downloading : s.applying);
      const result = await api.call("apply", payload);
      if (view.unmounted) return;
      if (!result || !result.ok) {
        view.busy = false;
        draw();
        setStatus(String((result && result.error) || s.busy), true);
        return;
      }
      startPoll();
    }

    async function stopTask() {
      if (view.busy) return;
      view.busy = true;
      view.task = "stop";
      draw();
      setStatus(s.cancelling);
      const result = await api.call("stop", {});
      if (view.unmounted) return;
      if (!result || !result.ok) {
        view.busy = false;
        draw();
        setStatus(String((result && result.error) || s.busy), true);
        return;
      }
      startPoll();
    }

    async function cancelTask() {
      await api.call("cancel", {});
      setStatus(s.cancelling);
    }

    async function pickFolder() {
      if (view.busy) return;
      const result = await api.call("pick_folder", {});
      if (view.unmounted) return;
      if (result && result.ok && result.status) {
        view.status = result.status;
        view.status.auto = ui.auto.checked;
        draw();
        setStatus(fmt(s.using, { root: result.status.root }));
      } else if (result && result.error) {
        setStatus(result.error, true);
      }
    }

    async function setPreset(value) {
      if (view.busy) return;
      const result = await api.call("set_preset", { value });
      if (view.unmounted) return;
      if (result && result.ok && result.status) {
        view.status = result.status;
        draw();
        setStatus(fmt(s.strategySet, {
          name: String(value || "").replace(/\.bat$/i, ""),
        }));
      } else if (result && result.error) {
        setStatus(result.error, true);
        draw();
      }
    }

    async function setAuto(value) {
      const result = await api.call("set_auto", { value: !!value });
      if (view.unmounted) return;
      if (result && result.ok) {
        if (view.status) view.status.auto = !!result.auto;
        setStatus(result.auto ? s.autoOn : s.autoOff);
      } else if (result && result.error) {
        setStatus(result.error, true);
      }
      draw();
    }

    function openTarget(kind) {
      api.call("open", { kind });
    }

    ui.refresh.addEventListener("click", () => refresh());
    ui.apply.addEventListener("click", () => apply());
    ui.suggestButton.addEventListener("click", () => apply(
      (view.suggest || []).join(" ")));
    ui.stop.addEventListener("click", stopTask);
    ui.cancel.addEventListener("click", cancelTask);
    ui.pick.addEventListener("click", pickFolder);
    ui.open.addEventListener("click", () => openTarget("folder"));
    ui.clear.addEventListener("click", () => {
      view.lines = [];
      ui.log.textContent = "";
    });
    ui.site.addEventListener("click", () => openTarget("site"));
    ui.preset.addEventListener("change", (event) => {
      setPreset(event.target.value);
    });
    ui.auto.addEventListener("change", (event) => {
      setAuto(event.target.checked);
    });

    const offEvent = typeof api.on === "function"
      ? api.on("zapret", (ev) => {
        const data = (ev && ev.data) || ev;
        if (view.unmounted || !data) return;
        if (data.kind === "log") appendLog(data.line);
        else if (data.kind === "progress") setProgress(data.done, data.total);
        else if (data.kind === "status") setStatus(String(data.text || ""),
                                                  !!data.error);
        else if (data.kind === "done") {
          view.busy = false;
          view.task = "";
          if (view.poll) {
            window.clearInterval(view.poll);
            view.poll = null;
          }
          if (data.status) {
            view.status = data.status;
            view.status.busy = false;
          }
          draw();
          if (data.ok && data.message) setStatus(data.message);
          else if (data.cancelled) setStatus(s.cancelled);
          else if (data.error) setStatus(data.error, true);
          else refresh();
        }
      })
      : null;

    refresh();
    return () => {
      view.unmounted = true;
      if (view.confirmTimer) window.clearTimeout(view.confirmTimer);
      if (view.poll) window.clearInterval(view.poll);
      if (typeof offEvent === "function") offEvent();
    };
  }

  NexiPlugins.register({
    mount,

    onPluginEvent(kind, data, api) {
      if (kind !== "zapret" || !data) return;
      if (data.kind === "done") {
        if (data.ok && data.message) api.status(data.message);
        else if (data.error && !data.cancelled) api.status(data.error, true);
      } else if (data.kind === "status" && data.text) {
        api.status(data.text, !!data.error);
      }
    },
  });
})();
