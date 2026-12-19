/* Prism — a Prism Launcher style workspace for Nexi instances.
   The plugin mounts into #prism-screen-host and talks to the existing bridge:
   every action below is a real Nexi launcher call, nothing is simulated. */
(function () {
  "use strict";

  const G = window;
  const bridge = (method, ...args) => G.call(method, ...args);

  /* ------------------------------------------------------------ tiny DOM kit */

  function h(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /* Dynamic text (instance names, file names, paths, dates) must never be
     touched by the launcher's Russian translation pass. */
  function skip(node) {
    if (node) node.setAttribute("data-i18n-skip", "");
    return node;
  }

  function setText(node, value) {
    skip(node);
    node.textContent = value === undefined || value === null ? "" : String(value);
    return node;
  }

  function icon(id, cls) {
    const svg = typeof G.iconNode === "function" ? G.iconNode(id) : h("span");
    if (cls) svg.classList.add(cls);
    return svg;
  }

  function fire(fn) {
    return (event) => {
      try {
        const out = fn(event);
        if (out && typeof out.catch === "function") {
          out.catch((err) => console.error("Prism action failed", err));
        }
      } catch (err) {
        console.error("Prism action failed", err);
      }
    };
  }

  /* cls: extra classes on top of .btn. label is static English text (the
     launcher's i18n observer translates it). title is an optional tooltip. */
  function button(cls, iconId, label, onClick, title) {
    const b = h("button", "btn" + (cls ? " " + cls : ""));
    b.type = "button";
    if (iconId) b.appendChild(icon(iconId));
    if (label) b.appendChild(h("span", null, label));
    if (title) b.title = title;
    if (onClick) b.addEventListener("click", fire(onClick));
    return b;
  }

  function iconButton(cls, iconId, title, onClick) {
    const b = h("button", "prism-icon-btn" + (cls ? " " + cls : ""));
    b.type = "button";
    if (title) {
      b.title = title;
      b.setAttribute("aria-label", title);
    }
    b.appendChild(icon(iconId));
    if (onClick) b.addEventListener("click", fire(onClick));
    return b;
  }

  function switchNode(on, title, onChange) {
    const b = h("button", "mod-switch" + (on ? " on" : ""));
    b.type = "button";
    b.setAttribute("role", "switch");
    b.setAttribute("aria-checked", on ? "true" : "false");
    if (title) b.title = title;
    b.addEventListener("click", fire(() => onChange(!b.classList.contains("on"))));
    return b;
  }

  function card(title) {
    const c = h("div", "prism-card");
    if (title) c.appendChild(h("div", "prism-card-title", title));
    return c;
  }

  function emptyBox(iconId, title, hint) {
    const box = h("div", "prism-empty");
    if (iconId) box.appendChild(icon(iconId));
    if (title) box.appendChild(h("strong", null, title));
    if (hint) box.appendChild(h("span", null, hint));
    return box;
  }

  function groupTitle(label, count) {
    const row = h("div", "prism-group-title");
    row.appendChild(h("span", null, label));
    const pill = h("span", "prism-group-count");
    setText(pill, String(count));
    row.appendChild(pill);
    return row;
  }

  function formatDate(epoch) {
    const seconds = Number(epoch) || 0;
    if (seconds <= 0) return "";
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return "";
    const S = api.state() || {};
    const locale = S.language === "ru" ? "ru-RU" : "en-US";
    try {
      return date.toLocaleString(locale, {
        day: "numeric", month: "short", year: "numeric",
        hour: "2-digit", minute: "2-digit",
      });
    } catch (err) {
      return date.toISOString().slice(0, 16).replace("T", " ");
    }
  }

  /* ------------------------------------------------------------- plugin state */

  const st = {
    mounted: false,
    screenActive: false,
    host: null,
    section: null,
    shell: null,
    tabEl: null,
    observer: null,

    hero: null,
    pagesNav: null,
    body: null,
    sidebarList: null,
    countEl: null,
    searchEl: null,

    slug: "",
    page: "overview",
    query: "",
    modQuery: "",
    resetScroll: false,

    contents: null,
    contentsSlug: "",
    loading: false,
    loadError: "",
    seq: 0,
    iconsFor: "",

    busyPlay: false,
    ops: new Set(),

    log: { source: "game", text: "", path: "", exists: false, loaded: false },
    logEl: null,
    logPre: null,
    logPathEl: null,
    logEmptyEl: null,
    logKey: "",
    logTimer: 0,
    logToken: 0,
    logStarting: false,
  };

  const PAGES = [
    { id: "overview", label: "Overview", icon: "i-profile" },
    { id: "mods", label: "Mods", icon: "i-mods", count: "mods" },
    { id: "resourcepacks", label: "Resource Packs", icon: "i-layers", count: "resourcepacks" },
    { id: "shaderpacks", label: "Shader Packs", icon: "i-spark", count: "shaderpacks" },
    { id: "datapacks", label: "Data Packs", icon: "i-archive", count: "datapacks" },
    { id: "worlds", label: "Worlds", icon: "i-world", count: "worlds" },
    { id: "screenshots", label: "Screenshots", icon: "i-image", count: "screenshots" },
    { id: "logs", label: "Logs", icon: "i-logs" },
    { id: "settings", label: "Settings", icon: "i-gear" },
  ];

  let refreshTimer = 0;
  let modsTimer = 0;

  function currentInstance() {
    const S = api.state() || {};
    const list = S.instances || [];
    return list.find((item) => item.slug === st.slug) || null;
  }

  /* --------------------------------------------------------------- messaging */

  function say(result, okFallback, errFallback) {
    if (result && result.ok) {
      G.setStatus(result.message || okFallback || "Done.");
    } else if (!(result && result.cancelled)) {
      G.setStatus((result && result.error) || errFallback || "Something went wrong.", true);
    }
  }

  async function ensureSelected(slug) {
    if (!slug) return false;
    const S = api.state() || {};
    if (S.selected === slug) return true;
    const res = await bridge("select", slug);
    if (res && res.state) {
      G.applyState(res.state);
      return true;
    }
    return false;
  }

  /* --------------------------------------------------------------- modal kit */

  const modalState = { node: null, onClose: null, keyHandler: null };

  function closeModal() {
    const node = modalState.node;
    if (!node) return;
    modalState.node = null;
    const onClose = modalState.onClose;
    modalState.onClose = null;
    if (modalState.keyHandler) {
      document.removeEventListener("keydown", modalState.keyHandler, true);
      modalState.keyHandler = null;
    }
    node.remove();
    if (typeof onClose === "function") {
      try { onClose(); } catch (err) { console.error(err); }
    }
  }

  function openModal(opts = {}) {
    closeModal();
    const backdrop = h("div", "prism-modal-backdrop");
    const box = h("div", "prism-modal" + (opts.wide ? " wide" : ""));
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    const head = h("div", "prism-modal-head");
    head.appendChild(h("h3", "prism-modal-title", opts.title || ""));
    const headClose = iconButton("", "i-x", "Close", () => closeModal());
    head.appendChild(headClose);
    const body = h("div", "prism-modal-body");
    const foot = h("div", "prism-modal-foot");
    box.append(head, body, foot);
    backdrop.appendChild(box);
    backdrop.addEventListener("mousedown", (event) => {
      if (event.target === backdrop) closeModal();
    });
    document.body.appendChild(backdrop);
    modalState.node = backdrop;
    modalState.onClose = opts.onClose || null;
    modalState.keyHandler = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        closeModal();
      }
    };
    document.addEventListener("keydown", modalState.keyHandler, true);
    requestAnimationFrame(() => {
      if (modalState.node === backdrop) backdrop.classList.add("show");
    });
    return { backdrop, box, body, foot, close: closeModal };
  }

  /* lines: strings are static English text (translated), { dynamic: "..." }
     entries are user data and stay untouched. */
  function fillLines(container, lines) {
    for (const line of lines || []) {
      if (line && typeof line === "object") {
        container.appendChild(setText(h("p", "prism-modal-text strong"), line.dynamic));
      } else {
        container.appendChild(h("p", "prism-modal-text", line));
      }
    }
  }

  function askConfirm(opts = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const modal = openModal({
        title: opts.title || "Confirm",
        onClose: () => finish(false),
      });
      fillLines(modal.body, opts.lines);
      if (opts.body) modal.body.appendChild(opts.body);
      modal.foot.appendChild(button("ghost", null, opts.cancelLabel || "Cancel", () => {
        finish(false);
        closeModal();
      }));
      const okButton = button(opts.danger ? "danger" : "primary", null,
        opts.okLabel || "Confirm", () => {
          finish(true);
          closeModal();
        });
      modal.foot.appendChild(okButton);
      okButton.focus();
    });
  }

  function promptDialog(opts = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const modal = openModal({
        title: opts.title || "Rename",
        onClose: () => finish(null),
      });
      if (opts.text) modal.body.appendChild(h("p", "prism-modal-text", opts.text));
      const input = h("input", "input prism-modal-input");
      input.type = "text";
      input.value = opts.value || "";
      input.spellcheck = false;
      if (opts.placeholder) input.placeholder = opts.placeholder;
      skip(input);
      modal.body.appendChild(input);
      const submit = () => {
        const value = input.value;
        finish(value);
        closeModal();
      };
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          submit();
        }
      });
      modal.foot.appendChild(button("ghost", null, "Cancel", () => {
        finish(null);
        closeModal();
      }));
      modal.foot.appendChild(button("primary", null, opts.okLabel || "Save", submit));
      requestAnimationFrame(() => {
        input.focus();
        const base = input.value;
        const dot = base.lastIndexOf(".");
        if (dot > 0) input.setSelectionRange(0, dot);
        else input.select();
      });
    });
  }

  /* --------------------------------------------------------------- play/stop */

  async function playInstance(slug, world = "") {
    if (!slug || st.busyPlay) return;
    const running = !!(G.isInstanceRunning && G.isInstanceRunning(slug));
    const starting = !!(G.isInstanceStarting && G.isInstanceStarting(slug));
    if (!world && (running || starting)) {
      G.setStatus("This instance is already running. Stop it first.");
      return;
    }
    if (world && running) {
      G.setStatus("This instance is already running. Stop it first.");
      return;
    }
    st.busyPlay = true;
    if (typeof G.markStarting === "function") G.markStarting(slug);
    renderHero();
    renderSidebarList();
    try {
      const ok = await ensureSelected(slug);
      if (!ok) {
        if (typeof G.clearStarting === "function") G.clearStarting(slug);
        G.setStatus("Could not start the game.", true);
        return;
      }
      const res = await bridge("play", world || "");
      if (!res || !res.ok) {
        if (typeof G.clearStarting === "function") G.clearStarting(slug);
        G.setStatus((res && res.error) || "Could not start the game.", true);
      } else {
        void G.refreshState();
      }
    } finally {
      st.busyPlay = false;
      renderHero();
      renderSidebarList();
    }
  }

  async function stopInstance(slug) {
    if (!slug || st.busyPlay) return;
    const running = !!(G.isInstanceRunning && G.isInstanceRunning(slug));
    const starting = !!(G.isInstanceStarting && G.isInstanceStarting(slug));
    if (!running && !starting) {
      G.setStatus("The game is not running.");
      return;
    }
    st.busyPlay = true;
    renderHero();
    G.setStatus("Stopping the game…");
    try {
      const res = await bridge("game_stop");
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not stop the game.", true);
      } else {
        if (typeof G.clearRunning === "function") G.clearRunning(slug);
        if (typeof G.clearStarting === "function") G.clearStarting(slug);
        G.setStatus(res.message || "Game stopped.");
      }
    } finally {
      st.busyPlay = false;
      renderHero();
      renderSidebarList();
    }
  }

  async function restartInstance(slug) {
    if (!slug || st.busyPlay) return;
    const running = !!(G.isInstanceRunning && G.isInstanceRunning(slug));
    const starting = !!(G.isInstanceStarting && G.isInstanceStarting(slug));
    if (!running && !starting) {
      G.setStatus("The game is not running.");
      return;
    }
    st.busyPlay = true;
    if (typeof G.clearRunning === "function") G.clearRunning(slug);
    if (typeof G.markStarting === "function") G.markStarting(slug);
    renderHero();
    renderSidebarList();
    G.setStatus("Restarting the game…");
    try {
      const ok = await ensureSelected(slug);
      if (!ok) {
        if (typeof G.clearStarting === "function") G.clearStarting(slug);
        G.setStatus("Could not restart the game.", true);
        return;
      }
      const res = await bridge("game_restart");
      if (!res || !res.ok) {
        if (typeof G.clearStarting === "function") G.clearStarting(slug);
        G.setStatus((res && res.error) || "Could not restart the game.", true);
      } else {
        void G.refreshState();
      }
    } finally {
      st.busyPlay = false;
      renderHero();
      renderSidebarList();
    }
  }

  /* ------------------------------------------------------- contents & enrich */

  async function loadContents(slug, opts = {}) {
    if (!slug) return;
    const quiet = !!opts.quiet;
    const seq = ++st.seq;
    if (!quiet || st.contentsSlug !== slug) {
      st.loading = true;
      if (!quiet) {
        renderPages();
        renderBody();
      }
    }
    const res = await bridge("profile_contents", slug);
    if (seq !== st.seq) return;
    st.loading = false;
    if (!st.mounted || st.slug !== slug) return;
    if (res && res.ok) {
      st.contents = res;
      st.contentsSlug = slug;
      st.loadError = "";
    } else {
      st.loadError = (res && res.error) || "Could not read the instance folder.";
      if (st.contentsSlug !== slug) {
        st.contents = null;
        st.contentsSlug = "";
      }
    }
    renderPages();
    renderBody();
    if (st.page === "logs") maybeStartLogs();
    if (res && res.ok) void enrichContents(slug, seq);
  }

  async function enrichContents(slug, seq) {
    const S = api.state() || {};
    if (S.selected === slug && st.iconsFor !== slug) {
      st.iconsFor = slug;
      bridge("resolve_mod_icons").then((res) => {
        if (!res || !res.ok) return;
        if (!st.mounted || st.slug !== slug || st.contentsSlug !== slug || !st.contents) return;
        const map = res.projects || {};
        let changed = false;
        for (const mod of st.contents.mods || []) {
          const info = map[mod.filename];
          if (!info) continue;
          if (info.title && info.title !== mod.title) { mod.title = info.title; changed = true; }
          if (info.icon_url && !mod.icon_url) { mod.icon_url = info.icon_url; changed = true; }
          if (!mod.project_id && info.project_id) { mod.project_id = info.project_id; changed = true; }
          if (!mod.slug && info.slug) { mod.slug = info.slug; changed = true; }
        }
        if (changed && seq === st.seq && st.page === "mods") renderBody();
      }).catch(() => {});
    }
    const res = await bridge("resolve_pack_icons", slug);
    if (!st.mounted || seq !== st.seq) return;
    if (!res || !res.ok || st.slug !== slug || st.contentsSlug !== slug || !st.contents) return;
    const packs = res.packs || {};
    let changed = false;
    for (const key of ["resourcepacks", "shaderpacks"]) {
      for (const entry of st.contents[key] || []) {
        const info = packs[entry.filename];
        if (!info) continue;
        if (info.title && info.title !== entry.title) { entry.title = info.title; changed = true; }
        if (info.icon_url && info.icon_url !== entry.icon_url) { entry.icon_url = info.icon_url; changed = true; }
      }
    }
    if (changed && (st.page === "resourcepacks" || st.page === "shaderpacks")) renderBody();
  }

  async function chooseInstance(slug) {
    if (!slug || !st.mounted) return;
    const same = slug === st.slug;
    if (same && st.contentsSlug === slug) return;
    stopLogs();
    st.log.text = "";
    st.log.path = "";
    st.log.exists = false;
    st.log.loaded = false;
    st.logPre = null;
    st.logEl = null;
    st.logPathEl = null;
    st.logEmptyEl = null;
    st.logKey = "";
    st.slug = slug;
    st.contents = null;
    st.contentsSlug = "";
    st.loadError = "";
    st.modQuery = "";
    st.iconsFor = "";
    st.resetScroll = true;
    st.seq += 1;
    renderSidebarList();
    renderHero();
    renderPages();
    renderBody();
    const S = api.state() || {};
    if (S.selected !== slug) {
      const res = await bridge("select", slug);
      if (res && res.state) G.applyState(res.state);
    }
    if (!st.mounted || st.slug !== slug) return;
    await loadContents(slug);
  }

  /* ------------------------------------------------------------ state events */

  function bodyHasFocus() {
    const active = document.activeElement;
    return !!(active && st.body && st.body.contains(active)
      && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
  }

  function syncAfterStateChange() {
    if (!st.mounted) return;
    const S = api.state() || {};
    const list = S.instances || [];
    if (!st.slug || !list.some((item) => item.slug === st.slug)) {
      const slug = (S.selected && list.some((item) => item.slug === S.selected))
        ? S.selected : (list[0] ? list[0].slug : "");
      if (slug !== st.slug) {
        if (slug && st.screenActive) {
          void chooseInstance(slug);
        } else {
          st.slug = slug || "";
          st.contents = null;
          st.contentsSlug = "";
          renderAll();
        }
        return;
      }
    }
    renderSidebarList();
    renderHero();
    if (!st.slug) return;
    if (st.contentsSlug !== st.slug && !st.loading) {
      void loadContents(st.slug, { quiet: true });
      return;
    }
    if (!bodyHasFocus()) {
      renderPages();
      renderBody();
    }
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      refreshTimer = 0;
      if (!st.mounted) return;
      await G.refreshState();
      if (!st.mounted) return;
      syncAfterStateChange();
    }, 200);
  }

  function scheduleContentsReload() {
    clearTimeout(modsTimer);
    modsTimer = setTimeout(() => {
      modsTimer = 0;
      if (!st.mounted || !st.slug || !st.screenActive) return;
      void loadContents(st.slug, { quiet: true });
    }, 280);
  }

  function onLauncherEvent(ev) {
    if (!st.mounted || !ev) return;
    const t = ev.t;
    if (t === "play" || t === "gameproc" || t === "busy") {
      renderHero();
      renderSidebarList();
    } else if (t === "refresh") {
      scheduleRefresh();
    } else if (t === "mods_changed") {
      scheduleContentsReload();
    }
  }

  /* ------------------------------------------------------------- shell render */

  function buildShell(hostEl) {
    hostEl.replaceChildren();
    const shell = h("div", "prism-shell");

    const side = h("aside", "prism-side");
    const head = h("div", "prism-side-head");
    const titleWrap = h("div", "prism-side-titlewrap");
    titleWrap.appendChild(h("h2", "prism-side-title", "Instances"));
    st.countEl = h("span", "prism-count");
    titleWrap.appendChild(st.countEl);
    head.appendChild(titleWrap);
    head.appendChild(iconButton("primary", "i-plus", "Add instance", () => {
      if (typeof G.openCreateModal === "function") G.openCreateModal();
    }));
    side.appendChild(head);

    const searchWrap = h("div", "prism-search");
    searchWrap.appendChild(icon("i-search"));
    const search = h("input", "prism-search-input");
    search.type = "search";
    search.placeholder = "Search instances";
    search.setAttribute("aria-label", "Search instances");
    search.addEventListener("input", () => {
      st.query = search.value;
      renderSidebarList();
    });
    searchWrap.appendChild(search);
    st.searchEl = search;
    side.appendChild(searchWrap);

    st.sidebarList = h("div", "prism-inst-list");
    side.appendChild(st.sidebarList);

    const main = h("section", "prism-main");
    st.hero = h("div", "prism-hero");
    st.pagesNav = h("nav", "prism-pagebar");
    st.body = h("div", "prism-body");
    main.append(st.hero, st.pagesNav, st.body);
    shell.append(side, main);
    hostEl.appendChild(shell);
    st.shell = shell;
  }

  function renderAll() {
    if (!st.mounted) return;
    renderSidebarList();
    renderHero();
    renderPages();
    renderBody();
  }

  function renderSidebarList() {
    if (!st.sidebarList) return;
    const S = api.state() || {};
    const all = S.instances || [];
    if (st.countEl) setText(st.countEl, String(all.length));
    st.sidebarList.replaceChildren();
    if (!all.length) {
      const empty = h("div", "prism-side-empty");
      empty.appendChild(h("strong", null, "No instances yet"));
      empty.appendChild(h("span", null, "Create one to get started."));
      st.sidebarList.appendChild(empty);
      return;
    }
    const query = st.query.trim().toLowerCase();
    const shown = query
      ? all.filter((item) => `${item.name || ""} ${item.base || ""} ${item.loader_label || ""}`
        .toLowerCase().includes(query))
      : all;
    if (!shown.length) {
      const empty = h("div", "prism-side-empty");
      empty.appendChild(h("span", null, "No matches"));
      st.sidebarList.appendChild(empty);
      return;
    }
    for (const inst of shown) {
      const row = h("button", "prism-inst" + (inst.slug === st.slug ? " active" : ""));
      row.type = "button";
      row.appendChild(G.avatarNode(inst.icon || "", inst.name || "", "prism-inst-avatar"));
      const text = h("div", "prism-inst-text");
      text.appendChild(setText(h("span", "prism-inst-name"), inst.name || inst.slug));
      const metaBits = [inst.base || inst.version || ""];
      if (inst.loader_label) metaBits.push(inst.loader_label);
      text.appendChild(setText(h("span", "prism-inst-meta"), metaBits.filter(Boolean).join(" · ")));
      row.appendChild(text);
      const running = !!(G.isInstanceRunning && G.isInstanceRunning(inst.slug));
      const starting = !!(G.isInstanceStarting && G.isInstanceStarting(inst.slug));
      if (running || starting) {
        const dot = h("span", "prism-dot" + (running ? " running" : " starting"));
        dot.title = starting ? "Starting…" : "Running";
        row.appendChild(dot);
      }
      row.addEventListener("click", fire(() => chooseInstance(inst.slug)));
      st.sidebarList.appendChild(row);
    }
  }

  function chip(key, value) {
    const c = h("span", "prism-chip");
    if (key) c.appendChild(h("span", "prism-chip-k", key));
    c.appendChild(setText(h("span", "prism-chip-v"), value));
    return c;
  }

  function renderHero() {
    if (!st.hero) return;
    st.hero.replaceChildren();
    const inst = currentInstance();
    if (!inst) {
      st.hero.hidden = true;
      st.hero.className = "prism-hero";
      return;
    }
    const hasMedia = !!inst.banner;
    st.hero.hidden = false;
    st.hero.className = "prism-hero" + (hasMedia ? " has-media" : "");
    if (hasMedia) {
      const media = h("div", "prism-hero-media");
      if (inst.banner_kind === "video") {
        const video = document.createElement("video");
        video.src = inst.banner;
        video.autoplay = true;
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.setAttribute("playsinline", "");
        video.setAttribute("muted", "");
        media.appendChild(video);
        try {
          const played = video.play();
          if (played && typeof played.catch === "function") played.catch(() => {});
        } catch (err) { /* autoplay blocked: the poster frame stays */ }
      } else {
        const img = new Image();
        img.alt = "";
        img.decoding = "async";
        img.draggable = false;
        img.src = inst.banner;
        media.appendChild(img);
      }
      st.hero.appendChild(media);
    }

    const content = h("div", "prism-hero-content");
    content.appendChild(G.avatarNode(inst.icon || "", inst.name || "", "prism-hero-icon"));
    const text = h("div", "prism-hero-text");
    text.appendChild(setText(h("h2", "prism-hero-name"), inst.name || inst.slug));

    const chips = h("div", "prism-chips");
    chips.appendChild(chip("Minecraft", inst.base || inst.version || "—"));
    const loaderText = (inst.loader_label || "Fabric")
      + (inst.loader_version ? ` ${inst.loader_version}` : "");
    chips.appendChild(chip("Loader", loaderText));
    chips.appendChild(chip("Memory", `${inst.ram} GB`));
    text.appendChild(chips);
    content.appendChild(text);

    const running = !!(G.isInstanceRunning && G.isInstanceRunning(inst.slug));
    const starting = !!(G.isInstanceStarting && G.isInstanceStarting(inst.slug));
    const actions = h("div", "prism-hero-actions");
    if (running || starting) {
      const stateChip = h("span", "prism-state-chip" + (running ? " running" : " starting"));
      stateChip.appendChild(h("span", "prism-state-dot"));
      stateChip.appendChild(h("span", null, starting ? "Starting…" : "Running"));
      actions.appendChild(stateChip);
    }
    const slug = inst.slug;
    const playLabel = (st.busyPlay || starting) ? "Starting…" : (running ? "Running" : "Play");
    const playBtn = button("primary play", "i-play", playLabel, () => playInstance(slug));
    if (running || starting) playBtn.classList.add("is-live");
    actions.appendChild(playBtn);
    actions.appendChild(button("ghost", "i-stop", "Stop", () => stopInstance(slug), "Stop the game"));
    actions.appendChild(button("ghost", "i-refresh", "Restart", () => restartInstance(slug), "Restart the game"));
    content.appendChild(actions);
    st.hero.appendChild(content);
  }

  function renderPages() {
    if (!st.pagesNav) return;
    st.pagesNav.replaceChildren();
    const inst = currentInstance();
    if (!inst) {
      st.pagesNav.hidden = true;
      return;
    }
    st.pagesNav.hidden = false;
    const hasContents = st.contentsSlug === st.slug && !!st.contents;
    const contents = hasContents ? st.contents : null;
    for (const def of PAGES) {
      const b = h("button", "prism-page-tab" + (st.page === def.id ? " active" : ""));
      b.type = "button";
      b.appendChild(icon(def.icon));
      b.appendChild(h("span", null, def.label));
      if (def.count && contents) {
        const list = contents[def.count] || [];
        const pill = h("span", "prism-page-count");
        setText(pill, String((contents.counts && contents.counts[def.count]) ?? list.length));
        b.appendChild(pill);
      }
      b.addEventListener("click", fire(() => setPage(def.id)));
      st.pagesNav.appendChild(b);
    }
  }

  function setPage(id) {
    if (!PAGES.some((def) => def.id === id)) return;
    if (st.page === id) return;
    stopLogs();
    st.page = id;
    st.logKey = "";
    st.logPre = null;
    st.logEl = null;
    st.logPathEl = null;
    st.logEmptyEl = null;
    st.resetScroll = true;
    renderPages();
    renderBody();
  }

  function renderBody() {
    if (!st.body) return;
    const inst = currentInstance();
    /* The logs page owns a live scrolling <pre>; incidental refreshes must not
       tear it down. Only a page/source/instance switch rebuilds it. */
    if (inst && st.page === "logs" && st.logKey === `${inst.slug}|${st.log.source}`
        && st.logPre && st.logPre.isConnected && st.body.contains(st.logPre)) {
      if (st.logPathEl) setText(st.logPathEl, st.log.path || "");
      paintLogInfo();
      return;
    }

    const active = document.activeElement;
    const wasModSearch = !!(active && active.classList && active.classList.contains("prism-mod-search"));
    const caret = wasModSearch && typeof active.selectionStart === "number" ? active.selectionStart : 0;
    const scroll = st.resetScroll ? 0 : st.body.scrollTop;
    st.resetScroll = false;

    st.body.replaceChildren();
    st.body.classList.remove("is-log");
    st.logEl = null;
    st.logPathEl = null;
    st.logEmptyEl = null;
    if (st.page !== "logs") {
      st.logKey = "";
      st.logPre = null;
    }
    if (!inst) return;

    const needsContents = st.page !== "overview" && st.page !== "settings";
    if (needsContents && st.contentsSlug !== st.slug) {
      st.logKey = "";
      st.logPre = null;
      if (st.loadError && !st.loading) {
        const box = h("div", "prism-empty prism-error");
        box.appendChild(icon("i-alert"));
        box.appendChild(setText(h("strong", null), st.loadError));
        box.appendChild(button("ghost sm", "i-refresh", "Retry", () => loadContents(st.slug)));
        st.body.appendChild(box);
      } else {
        const box = h("div", "prism-empty");
        box.appendChild(icon("i-spinner"));
        box.appendChild(h("span", null, "Loading…"));
        st.body.appendChild(box);
      }
      return;
    }

    switch (st.page) {
      case "overview": renderOverviewPage(st.body, inst); break;
      case "mods": renderModsPage(st.body, inst); break;
      case "resourcepacks": renderResourcePacksPage(st.body, inst); break;
      case "shaderpacks": renderShaderPacksPage(st.body, inst); break;
      case "datapacks": renderDataPacksPage(st.body, inst); break;
      case "worlds": renderWorldsPage(st.body, inst); break;
      case "screenshots": renderScreenshotsPage(st.body, inst); break;
      case "logs":
        st.body.classList.add("is-log");
        renderLogsPage(st.body, inst);
        break;
      case "settings": renderSettingsPage(st.body, inst); break;
      default: renderOverviewPage(st.body, inst); break;
    }

    if (st.page !== "logs") {
      st.body.scrollTop = scroll;
    }
    if (wasModSearch) {
      const next = st.body.querySelector(".prism-mod-search");
      if (next) {
        next.focus();
        try { next.setSelectionRange(caret, caret); } catch (err) { /* search inputs differ */ }
      }
    }
    if (st.page === "logs") maybeStartLogs();
  }

  /* -------------------------------------------------------------- overview */

  function accountFor(inst) {
    const S = api.state() || {};
    const accounts = S.accounts || [];
    if (inst.account) {
      const own = accounts.find((acc) => acc.id === inst.account);
      if (own) return own;
    }
    if (S.active_account) {
      const active = accounts.find((acc) => acc.id === S.active_account);
      if (active) return active;
    }
    return null;
  }

  function addFact(grid, key, value, opts = {}) {
    const fact = h("div", "prism-fact" + (opts.wide ? " wide" : ""));
    fact.appendChild(h("span", "prism-fact-k", key));
    const v = h("div", "prism-fact-v" + (opts.mono ? " mono" : ""));
    if (opts.static) {
      v.textContent = value;
    } else {
      setText(v, value);
    }
    fact.appendChild(v);
    grid.appendChild(fact);
    return fact;
  }

  function renderOverviewPage(page, inst) {
    const wrap = h("div", "prism-page prism-overview");

    const info = card("Instance");
    const grid = h("div", "prism-facts");
    addFact(grid, "Minecraft", inst.base || inst.version || "—");
    addFact(grid, "Loader", (inst.loader_label || "Fabric")
      + (inst.loader_version ? ` ${inst.loader_version}` : ""));
    addFact(grid, "Memory", `${inst.ram} GB`);
    addFact(grid, "Playtime", G.formatPlaytime ? G.formatPlaytime(inst.playtime || 0) : `${inst.playtime || 0} s`);
    const lastFact = addFact(grid, "Last played", "");
    const lastValue = lastFact.querySelector(".prism-fact-v");
    if (Number(inst.last_played) > 0) {
      setText(lastValue, formatDate(inst.last_played));
    } else {
      skip(lastValue);
      lastValue.removeAttribute("data-i18n-skip");
      lastValue.textContent = "Never";
    }
    const acc = accountFor(inst);
    const S = api.state() || {};
    if (acc) {
      addFact(grid, "Account", acc.name || acc.id || "");
    } else if ((S.accounts || []).length) {
      addFact(grid, "Account", "Active account", { static: true });
    } else {
      addFact(grid, "Account", "No account selected", { static: true });
    }
    const folderFact = h("div", "prism-fact wide");
    folderFact.appendChild(h("span", "prism-fact-k", "Game folder"));
    const folderValue = h("div", "prism-fact-v mono prism-fact-folder");
    folderValue.appendChild(setText(h("span", "prism-fact-path"), inst.path || ""));
    folderValue.appendChild(iconButton("", "i-folder", "Open folder", () => openGameFolder(inst)));
    folderFact.appendChild(folderValue);
    grid.appendChild(folderFact);
    info.appendChild(grid);
    wrap.appendChild(info);

    const actions = card("Actions");
    const grid2 = h("div", "prism-actions-grid");
    grid2.append(
      button("ghost", "i-edit", "Edit profile", () => openEditFor(inst)),
      button("ghost", "i-copy", "Duplicate", () => duplicateInstance(inst)),
      button("ghost", "i-check", "Verify files", () => verifyInstance(inst)),
      button("ghost", "i-archive", "Backup worlds", () => backupWorlds(inst)),
      button("ghost", "i-external", "Export profile", () => exportInstance(inst)),
      button("ghost", "i-folder", "Open folder", () => openGameFolder(inst)),
      button("danger", "i-trash", "Delete", () => deleteInstance(inst)),
    );
    actions.appendChild(grid2);
    wrap.appendChild(actions);

    page.appendChild(wrap);
  }

  async function openEditFor(inst) {
    if (!(await ensureSelected(inst.slug))) return;
    if (typeof G.openEditProfile === "function") G.openEditProfile();
  }

  async function openGameFolder(inst) {
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("open", "game");
    if (res && res.ok === false) {
      G.setStatus((res && res.error) || "Could not open the folder.", true);
    }
  }

  async function openInstanceFolder(inst, folder) {
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("open_instance", folder);
    if (res && res.ok === false && res.error) G.setStatus(res.error, true);
    else if (res && res.ok === false) G.setStatus("Could not open the folder.", true);
  }

  async function browseMods(kind, inst) {
    if (!(await ensureSelected(inst.slug))) return;
    if (typeof G.openBrowser === "function") G.openBrowser(kind);
  }

  async function duplicateInstance(inst) {
    if (st.ops.has("duplicate")) return;
    st.ops.add("duplicate");
    G.setStatus("Duplicating instance:");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      const res = await bridge("duplicate_profile");
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not duplicate the instance.", true);
        return;
      }
      if (res.state) G.applyState(res.state);
      if (res.message) G.setStatus(res.message);
      const S = api.state() || {};
      const nextSlug = S.selected || "";
      if (nextSlug && st.mounted) {
        st.slug = "";
        await chooseInstance(nextSlug);
      } else {
        renderAll();
      }
    } finally {
      st.ops.delete("duplicate");
    }
  }

  async function verifyInstance(inst) {
    if (st.ops.has("verify")) return;
    st.ops.add("verify");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      G.setStatus(`Checking files for "${inst.name}":`);
      const res = await bridge("verify_files");
      if (!res || !res.ok) {
        if (res && res.cancelled) {
          if (res.error) G.setStatus(res.error);
        } else {
          G.setStatus((res && res.error) || "Could not verify the files.", true);
        }
        return;
      }
      G.setStatus(res.message || "Files verified.");
      await G.refreshState();
      if (st.mounted && st.slug === inst.slug) renderHero();
    } finally {
      st.ops.delete("verify");
    }
  }

  async function backupWorlds(inst) {
    if (st.ops.has("backup")) return;
    st.ops.add("backup");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      G.setStatus(`Backing up worlds of "${inst.name}":`);
      const res = await bridge("backup_worlds");
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not back up the worlds.", true);
        return;
      }
      G.setStatus(res.message || "Worlds backed up.");
    } finally {
      st.ops.delete("backup");
    }
  }

  async function exportInstance(inst) {
    if (st.ops.has("export")) return;
    st.ops.add("export");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      G.setStatus("Exporting profile:");
      const res = await bridge("export_profile");
      if (!res || !res.ok) {
        if (res && res.cancelled) return;
        G.setStatus((res && res.error) || "Could not export the profile.", true);
        return;
      }
      G.setStatus(res.message || (res.path ? `Exported to ${res.path}` : "Profile exported."));
    } finally {
      st.ops.delete("export");
    }
  }

  async function deleteInstance(inst) {
    const ok = await askConfirm({
      title: "Delete instance",
      lines: [
        { dynamic: inst.name || inst.slug },
        "Its worlds and files go away. This cannot be undone.",
      ],
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    if (st.ops.has("delete")) return;
    st.ops.add("delete");
    try {
      const res = await bridge("delete", inst.slug);
      if (res && res.error) {
        G.setStatus(res.error, true);
        return;
      }
      if (res && res.state) G.applyState(res.state);
      if (res && res.message) G.setStatus(res.message);
      if (!st.mounted) return;
      const S = api.state() || {};
      const list = S.instances || [];
      if (st.slug === inst.slug) {
        const nextSlug = (S.selected && list.some((item) => item.slug === S.selected))
          ? S.selected : (list[0] ? list[0].slug : "");
        if (nextSlug) {
          st.slug = "";
          await chooseInstance(nextSlug);
        } else {
          stopLogs();
          st.slug = "";
          st.contents = null;
          st.contentsSlug = "";
          renderAll();
        }
      } else {
        renderSidebarList();
      }
    } finally {
      st.ops.delete("delete");
    }
  }

  /* ------------------------------------------------------------------ mods */

  function sourceLabel(source) {
    return source === "curseforge" ? "CurseForge" : "Modrinth";
  }

  function renderModsPage(page, inst) {
    const wrap = h("div", "prism-page prism-mods");
    const toolbar = h("div", "prism-toolbar");
    const search = h("input", "input prism-mod-search");
    search.type = "search";
    search.placeholder = "Search mods";
    search.setAttribute("aria-label", "Search mods");
    search.value = st.modQuery;
    search.addEventListener("input", () => {
      st.modQuery = search.value;
      paintModRows(list, inst);
    });
    toolbar.appendChild(search);
    toolbar.appendChild(h("div", "prism-toolbar-spacer"));
    toolbar.appendChild(button("ghost", "i-refresh", "Update all", () => updateAllMods(inst)));
    toolbar.appendChild(button("ghost", "i-plus", "Browse", () => browseMods("mod", inst)));
    toolbar.appendChild(button("ghost", "i-folder", "Open folder", () => openInstanceFolder(inst, "mods")));
    wrap.appendChild(toolbar);

    const list = h("div", "prism-list");
    wrap.appendChild(list);
    paintModRows(list, inst);
    page.appendChild(wrap);
  }

  function paintModRows(list, inst) {
    list.replaceChildren();
    const mods = (st.contents && st.contents.mods) || [];
    if (!mods.length) {
      list.appendChild(emptyBox("i-mods", "No mods installed.",
        "Browse Modrinth or drop jar files into the mods folder."));
      return;
    }
    const q = st.modQuery.trim().toLowerCase();
    const shown = q
      ? mods.filter((mod) => `${mod.title || ""} ${mod.filename || ""} ${mod.slug || ""} ${mod.project_id || ""}`
        .toLowerCase().includes(q))
      : mods;
    if (!shown.length) {
      list.appendChild(emptyBox(null, "No matches", null));
      return;
    }
    for (const mod of shown) list.appendChild(buildModRow(mod, inst));
  }

  function buildModRow(mod, inst) {
    const on = mod.enabled !== false;
    const row = h("div", "prism-row prism-mod-row" + (on ? "" : " off"));
    const title = mod.title || mod.filename || "Mod";
    if (typeof G.modAvatar === "function") row.appendChild(G.modAvatar(mod));
    else row.appendChild(G.avatarNode(mod.icon_url || mod.icon || "", title, "prism-row-icon"));
    const text = h("div", "prism-row-text");
    text.appendChild(setText(h("span", "prism-row-title"), title));
    const bits = [];
    if (mod.version) bits.push(mod.version);
    bits.push(sourceLabel(mod.source));
    if (mod.size) bits.push(G.fmtSize ? G.fmtSize(mod.size) : `${mod.size} B`);
    if (mod.broken) bits.push("broken");
    text.appendChild(setText(h("span", "prism-row-meta"), bits.join(" · ")));
    row.appendChild(text);

    const actions = h("div", "prism-row-actions");
    actions.appendChild(iconButton("", "i-refresh", "Update mod", () => updateMod(mod, inst)));
    actions.appendChild(iconButton("danger", "i-trash", "Delete mod", () => uninstallMod(mod, inst)));
    actions.appendChild(switchNode(on, on ? "Disable this mod" : "Enable this mod",
      (next) => toggleMod(mod, next, inst)));
    row.appendChild(actions);
    return row;
  }

  async function updateAllMods(inst) {
    if (st.ops.has("mods-all")) return;
    st.ops.add("mods-all");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      G.setStatus("Checking installed mods:");
      const res = await bridge("mods_update_all", inst.loader || "any", inst.slug);
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not update the mods.", true);
        return;
      }
      G.setStatus(res.message || "Mods updated.");
      await G.refreshState();
      if (st.mounted && st.slug === inst.slug) {
        await loadContents(inst.slug, { quiet: true });
      }
    } finally {
      st.ops.delete("mods-all");
    }
  }

  async function toggleMod(mod, enabled, inst) {
    if (mod._busy) return;
    mod._busy = true;
    const slug = inst.slug;
    G.setStatus(`${enabled ? "Enabling" : "Disabling"} ${mod.title || mod.filename}:`);
    try {
      const res = await bridge("mods_toggle", mod.filename, enabled, slug);
      if (!st.mounted || st.slug !== slug) return;
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not switch the mod.", true);
        renderBody();
        return;
      }
      if (res.enabled !== undefined) mod.enabled = res.enabled !== false;
      if (res.filename) mod.filename = res.filename;
      if (res.message) G.setStatus(res.message);
      await loadContents(slug, { quiet: true });
    } finally {
      mod._busy = false;
    }
  }

  async function updateMod(mod, inst) {
    if (mod._busy) return;
    if (!mod.project_id) {
      G.setStatus("This mod is not linked to a download source, so it cannot be updated automatically.", true);
      return;
    }
    mod._busy = true;
    const slug = inst.slug;
    G.setStatus(`Downloading ${mod.title || mod.filename}:`);
    try {
      const res = await bridge("mods_update", mod.project_id, inst.loader || "any",
        mod.slug || "", "", mod.source || "modrinth", slug);
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not update the mod.", true);
        return;
      }
      G.setStatus(res.message || (res.unchanged ? "Mods updated." : "Mods updated."));
      await G.refreshState();
      if (st.mounted && st.slug === slug) await loadContents(slug, { quiet: true });
    } finally {
      mod._busy = false;
    }
  }

  async function uninstallMod(mod, inst) {
    if (mod._busy) return;
    const ok = await askConfirm({
      title: "Delete mod",
      lines: [
        { dynamic: mod.title || mod.filename },
        "Delete the mod from this instance?",
      ],
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const slug = inst.slug;
    mod._busy = true;
    try {
      const res = await bridge("mods_uninstall", mod.project_id || "", mod.filename || "", slug);
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not remove the mod.", true);
        return;
      }
      G.setStatus(res.message || "Mod removed.");
      await G.refreshState();
      if (st.mounted && st.slug === slug) await loadContents(slug, { quiet: true });
    } finally {
      mod._busy = false;
    }
  }

  /* ----------------------------------------------------------------- packs */

  function packEntriesFor(kind) {
    const c = st.contents || {};
    const entries = c[kind] || [];
    const cfg = c.packs && c.packs.ok !== false ? c.packs : {};
    const byName = new Map(entries.map((entry) => [entry.filename, entry]));
    const enabled = [];
    const used = new Set();
    if (kind === "shaderpacks") {
      const active = cfg.shader || "";
      const entry = byName.get(active);
      if (entry) {
        enabled.push(entry);
        used.add(entry.filename);
      }
    } else {
      for (const item of cfg.order || []) {
        const file = item && typeof item === "string" ? item : (item && item.file) || "";
        const entry = byName.get(file);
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

  function applyPacksLocal(kind, enabledFilesTopFirst) {
    const c = st.contents;
    if (!c) return;
    if (!c.packs || typeof c.packs !== "object") c.packs = {};
    c.packs.ok = true;
    if (kind === "shaderpacks") {
      c.packs.shader = enabledFilesTopFirst[0] || "";
    } else {
      c.packs.order = enabledFilesTopFirst.slice().reverse().map((file) => ({ file }));
    }
  }

  function removeFrom(list, value) {
    const index = list.indexOf(value);
    if (index >= 0) list.splice(index, 1);
  }

  async function savePacks(slug, packKind, enabledFilesTopFirst, disabledFiles) {
    const entries = [];
    for (const file of enabledFilesTopFirst.slice().reverse()) entries.push({ file, enabled: true });
    for (const file of disabledFiles) entries.push({ file, enabled: false });
    const res = await bridge("packs_save", slug, packKind, entries);
    if (!res || !res.ok) {
      G.setStatus((res && res.error) || "Could not save the pack list.", true);
      return res;
    }
    if (res.message) G.setStatus(res.message);
    return res;
  }

  function buildPackRow(kind, entry, on, inst, opts = {}) {
    const row = h("div", "prism-row prism-pack-row" + (on ? "" : " off"));
    const title = entry.title || entry.name || entry.filename || "Pack";
    row.appendChild(G.avatarNode(entry.icon_url || "", title, "prism-row-icon"));
    const text = h("div", "prism-row-text");
    text.appendChild(setText(h("span", "prism-row-title"), title));
    const bits = [];
    if (entry.kind === "folder") bits.push("folder");
    if (entry.size) bits.push(G.fmtSize ? G.fmtSize(entry.size) : `${entry.size} B`);
    if (entry.modified) bits.push(entry.modified);
    text.appendChild(setText(h("span", "prism-row-meta"), bits.join(" · ")));
    row.appendChild(text);

    const actions = h("div", "prism-row-actions");
    if (on && opts.reorder) {
      const up = iconButton("", "i-chev", "Move up", () => movePack(kind, entry.filename, -1, inst));
      const upIcon = up.firstChild;
      if (upIcon && upIcon.style) upIcon.style.transform = "rotate(180deg)";
      actions.appendChild(up);
      actions.appendChild(iconButton("", "i-chev", "Move down", () => movePack(kind, entry.filename, 1, inst)));
    }
    const dir = opts.dir;
    actions.appendChild(iconButton("", "i-folder", "Open folder", () => packAction(dir, "open", entry, "", inst)));
    actions.appendChild(iconButton("", "i-edit", "Rename", () => renamePackFlow(kind, dir, entry, inst)));
    actions.appendChild(iconButton("", "i-copy", "Duplicate", () => packAction(dir, "duplicate", entry, "", inst)));
    actions.appendChild(iconButton("danger", "i-trash", "Delete", () => deletePackFlow(kind, dir, entry, inst)));
    const noun = kind === "datapacks" ? "datapack" : "pack";
    actions.appendChild(switchNode(on, on ? `Disable this ${noun}` : `Enable this ${noun}`,
      (next) => togglePackOrDatapack(kind, entry, next, inst)));
    row.appendChild(actions);
    return row;
  }

  async function packAction(dir, action, entry, name, inst) {
    const args = [inst.slug, dir, action, entry.filename];
    if (action === "rename") args.push(name);
    const res = await bridge("pack_action", ...args);
    if (!res || !res.ok) {
      if (action !== "open" || (res && res.error)) {
        if (!(res && res.cancelled)) {
          G.setStatus((res && res.error) || "Could not complete the action.", true);
        }
      }
      return res;
    }
    if (res.message) G.setStatus(res.message);
    return res;
  }

  async function reloadPackContents(inst) {
    if (st.mounted && st.slug === inst.slug) await loadContents(inst.slug, { quiet: true });
  }

  async function renamePackFlow(kind, dir, entry, inst) {
    const current = entry.filename || entry.title || "";
    const next = await promptDialog({
      title: "Rename",
      text: "Enter a new name.",
      value: current,
    });
    if (next === null) return;
    const name = String(next).trim();
    if (!name || name === current) return;
    const res = await packAction(dir, "rename", entry, name, inst);
    if (res && res.ok) await reloadPackContents(inst);
  }

  async function deletePackFlow(kind, dir, entry, inst) {
    const ok = await askConfirm({
      title: "Delete pack",
      lines: [
        { dynamic: entry.title || entry.filename },
        "Delete this pack from the instance?",
      ],
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const res = await packAction(dir, "delete", entry, "", inst);
    if (res && res.ok) {
      await reloadPackContents(inst);
      void G.refreshState();
    }
  }

  async function togglePackOrDatapack(kind, entry, next, inst) {
    if (kind === "datapacks") {
      const res = await bridge("pack_toggle", inst.slug, "datapack", entry.filename, next);
      if (!st.mounted || st.slug !== inst.slug) return;
      if (!res || !res.ok) {
        G.setStatus((res && res.error) || "Could not complete the action.", true);
        renderBody();
        return;
      }
      entry.enabled = res.enabled !== undefined ? !!res.enabled : next;
      if (res.message) G.setStatus(res.message);
      renderBody();
      return;
    }
    await togglePack(kind, entry, next, inst);
  }

  async function togglePack(kind, entry, on, inst) {
    const slug = inst.slug;
    const { enabled, disabled } = packEntriesFor(kind);
    const enabledFiles = enabled.map((item) => item.filename);
    const disabledFiles = disabled.map((item) => item.filename);
    const packKind = kind === "shaderpacks" ? "shader" : "resourcepack";
    if (on) {
      if (kind === "shaderpacks") {
        enabledFiles.length = 0;
        enabledFiles.push(entry.filename);
        removeFrom(disabledFiles, entry.filename);
      } else {
        removeFrom(enabledFiles, entry.filename);
        enabledFiles.unshift(entry.filename);
        removeFrom(disabledFiles, entry.filename);
      }
    } else {
      removeFrom(enabledFiles, entry.filename);
      if (!disabledFiles.includes(entry.filename)) disabledFiles.push(entry.filename);
    }
    const res = await savePacks(slug, packKind, enabledFiles, disabledFiles);
    if (!st.mounted || st.slug !== slug) return;
    if (!res || !res.ok) {
      renderBody();
      return;
    }
    applyPacksLocal(kind, enabledFiles);
    renderBody();
  }

  async function movePack(kind, filename, delta, inst) {
    const slug = inst.slug;
    const { enabled, disabled } = packEntriesFor(kind);
    const files = enabled.map((item) => item.filename);
    const index = files.indexOf(filename);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= files.length) return;
    [files[index], files[target]] = [files[target], files[index]];
    const disabledFiles = disabled.map((item) => item.filename);
    const res = await savePacks(slug, "resourcepack", files, disabledFiles);
    if (!st.mounted || st.slug !== slug) return;
    if (!res || !res.ok) {
      renderBody();
      return;
    }
    applyPacksLocal(kind, files);
    renderBody();
  }

  function renderPackToolbar(inst, browseKind, folder) {
    const toolbar = h("div", "prism-toolbar");
    toolbar.appendChild(button("ghost", "i-plus", "Browse", () => browseMods(browseKind, inst)));
    toolbar.appendChild(button("ghost", "i-folder", "Open folder", () => openInstanceFolder(inst, folder)));
    return toolbar;
  }

  function renderResourcePacksPage(page, inst) {
    const wrap = h("div", "prism-page prism-packs");
    wrap.appendChild(renderPackToolbar(inst, "resourcepack", "resourcepacks"));
    const { enabled, disabled } = packEntriesFor("resourcepacks");
    if (!enabled.length && !disabled.length) {
      wrap.appendChild(emptyBox("i-layers", "No resource packs installed.",
        "Browse Modrinth or drop zip files into the resourcepacks folder."));
      page.appendChild(wrap);
      return;
    }
    if (enabled.length) {
      wrap.appendChild(groupTitle("Enabled", enabled.length));
      const list = h("div", "prism-list");
      for (const entry of enabled) {
        list.appendChild(buildPackRow("resourcepacks", entry, true, inst,
          { dir: "resourcepacks", reorder: true }));
      }
      wrap.appendChild(list);
    }
    if (disabled.length) {
      wrap.appendChild(groupTitle("Disabled", disabled.length));
      const list = h("div", "prism-list");
      for (const entry of disabled) {
        list.appendChild(buildPackRow("resourcepacks", entry, false, inst,
          { dir: "resourcepacks" }));
      }
      wrap.appendChild(list);
    }
    page.appendChild(wrap);
  }

  function renderShaderPacksPage(page, inst) {
    const wrap = h("div", "prism-page prism-packs");
    wrap.appendChild(renderPackToolbar(inst, "shader", "shaderpacks"));
    const { enabled, disabled } = packEntriesFor("shaderpacks");
    if (!enabled.length && !disabled.length) {
      wrap.appendChild(emptyBox("i-spark", "No shader packs installed.",
        "Browse shaders or drop zip files into the shaderpacks folder."));
      page.appendChild(wrap);
      return;
    }
    if (enabled.length) {
      wrap.appendChild(groupTitle("Active", enabled.length));
      const list = h("div", "prism-list");
      for (const entry of enabled) {
        list.appendChild(buildPackRow("shaderpacks", entry, true, inst,
          { dir: "shaderpacks" }));
      }
      wrap.appendChild(list);
    }
    if (disabled.length) {
      wrap.appendChild(groupTitle("Available", disabled.length));
      const list = h("div", "prism-list");
      for (const entry of disabled) {
        list.appendChild(buildPackRow("shaderpacks", entry, false, inst,
          { dir: "shaderpacks" }));
      }
      wrap.appendChild(list);
    }
    page.appendChild(wrap);
  }

  function renderDataPacksPage(page, inst) {
    const wrap = h("div", "prism-page prism-packs");
    const toolbar = h("div", "prism-toolbar");
    toolbar.appendChild(button("ghost", "i-plus", "Browse", () => browseMods("datapack", inst)));
    toolbar.appendChild(button("ghost", "i-folder", "Open folder", () => openInstanceFolder(inst, "datapacks")));
    wrap.appendChild(toolbar);
    const entries = (st.contents && st.contents.datapacks) || [];
    if (!entries.length) {
      wrap.appendChild(emptyBox("i-archive", "No data packs installed.",
        "Drop datapacks into the datapacks folder."));
      page.appendChild(wrap);
      return;
    }
    const list = h("div", "prism-list");
    for (const entry of entries) {
      const on = entry.enabled !== false;
      list.appendChild(buildPackRow("datapacks", entry, on, inst, { dir: "datapacks" }));
    }
    wrap.appendChild(list);
    page.appendChild(wrap);
  }

  /* ---------------------------------------------------------------- worlds */

  function renderWorldsPage(page, inst) {
    const wrap = h("div", "prism-page prism-worlds");
    const toolbar = h("div", "prism-toolbar");
    toolbar.appendChild(button("ghost", "i-import", "Import world", () => importWorld(inst)));
    toolbar.appendChild(button("ghost", "i-archive", "World backups", () => openBackupsDialog(inst)));
    toolbar.appendChild(button("ghost", "i-folder", "Open folder", () => openInstanceFolder(inst, "worlds")));
    wrap.appendChild(toolbar);
    const worlds = (st.contents && st.contents.worlds) || [];
    if (!worlds.length) {
      wrap.appendChild(emptyBox("i-world", "No worlds yet.",
        "Generate a world in game or import an existing save."));
      page.appendChild(wrap);
      return;
    }
    const list = h("div", "prism-list");
    for (const world of worlds) list.appendChild(buildWorldRow(world, inst));
    wrap.appendChild(list);
    page.appendChild(wrap);
  }

  function buildWorldRow(world, inst) {
    const row = h("div", "prism-row prism-world-row");
    row.appendChild(G.avatarNode(world.icon || "", world.name || "", "prism-world-icon"));
    const text = h("div", "prism-row-text");
    text.appendChild(setText(h("span", "prism-row-title"), world.name || "World"));
    const bits = [];
    if (world.size) bits.push(G.fmtSize ? G.fmtSize(world.size) : `${world.size} B`);
    if (world.modified) bits.push(world.modified);
    text.appendChild(setText(h("span", "prism-row-meta"), bits.join(" · ")));
    row.appendChild(text);

    const actions = h("div", "prism-row-actions");
    actions.appendChild(button("primary sm", "i-play", "Play", () => playInstance(inst.slug, world.name)));
    actions.appendChild(iconButton("", "i-folder", "Open folder", () => worldAction(inst, "open", world.name)));
    actions.appendChild(iconButton("", "i-edit", "Rename", () => renameWorldFlow(world, inst)));
    actions.appendChild(iconButton("", "i-copy", "Duplicate", () => worldAction(inst, "duplicate", world.name)));
    actions.appendChild(iconButton("", "i-archive", "Backup world", () => worldAction(inst, "backup", world.name)));
    actions.appendChild(iconButton("", "i-external", "Export world", () => exportWorld(world, inst)));
    actions.appendChild(iconButton("danger", "i-trash", "Delete world", () => deleteWorldFlow(world, inst)));
    row.appendChild(actions);
    return row;
  }

  async function worldAction(inst, action, world, name) {
    const args = [inst.slug, action, world];
    if (name !== undefined) args.push(name);
    const res = await bridge("world_action", ...args);
    if (!res || !res.ok) {
      if (!(res && res.cancelled)) {
        G.setStatus((res && res.error) || "Could not complete the world action.", true);
      }
      return res;
    }
    if (res.message) G.setStatus(res.message);
    if (action === "rename" || action === "duplicate" || action === "delete") {
      await reloadPackContents(inst);
    }
    return res;
  }

  async function renameWorldFlow(world, inst) {
    const next = await promptDialog({
      title: "Rename world",
      text: "Enter a new name for the world.",
      value: world.name || "",
    });
    if (next === null) return;
    const name = String(next).trim();
    if (!name || name === world.name) return;
    await worldAction(inst, "rename", world.name, name);
  }

  async function deleteWorldFlow(world, inst) {
    const ok = await askConfirm({
      title: "Delete world",
      lines: [
        { dynamic: world.name || "" },
        "The world will be moved to backups/deleted-worlds.",
      ],
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    await worldAction(inst, "delete", world.name);
  }

  async function exportWorld(world, inst) {
    if (st.ops.has("world-export")) return;
    st.ops.add("world-export");
    try {
      G.setStatus(`Exporting "${world.name}":`);
      const res = await bridge("world_export", inst.slug, world.name);
      if (!res || !res.ok) {
        if (res && res.cancelled) return;
        G.setStatus((res && res.error) || "Could not complete the world action.", true);
        return;
      }
      G.setStatus(res.message || "World exported.");
    } finally {
      st.ops.delete("world-export");
    }
  }

  async function importWorld(inst) {
    if (st.ops.has("world-import")) return;
    st.ops.add("world-import");
    try {
      G.setStatus("Importing world:");
      const res = await bridge("world_import", inst.slug);
      if (!res || !res.ok) {
        if (res && res.cancelled) return;
        G.setStatus((res && res.error) || "Could not import the world.", true);
        return;
      }
      G.setStatus(res.message || "World imported.");
      await reloadPackContents(inst);
    } finally {
      st.ops.delete("world-import");
    }
  }

  function openBackupsDialog(inst) {
    const body = h("div", "prism-modal-stack");
    const list = h("div", "prism-backups");
    body.appendChild(list);
    const modal = openModal({ title: "World backups", wide: true });
    modal.body.appendChild(body);
    const fill = async () => {
      list.replaceChildren();
      list.appendChild(h("p", "prism-modal-text", "Loading…"));
      const res = await bridge("world_backups", inst.slug);
      if (!modalState.node || !list.isConnected) return;
      list.replaceChildren();
      if (!res || !res.ok) {
        list.appendChild(setText(h("p", "prism-modal-text strong"),
          (res && res.error) || "Could not read the backups."));
        return;
      }
      const backups = res.backups || [];
      if (!backups.length) {
        list.appendChild(h("p", "prism-modal-text", "No world backups yet."));
        return;
      }
      for (const backup of backups) {
        const row = h("div", "prism-row prism-backup");
        const text = h("div", "prism-row-text");
        text.appendChild(setText(h("span", "prism-row-title"), backup.archive || ""));
        const meta = [];
        if (backup.size) meta.push(G.fmtSize ? G.fmtSize(backup.size) : `${backup.size} B`);
        if (backup.modified) meta.push(backup.modified);
        if (backup.worlds && backup.worlds.length) meta.push(backup.worlds.join(", "));
        text.appendChild(setText(h("span", "prism-row-meta"), meta.join(" · ")));
        row.appendChild(text);
        const actions = h("div", "prism-row-actions");
        actions.appendChild(button("ghost sm", "i-restore", "Restore", async () => {
          G.setStatus("Restoring world backup:");
          const restored = await bridge("world_restore", inst.slug, backup.archive || "", "");
          if (!restored || !restored.ok) {
            G.setStatus((restored && restored.error) || "Could not restore the backup.", true);
            return;
          }
          G.setStatus(restored.message || "Backup restored.");
          await reloadPackContents(inst);
          await fill();
        }));
        row.appendChild(actions);
        list.appendChild(row);
      }
    };
    modal.foot.appendChild(button("ghost", "i-folder", "Open backups folder", () => openInstanceFolder(inst, "backups")));
    modal.foot.appendChild(button("primary", null, "Close", () => closeModal()));
    void fill();
  }

  /* ----------------------------------------------------------- screenshots */

  function renderScreenshotsPage(page, inst) {
    const wrap = h("div", "prism-page prism-shots-page");
    const toolbar = h("div", "prism-toolbar");
    toolbar.appendChild(button("ghost", "i-folder", "Open folder", () => openInstanceFolder(inst, "screenshots")));
    toolbar.appendChild(button("ghost", "i-refresh", "Refresh", () => loadContents(inst.slug, { quiet: true })));
    wrap.appendChild(toolbar);
    const shots = (st.contents && st.contents.screenshots) || [];
    if (!shots.length) {
      wrap.appendChild(emptyBox("i-image", "No screenshots yet.",
        "Press F2 in game to take a screenshot."));
      page.appendChild(wrap);
      return;
    }
    const grid = h("div", "prism-shots");
    for (const shot of shots) {
      const cardEl = h("div", "prism-shot");
      const imgWrap = h("div", "prism-shot-img");
      if (shot.url) {
        const img = new Image();
        img.alt = "";
        img.loading = "lazy";
        img.decoding = "async";
        img.draggable = false;
        img.src = shot.url;
        img.addEventListener("error", () => {
          img.remove();
          imgWrap.appendChild(icon("i-image"));
        });
        imgWrap.appendChild(img);
      } else {
        imgWrap.appendChild(icon("i-image"));
      }
      cardEl.appendChild(imgWrap);
      const meta = h("div", "prism-shot-meta");
      const text = h("div", "prism-shot-text");
      text.appendChild(setText(h("span", "prism-row-title"), shot.name || ""));
      const bits = [];
      if (shot.size) bits.push(G.fmtSize ? G.fmtSize(shot.size) : `${shot.size} B`);
      if (shot.modified) bits.push(shot.modified);
      text.appendChild(setText(h("span", "prism-row-meta"), bits.join(" · ")));
      meta.appendChild(text);
      meta.appendChild(iconButton("", "i-copy", "Copy image", () => copyScreenshot(shot, inst)));
      cardEl.appendChild(meta);
      grid.appendChild(cardEl);
    }
    wrap.appendChild(grid);
    page.appendChild(wrap);
  }

  async function copyScreenshot(shot, inst) {
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("screenshot_copy", shot.name || "");
    if (!res || !res.ok) {
      G.setStatus((res && res.error) || "Could not copy the screenshot.", true);
      return;
    }
    G.setStatus(res.message || "Screenshot copied.");
  }

  /* ------------------------------------------------------------------ logs */

  function stopLogs() {
    if (st.logTimer) {
      clearInterval(st.logTimer);
      st.logTimer = 0;
    }
    st.logToken += 1;
    st.logStarting = false;
  }

  function paintLogInfo() {
    if (st.logPathEl) setText(st.logPathEl, st.log.path || "");
    if (st.logEmptyEl) {
      let text = "";
      if (!st.log.loaded) text = "Loading…";
      else if (!st.log.exists) text = "Log not found yet.";
      else if (!st.log.text) text = "No log output yet.";
      st.logEmptyEl.textContent = text;
      st.logEmptyEl.hidden = !text;
    }
  }

  function paintLog(scrollToEnd) {
    if (st.logEl) st.logEl.textContent = st.log.text || "";
    paintLogInfo();
    if (scrollToEnd && st.logEl) {
      const target = st.logEl;
      requestAnimationFrame(() => { target.scrollTop = target.scrollHeight; });
    }
  }

  function renderLogsPage(page, inst) {
    const source = st.log.source;
    const wrap = h("div", "prism-page is-log");
    const toolbar = h("div", "prism-toolbar");
    const seg = h("div", "prism-seg");
    const mkSeg = (id, label) => {
      const b = h("button", "prism-seg-btn" + (source === id ? " active" : ""), label);
      b.type = "button";
      b.addEventListener("click", fire(() => {
        if (st.log.source === id) return;
        stopLogs();
        st.log.source = id;
        st.log.text = "";
        st.log.path = "";
        st.log.exists = false;
        st.log.loaded = false;
        st.logKey = "";
        st.logPre = null;
        renderBody();
      }));
      return b;
    };
    seg.append(mkSeg("game", "Game log"), mkSeg("launcher", "Launcher log"));
    toolbar.appendChild(seg);
    toolbar.appendChild(h("div", "prism-toolbar-spacer"));
    toolbar.appendChild(button("ghost", "i-folder", "Open folder", () => openLogFolder(inst)));
    toolbar.appendChild(button("ghost", "i-refresh", "Reload", () => startLogs()));
    wrap.appendChild(toolbar);

    const info = h("div", "prism-log-info");
    st.logPathEl = skip(h("span", "prism-log-path"));
    st.logEmptyEl = h("span", "prism-log-empty");
    info.append(st.logPathEl, st.logEmptyEl);
    wrap.appendChild(info);

    const pre = skip(h("pre", "prism-log"));
    pre.textContent = st.log.text || "";
    st.logPre = pre;
    st.logEl = pre;
    st.logKey = `${inst.slug}|${source}`;
    wrap.appendChild(pre);
    page.appendChild(wrap);
    paintLogInfo();
  }

  function maybeStartLogs() {
    if (!st.mounted || !st.screenActive || st.page !== "logs" || !st.slug) return;
    if (st.contentsSlug !== st.slug) return;
    if (st.logTimer || st.logStarting) return;
    void startLogs();
  }

  async function startLogs() {
    if (!st.mounted || st.page !== "logs" || !st.slug) return;
    stopLogs();
    const token = ++st.logToken;
    st.logStarting = true;
    const source = st.log.source;
    const slug = st.slug;
    st.log.loaded = false;
    st.log.text = "";
    st.log.path = "";
    st.log.exists = false;
    paintLog(false);
    let res = null;
    try {
      if (source === "game") {
        const ok = await ensureSelected(slug);
        if (!ok || token !== st.logToken || !st.mounted || st.page !== "logs" || st.slug !== slug) return;
        res = await bridge("game_logs_open");
      } else {
        res = await bridge("logs_open");
      }
    } finally {
      if (token === st.logToken) st.logStarting = false;
    }
    if (token !== st.logToken || !st.mounted || st.page !== "logs" || st.slug !== slug) return;
    res = res || {};
    st.log.path = res.path || "";
    st.log.exists = !!res.exists;
    st.log.text = res.text || "";
    st.log.loaded = true;
    paintLog(true);
    if (!st.logTimer) st.logTimer = setInterval(pollLogs, 1500);
  }

  async function pollLogs() {
    if (!st.mounted || st.page !== "logs") return;
    const source = st.log.source;
    const token = st.logToken;
    const pre = st.logEl;
    let res = null;
    try {
      res = source === "game" ? await bridge("game_logs_read") : await bridge("logs_read");
    } catch (err) {
      res = null;
    }
    if (token !== st.logToken || !st.mounted || st.page !== "logs" || !res) return;
    const follow = pre ? (pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48) : true;
    if (res.reset) {
      st.log.text = res.text || "";
      if (pre) {
        pre.textContent = st.log.text;
        pre.scrollTop = pre.scrollHeight;
      }
    } else if (res.text) {
      st.log.text += res.text;
      if (st.log.text.length > 420000) st.log.text = st.log.text.slice(-300000);
      if (pre) {
        pre.textContent = st.log.text;
        if (follow) pre.scrollTop = pre.scrollHeight;
      }
    }
    paintLogInfo();
  }

  async function openLogFolder(inst) {
    let res;
    if (st.log.source === "game") {
      if (!(await ensureSelected(inst.slug))) return;
      res = await bridge("open", "logs");
    } else {
      res = await bridge("open", "launcher_logs");
    }
    if (res && res.ok === false) {
      G.setStatus((res && res.error) || "Could not open the log folder.", true);
    }
  }

  /* -------------------------------------------------------------- settings */

  function settingRow(label, hint, control) {
    const row = h("div", "prism-set-row");
    const text = h("div", "prism-set-text");
    text.appendChild(h("div", "prism-set-label", label));
    if (hint) text.appendChild(h("div", "prism-set-hint", hint));
    row.appendChild(text);
    const right = h("div", "prism-set-control");
    if (control) {
      if (Array.isArray(control)) right.append(...control);
      else right.appendChild(control);
    }
    row.appendChild(right);
    return row;
  }

  function presetHint(preset) {
    if (preset === "aikar") return "The usual G1GC tuning for modded Minecraft - good for most builds with 50 or more mods.";
    if (preset === "g1") return "A short G1GC setup for vanilla and lightly modded builds.";
    if (preset === "none") return "No extra JVM flags; the launcher only passes the memory limits.";
    return "Custom arguments are set by hand.";
  }

  function renderSettingsPage(page, inst) {
    const S = api.state() || {};
    const wrap = h("div", "prism-page prism-settings");

    /* Appearance */
    const look = card("Appearance");
    const iconControls = [button("ghost sm", "i-edit", "Change icon", () => changeProfileArt(inst, "icon", false))];
    if (inst.icon) {
      iconControls.push(button("ghost sm", "i-x", "Remove icon", () => changeProfileArt(inst, "icon", true)));
    }
    look.appendChild(settingRow("Instance icon", "Shown in the instance list and header.", iconControls));
    const bannerControls = [button("ghost sm", "i-banner", "Change banner", () => changeProfileArt(inst, "banner", false))];
    if (inst.banner) {
      bannerControls.push(button("ghost sm", "i-x", "Remove banner", () => changeProfileArt(inst, "banner", true)));
    }
    look.appendChild(settingRow("Banner", "Shown behind the instance header.", bannerControls));
    wrap.appendChild(look);

    /* Java & memory */
    const java = card("Java & memory");
    const stepper = h("div", "prism-stepper");
    stepper.appendChild(iconButton("", "i-minus", "Less memory", () => stepRam(inst, -1)));
    const ramVal = setText(h("span", "prism-stepper-val"), `${inst.ram} GB`);
    stepper.appendChild(ramVal);
    stepper.appendChild(iconButton("", "i-plus", "More memory", () => stepRam(inst, 1)));
    java.appendChild(settingRow("Memory", "Heap size for this instance.", stepper));

    const argsBlock = h("div", "prism-set-block");
    argsBlock.appendChild(h("div", "prism-set-label", "JVM arguments"));
    const presets = h("div", "prism-presets");
    const presetNow = inst.jvm_preset || "";
    for (const def of [
      { id: "aikar", label: "Aikar's flags" },
      { id: "g1", label: "G1GC (light)" },
      { id: "none", label: "Launcher default" },
    ]) {
      const b = h("button", "prism-preset" + (presetNow === def.id ? " active" : ""), def.label);
      b.type = "button";
      b.addEventListener("click", fire(() => applyJvmPreset(inst, def.id)));
      presets.appendChild(b);
    }
    argsBlock.appendChild(presets);
    argsBlock.appendChild(h("div", "prism-set-hint", presetHint(presetNow)));
    java.appendChild(argsBlock);

    const custom = h("div", "prism-set-block");
    custom.appendChild(h("div", "prism-set-label", "Custom arguments"));
    const area = h("textarea", "prism-args");
    area.rows = 3;
    area.spellcheck = false;
    area.placeholder = "-XX:+UseG1GC ...";
    area.setAttribute("aria-label", "Custom arguments");
    area.value = (inst.java_args || []).join(" ");
    custom.appendChild(area);
    const saveRow = h("div", "prism-set-inline");
    saveRow.appendChild(button("ghost sm", "i-check", "Save arguments", () => saveJavaArgs(inst, area.value)));
    custom.appendChild(saveRow);
    java.appendChild(custom);
    wrap.appendChild(java);

    /* Game */
    const game = card("Game");
    const select = h("select", "prism-select");
    select.setAttribute("aria-label", "Account");
    const auto = h("option", null, "Use active account");
    auto.value = "";
    select.appendChild(auto);
    for (const acc of S.accounts || []) {
      const opt = h("option");
      opt.value = acc.id || "";
      setText(opt, acc.name || acc.id || "Account");
      select.appendChild(opt);
    }
    select.value = inst.account || "";
    select.addEventListener("change", fire(() => changeAccount(inst, select.value)));
    game.appendChild(settingRow("Account", "Account this instance signs in with.", select));
    game.appendChild(settingRow("Automatic backups", "Back up worlds before each launch.",
      switchNode(!!inst.auto_backup, "Automatic backups",
        (next) => setAutoBackup(inst, next))));
    wrap.appendChild(game);

    /* Instance actions */
    const acts = card("Instance");
    const grid = h("div", "prism-actions-grid");
    grid.append(
      button("ghost", "i-edit", "Edit profile", () => openEditFor(inst)),
      button("ghost", "i-copy", "Duplicate", () => duplicateInstance(inst)),
      button("ghost", "i-check", "Verify files", () => verifyInstance(inst)),
      button("ghost", "i-external", "Export profile", () => exportInstance(inst)),
      button("ghost", "i-folder", "Open folder", () => openGameFolder(inst)),
      button("danger", "i-trash", "Delete", () => deleteInstance(inst)),
    );
    acts.appendChild(grid);
    wrap.appendChild(acts);

    page.appendChild(wrap);
  }

  async function stepRam(inst, delta) {
    if (st.ops.has("ram")) return;
    const current = Number(inst.ram) || 2;
    const next = Math.max(1, Math.min(16, current + delta));
    if (next === current) return;
    st.ops.add("ram");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      const res = await bridge("set_ram", next);
      if (res && res.error) G.setStatus(res.error, true);
      if (res && res.state) G.applyState(res.state);
      if (st.mounted && st.slug === inst.slug) {
        renderHero();
        renderSidebarList();
        renderBody();
      }
    } finally {
      st.ops.delete("ram");
    }
  }

  async function applyJvmPreset(inst, preset) {
    if (inst.jvm_preset === preset) return;
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("instance_apply_jvm", preset);
    if (res && res.state) G.applyState(res.state);
    if (res && res.ok) {
      if (res.message) G.setStatus(res.message);
    } else {
      G.setStatus((res && res.error) || "Could not apply the JVM preset.", true);
    }
    if (st.mounted && st.slug === inst.slug) renderBody();
  }

  async function saveJavaArgs(inst, text) {
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("instance_set_java_args", text || "");
    if (res && res.state) G.applyState(res.state);
    if (res && res.ok) {
      G.setStatus(res.message || "Java arguments saved.");
    } else {
      G.setStatus((res && res.error) || "Could not save the Java arguments.", true);
    }
    if (st.mounted && st.slug === inst.slug) renderBody();
  }

  async function changeAccount(inst, accountId) {
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("instance_set_account", accountId || "");
    if (res && res.state) G.applyState(res.state);
    if (res && res.ok) {
      G.setStatus(res.message || "Account changed.");
    } else {
      G.setStatus((res && res.error) || "Could not change the account.", true);
    }
    if (st.mounted && st.slug === inst.slug) {
      renderHero();
      if (st.page === "settings") renderBody();
    }
  }

  async function setAutoBackup(inst, enabled) {
    if (!(await ensureSelected(inst.slug))) return;
    const res = await bridge("instance_set_auto_backup", enabled);
    if (res && res.state) G.applyState(res.state);
    if (res && res.ok) {
      G.setStatus(res.message || "Automatic backups updated.");
    } else {
      G.setStatus((res && res.error) || "Could not change automatic backups.", true);
    }
    if (st.mounted && st.slug === inst.slug) renderBody();
  }

  async function changeProfileArt(inst, kind, remove) {
    if (st.ops.has("art")) return;
    st.ops.add("art");
    try {
      if (!(await ensureSelected(inst.slug))) return;
      const method = kind === "icon"
        ? (remove ? "clear_profile_icon" : "set_profile_icon")
        : (remove ? "clear_profile_banner" : "set_profile_banner");
      const res = await bridge(method);
      if (res && res.state) G.applyState(res.state);
      if (res && res.ok) {
        if (res.message) G.setStatus(res.message);
      } else if (res && !res.cancelled) {
        G.setStatus((res && res.error) || "Could not complete the action.", true);
      }
      if (st.mounted && st.slug === inst.slug) {
        renderHero();
        renderSidebarList();
        if (st.page === "settings") renderBody();
      }
    } finally {
      st.ops.delete("art");
    }
  }

  /* ------------------------------------------------------- screen lifecycle */

  function onScreenShown() {
    if (!st.mounted) return;
    st.screenActive = true;
    const S = api.state() || {};
    const list = S.instances || [];
    let slug = st.slug;
    if (!slug || !list.some((item) => item.slug === slug)) {
      slug = (S.selected && list.some((item) => item.slug === S.selected))
        ? S.selected : (list[0] ? list[0].slug : "");
      if (!slug) {
        st.slug = "";
        st.contents = null;
        st.contentsSlug = "";
        renderAll();
        return;
      }
      void chooseInstance(slug);
      return;
    }
    if (st.contentsSlug !== slug && !st.loading) {
      renderSidebarList();
      renderHero();
      renderPages();
      renderBody();
      void chooseInstance(slug);
      return;
    }
    renderSidebarList();
    renderHero();
    renderPages();
    renderBody();
    if (S.selected && S.selected !== slug) void ensureSelected(slug);
    maybeStartLogs();
  }

  function onScreenHidden() {
    if (!st.screenActive) return;
    st.screenActive = false;
    clearTimeout(refreshTimer);
    clearTimeout(modsTimer);
    refreshTimer = 0;
    modsTimer = 0;
    stopLogs();
    closeModal();
  }

  function mountScreen() {
    if (st.mounted) return;
    const hostEl = document.getElementById("prism-screen-host");
    const section = document.getElementById("screen-prism");
    if (!hostEl) {
      console.error("Prism: #prism-screen-host is missing from index.html");
      return;
    }
    st.mounted = true;
    st.host = hostEl;
    st.section = section;
    buildShell(hostEl);
    const tab = document.querySelector('.tab[data-screen="prism"]');
    if (tab) {
      tab.hidden = false;
      st.tabEl = tab;
      // Let the tab strip include the new tab in its sliding highlight.
      if (typeof G.renderTabs === "function") G.renderTabs();
    }
    st.contents = null;
    st.contentsSlug = "";
    st.loading = false;
    st.loadError = "";
    st.iconsFor = "";
    st.logKey = "";
    st.logPre = null;
    st.logEl = null;

    if (section && typeof MutationObserver === "function") {
      st.observer = new MutationObserver(() => {
        if (!st.mounted || !st.section) return;
        if (st.section.classList.contains("active")) onScreenShown();
        else onScreenHidden();
      });
      st.observer.observe(section, { attributes: true, attributeFilter: ["class"] });
      if (section.classList.contains("active")) onScreenShown();
      else {
        renderSidebarList();
        renderHero();
        renderPages();
        renderBody();
      }
    } else {
      renderSidebarList();
      renderHero();
      renderPages();
      renderBody();
    }
  }

  function unmountScreen() {
    if (!st.mounted) return;
    stopLogs();
    clearTimeout(refreshTimer);
    clearTimeout(modsTimer);
    refreshTimer = 0;
    modsTimer = 0;
    closeModal();
    if (st.observer) {
      st.observer.disconnect();
      st.observer = null;
    }
    if (st.section && st.section.classList.contains("active")
        && typeof G.setScreen === "function") {
      G.setScreen("home");
    }
    if (st.tabEl) {
      st.tabEl.hidden = true;
      if (typeof G.renderTabs === "function") G.renderTabs();
    }
    if (st.shell) st.shell.remove();
    st.mounted = false;
    st.screenActive = false;
    st.shell = null;
    st.hero = null;
    st.pagesNav = null;
    st.body = null;
    st.sidebarList = null;
    st.countEl = null;
    st.searchEl = null;
    st.host = null;
    st.section = null;
    st.tabEl = null;
    st.slug = "";
    st.query = "";
    st.modQuery = "";
    st.contents = null;
    st.contentsSlug = "";
    st.loading = false;
    st.loadError = "";
    st.log.text = "";
    st.log.path = "";
    st.log.exists = false;
    st.log.loaded = false;
    st.logPre = null;
    st.logEl = null;
    st.logPathEl = null;
    st.logEmptyEl = null;
    st.logKey = "";
    st.ops.clear();
  }

  /* -------------------------------------------------------------- plugin panel */

  function mountPanel(root, panelApi) {
    root.classList.add("prism-panel-host");
    root.replaceChildren();
    const wrap = h("div", "prism-panel");
    const hero = h("div", "prism-panel-hero");
    const badge = h("div", "prism-panel-badge");
    badge.appendChild(icon("i-layers"));
    hero.appendChild(badge);
    hero.appendChild(h("h3", null, "Prism"));
    hero.appendChild(h("p", "prism-panel-lead",
      "A Prism Launcher style workspace for your Nexi instances: browse builds, manage mods, resource packs, worlds, logs and settings in one place."));
    const open = button("primary", "i-layers", "Open Prism", () => {
      if (typeof G.closePluginPanel === "function") void G.closePluginPanel();
      if (typeof G.setScreen === "function") G.setScreen("prism");
    });
    hero.appendChild(open);
    wrap.appendChild(hero);
    root.appendChild(wrap);
    return () => { root.replaceChildren(); };
  }

  function install() {
    api.style(PRISM_STYLE);
    const anchor = h("div", "prism-anchor");
    anchor.hidden = true;
    document.body.appendChild(anchor);
    api.mount(anchor, (slot) => {
      mountScreen();
      return () => {
        unmountScreen();
        if (slot && slot.remove) slot.remove();
      };
    });
  }

  /* ---------------------------------------------------------------------- css */

  const PRISM_STYLE = `
.prism-screen { gap: 0; }
.prism-screen-host {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.prism-anchor { display: none; }

.prism-shell {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--surface);
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-card);
}

/* ------------------------------------------------------------- sidebar */
.prism-side {
  display: flex;
  flex-direction: column;
  flex: none;
  width: 252px;
  min-height: 0;
  background: var(--surface-2);
  border-right: 1px solid var(--line-soft);
}
.prism-side-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 12px 8px 16px;
}
.prism-side-titlewrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.prism-side-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -.01em;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prism-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 19px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--surface-3);
  color: var(--dim);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.prism-search {
  position: relative;
  display: flex;
  align-items: center;
  margin: 0 12px 8px;
}
.prism-search > .icon {
  position: absolute;
  left: 10px;
  width: 13px;
  height: 13px;
  color: var(--faint);
  pointer-events: none;
}
.prism-search-input {
  width: 100%;
  height: 32px;
  padding: 0 10px 0 29px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg);
  font-family: inherit;
  font-size: 12.5px;
  outline: none;
  transition: border-color .16s var(--ease), background .16s var(--ease);
}
.prism-search-input::placeholder { color: var(--placeholder); }
.prism-search-input:hover { border-color: var(--line-strong); }
.prism-search-input:focus { border-color: var(--line-focus); }
.prism-search-input::-webkit-search-cancel-button { filter: grayscale(1); opacity: .55; }
.prism-inst-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 8px 12px;
}
.prism-inst {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  transition: background .14s var(--ease), border-color .14s var(--ease);
}
.prism-inst:hover { background: var(--hover-fill); }
.prism-inst.active {
  background: var(--accent-soft);
  border-color: rgba(var(--accent-rgb), .38);
}
.prism-inst-avatar {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  font-size: 13px;
}
.prism-inst-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.prism-inst-name {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prism-inst-meta {
  font-size: 11px;
  line-height: 1.25;
  color: var(--faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prism-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--faint);
}
.prism-dot.running {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.prism-dot.starting {
  background: var(--warn);
  animation: prism-pulse 1s ease-in-out infinite;
}
@keyframes prism-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: .35; }
}
.prism-side-empty {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 22px 12px;
  text-align: center;
  color: var(--faint);
  font-size: 12px;
  line-height: 1.45;
}
.prism-side-empty strong { color: var(--dim); font-size: 12.5px; font-weight: 600; }

/* ---------------------------------------------------------------- main */
.prism-main {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: var(--surface);
}

.prism-hero {
  position: relative;
  flex: none;
  display: flex;
  align-items: flex-end;
  min-height: 112px;
  padding: 18px 20px;
  overflow: hidden;
  border-bottom: 1px solid var(--line-soft);
  background:
    radial-gradient(120% 160% at 0% 0%, rgba(var(--accent-rgb), .16), transparent 55%),
    linear-gradient(135deg, var(--surface-2), var(--surface) 70%);
}
.prism-hero[hidden] { display: none; }
.prism-hero-media {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
}
.prism-hero-media img,
.prism-hero-media video {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.prism-hero.has-media::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background:
    linear-gradient(180deg, rgba(4, 6, 8, .18) 0%, rgba(4, 6, 8, .68) 100%),
    linear-gradient(90deg, rgba(4, 6, 8, .55) 0%, rgba(4, 6, 8, .08) 70%);
}
.prism-hero-content {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  min-width: 0;
}
.prism-hero-icon {
  width: 58px;
  height: 58px;
  border-radius: 15px;
  border: 1px solid var(--line);
  background: var(--surface-3);
  font-size: 22px;
  box-shadow: 0 4px 14px rgba(0, 0, 0, .26);
}
.prism-hero-text {
  display: flex;
  flex-direction: column;
  gap: 7px;
  flex: 1;
  min-width: 0;
}
.prism-hero-name {
  margin: 0;
  font-family: var(--font-display);
  font-size: 21px;
  font-weight: 600;
  line-height: 1.15;
  letter-spacing: -.015em;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prism-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.prism-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--line-soft);
  border-radius: 999px;
  background: var(--surface-2);
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
}
.prism-chip-k { color: var(--faint); }
.prism-chip-v { color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }
.prism-hero.has-media .prism-hero-name {
  color: #ffffff;
  text-shadow: 0 1px 10px rgba(0, 0, 0, .55);
}
.prism-hero.has-media .prism-chip {
  background: rgba(6, 9, 12, .48);
  border-color: rgba(255, 255, 255, .16);
  backdrop-filter: blur(6px);
}
.prism-hero.has-media .prism-chip-k { color: rgba(255, 255, 255, .68); }
.prism-hero.has-media .prism-chip-v { color: #f4f7f9; }
.prism-hero-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  flex: none;
}
.prism-hero-actions .btn { height: 34px; font-size: 12.5px; }
.prism-hero-actions .btn.play { min-width: 104px; }
.prism-hero.has-media .prism-hero-actions .btn.ghost {
  background-color: rgba(6, 9, 12, .48);
  border-color: rgba(255, 255, 255, .16);
  color: #f4f7f9;
  backdrop-filter: blur(6px);
}
.prism-hero.has-media .prism-hero-actions .btn.ghost:hover:not(:disabled) {
  background-color: rgba(6, 9, 12, .68);
}
.prism-state-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.prism-state-chip.starting { background: rgba(227, 174, 99, .16); color: var(--warn); }
.prism-state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: prism-pulse 1.4s ease-in-out infinite;
}

/* -------------------------------------------------------------- page bar */
.prism-pagebar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 8px 12px;
  overflow-x: auto;
  border-bottom: 1px solid var(--line-soft);
  background: var(--surface);
  scrollbar-width: none;
}
.prism-pagebar::-webkit-scrollbar { height: 0; }
.prism-pagebar[hidden] { display: none; }
.prism-page-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: none;
  height: 32px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--dim);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background .14s var(--ease), color .14s var(--ease), border-color .14s var(--ease);
}
.prism-page-tab .icon { width: 14px; height: 14px; opacity: .82; }
.prism-page-tab:hover { background: var(--hover-fill); color: var(--fg); }
.prism-page-tab.active {
  background: var(--accent-soft);
  border-color: rgba(var(--accent-rgb), .30);
  color: var(--fg);
}
.prism-page-tab.active .icon { color: var(--accent); opacity: 1; }
.prism-page-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-3);
  color: var(--faint);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

/* ---------------------------------------------------------------- body */
.prism-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px 18px;
}
.prism-body.is-log { overflow: hidden; padding-bottom: 14px; }
.prism-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  flex: none;
}
.prism-page.is-log {
  flex: 1;
  min-height: 0;
  height: 100%;
}
.prism-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  flex: none;
}
.prism-toolbar .btn { height: 30px; padding: 0 11px; font-size: 12px; gap: 6px; }
.prism-toolbar .btn .icon { width: 13px; height: 13px; }
.prism-toolbar-spacer { flex: 1; min-width: 4px; }
.prism-body .input.prism-mod-search {
  height: 32px;
  flex: 1;
  min-width: 140px;
  max-width: 320px;
  font-size: 12.5px;
}

.prism-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-md);
  background: var(--surface-2);
}
.prism-card-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .06em;
  text-transform: uppercase;
  color: var(--faint);
}
.prism-facts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 11px 18px;
}
.prism-fact { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.prism-fact.wide { grid-column: 1 / -1; }
.prism-fact-k { font-size: 11px; color: var(--faint); }
.prism-fact-v {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
  line-height: 1.35;
  color: var(--fg);
  overflow-wrap: anywhere;
}
.prism-fact-v.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--dim);
}
.prism-fact-path { min-width: 0; overflow-wrap: anywhere; }
.prism-actions-grid { display: flex; flex-wrap: wrap; gap: 8px; }
.prism-actions-grid .btn { height: 32px; padding: 0 12px; font-size: 12px; gap: 6px; }
.prism-actions-grid .btn .icon { width: 13px; height: 13px; }

.prism-list { display: flex; flex-direction: column; gap: 4px; }
.prism-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  transition: background .14s var(--ease), border-color .14s var(--ease);
}
.prism-row:hover { background: var(--surface-3); }
.prism-row > .avatar {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  font-size: 12px;
}
.prism-row > .prism-world-icon {
  width: 40px;
  height: 40px;
  border-radius: 8px;
  font-size: 15px;
}
.prism-world-icon img { image-rendering: pixelated; }
.prism-row-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.prism-row-title {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prism-row.off .prism-row-title { color: var(--dim); }
.prism-row.off > .avatar { opacity: .5; }
.prism-row-meta {
  font-size: 11px;
  line-height: 1.3;
  color: var(--faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prism-row-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 3px;
  flex: none;
}
.prism-row-actions .mod-switch { margin-left: 5px; }
.prism-row-actions .btn.sm { height: 26px; padding: 0 9px; font-size: 11px; }
.prism-row-actions .btn.sm .icon { width: 12px; height: 12px; }

.prism-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--dim);
  cursor: pointer;
  transition: background .14s var(--ease), color .14s var(--ease), border-color .14s var(--ease);
}
.prism-icon-btn .icon { width: 14px; height: 14px; }
.prism-icon-btn:hover { background: var(--hover-fill); color: var(--fg); }
.prism-icon-btn.danger:hover { background: var(--danger-soft); color: var(--danger); }
.prism-icon-btn.primary {
  width: 30px;
  height: 30px;
  background: var(--accent);
  color: var(--accent-fg);
  border-radius: var(--radius-sm);
  box-shadow: var(--btn-elevation);
}
.prism-icon-btn.primary:hover { background: var(--accent-hover); color: var(--accent-fg); }

.prism-group-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 2px 0;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .06em;
  text-transform: uppercase;
  color: var(--faint);
}
.prism-group-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-3);
  color: var(--dim);
  font-size: 10px;
  letter-spacing: 0;
  font-variant-numeric: tabular-nums;
}

.prism-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 34px 18px;
  text-align: center;
  color: var(--dim);
  border: 1px dashed var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-2);
}
.prism-empty .icon { width: 26px; height: 26px; color: var(--faint); margin-bottom: 2px; }
.prism-empty strong { color: var(--fg); font-size: 13px; font-weight: 600; }
.prism-empty > span { max-width: 360px; font-size: 12px; line-height: 1.45; color: var(--faint); }
.prism-empty .btn { margin-top: 6px; }
.prism-error .icon { color: var(--danger); }
.prism-error strong { color: var(--fg); }

/* ----------------------------------------------------------- screenshots */
.prism-shots {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 10px;
}
.prism-shot {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-md);
  background: var(--surface-2);
  transition: border-color .14s var(--ease);
}
.prism-shot:hover { border-color: var(--line-strong); }
.prism-shot-img {
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 16 / 9;
  background: var(--surface-deep);
  color: var(--faint);
  overflow: hidden;
}
.prism-shot-img img { width: 100%; height: 100%; object-fit: cover; display: block; }
.prism-shot-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 8px 8px 10px;
}
.prism-shot-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

/* ----------------------------------------------------------------- logs */
.prism-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.prism-seg-btn {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dim);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background .14s var(--ease), color .14s var(--ease);
}
.prism-seg-btn:hover { color: var(--fg); }
.prism-seg-btn.active { background: var(--accent-soft); color: var(--fg); }
.prism-log-info {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  min-width: 0;
  font-size: 11px;
  color: var(--faint);
}
.prism-log-path {
  font-family: var(--font-mono);
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.prism-log-empty { flex: none; color: var(--dim); }
.prism-log-empty[hidden] { display: none; }
.prism-log {
  flex: 1;
  min-height: 200px;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-md);
  background: var(--console-bg);
  color: var(--console-fg);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ------------------------------------------------------------- settings */
.prism-set-row {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}
.prism-set-text { flex: 1; min-width: 0; }
.prism-set-label { font-size: 13px; font-weight: 600; color: var(--fg); }
.prism-set-hint {
  margin-top: 2px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--faint);
}
.prism-set-control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 6px;
  flex: none;
}
.prism-set-block { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.prism-set-inline { display: flex; justify-content: flex-start; gap: 8px; }
.prism-stepper {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.prism-stepper .prism-icon-btn { width: 26px; height: 26px; }
.prism-stepper-val {
  min-width: 58px;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--fg);
}
.prism-presets {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  align-self: flex-start;
  padding: 3px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-btn);
  background: var(--surface);
}
.prism-preset {
  height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dim);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background .14s var(--ease), color .14s var(--ease), border-color .14s var(--ease);
}
.prism-preset:hover { color: var(--fg); background: var(--hover-fill); }
.prism-preset.active {
  background: var(--accent-soft);
  border-color: rgba(var(--accent-rgb), .32);
  color: var(--fg);
}
textarea.prism-args {
  width: 100%;
  min-height: 62px;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
  outline: none;
  transition: border-color .16s var(--ease);
}
textarea.prism-args::placeholder { color: var(--placeholder); }
textarea.prism-args:hover { border-color: var(--line-strong); }
textarea.prism-args:focus { border-color: var(--line-focus); }
select.prism-select {
  height: 32px;
  min-width: 170px;
  max-width: 260px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg);
  font-family: inherit;
  font-size: 12.5px;
  cursor: pointer;
  outline: none;
}
select.prism-select:hover { border-color: var(--line-strong); }
select.prism-select:focus { border-color: var(--line-focus); }

/* ---------------------------------------------------------------- scrollbars */
.prism-body::-webkit-scrollbar,
.prism-inst-list::-webkit-scrollbar,
.prism-pagebar::-webkit-scrollbar,
.prism-log::-webkit-scrollbar,
.prism-modal-body::-webkit-scrollbar,
.prism-backups::-webkit-scrollbar { width: 10px; height: 10px; }
.prism-body::-webkit-scrollbar-thumb,
.prism-inst-list::-webkit-scrollbar-thumb,
.prism-log::-webkit-scrollbar-thumb,
.prism-modal-body::-webkit-scrollbar-thumb,
.prism-backups::-webkit-scrollbar-thumb {
  background: var(--scroll-thumb);
  border: 3px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}
.prism-body::-webkit-scrollbar-thumb:hover,
.prism-inst-list::-webkit-scrollbar-thumb:hover,
.prism-log::-webkit-scrollbar-thumb:hover,
.prism-modal-body::-webkit-scrollbar-thumb:hover,
.prism-backups::-webkit-scrollbar-thumb:hover {
  background: var(--scroll-thumb-hover);
  border: 3px solid transparent;
  background-clip: padding-box;
}

/* ---------------------------------------------------------------- modals */
.prism-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 420;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, .55);
  backdrop-filter: blur(3px);
  opacity: 0;
  transition: opacity .15s var(--ease);
}
.prism-modal-backdrop.show { opacity: 1; }
.prism-modal {
  display: flex;
  flex-direction: column;
  width: min(420px, 100%);
  max-height: 82vh;
  overflow: hidden;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  box-shadow: 0 24px 70px rgba(0, 0, 0, .5);
  transform: translateY(8px) scale(.985);
  transition: transform .18s var(--ease);
}
.prism-modal-backdrop.show .prism-modal { transform: none; }
.prism-modal.wide { width: min(620px, 100%); }
.prism-modal-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 12px 10px 18px;
}
.prism-modal-title {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
}
.prism-modal-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 18px 12px;
  overflow-y: auto;
  min-height: 0;
}
.prism-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 18px 16px;
}
.prism-modal-foot .btn { height: 32px; font-size: 12.5px; }
.prism-modal-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dim);
  overflow-wrap: anywhere;
}
.prism-modal-text.strong { color: var(--fg); font-weight: 600; }
.prism-modal .input.prism-modal-input {
  width: 100%;
  height: 36px;
  font-size: 13px;
}
.prism-modal-stack { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.prism-backups { display: flex; flex-direction: column; gap: 4px; }

/* ---------------------------------------------------------- plugin panel */
.prism-panel-host { width: 100%; }
.prism-panel { display: flex; flex-direction: column; gap: 14px; }
.prism-panel-hero {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 9px;
  padding: 18px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-card);
  background:
    radial-gradient(120% 150% at 0% 0%, rgba(var(--accent-rgb), .14), transparent 58%),
    var(--surface-2);
}
.prism-panel-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 11px;
  background: var(--accent-soft);
  color: var(--accent);
}
.prism-panel-badge .icon { width: 19px; height: 19px; }
.prism-panel-hero h3 {
  margin: 0;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 600;
  color: var(--fg);
}
.prism-panel-lead {
  margin: 0;
  max-width: 520px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dim);
}

/* ---------------------------------------------------------------- narrow */
@media (max-width: 900px) {
  .prism-side { width: 208px; }
  .prism-hero { padding: 14px 16px; min-height: 100px; }
  .prism-hero-content { flex-wrap: wrap; }
  .prism-hero-actions { width: 100%; justify-content: flex-start; }
}
@media (max-width: 720px) {
  .prism-shell { flex-direction: column; }
  .prism-side {
    width: 100%;
    max-height: 186px;
    border-right: 0;
    border-bottom: 1px solid var(--line-soft);
  }
  .prism-inst-list { flex-direction: row; overflow-x: auto; overflow-y: hidden; padding-bottom: 8px; }
  .prism-inst { flex: none; width: auto; min-width: 170px; max-width: 220px; }
  .prism-body { padding: 12px; }
  .prism-set-row { flex-wrap: wrap; }
  .prism-set-control { width: 100%; justify-content: flex-start; }
}
`;

  NexiPlugins.register({
    mount(root, panelApi) {
      return mountPanel(root, panelApi);
    },
    onEvent(ev) {
      onLauncherEvent(ev);
    },
  });

  install();
})();
