"use strict";

/* ---------------------------------------------------------------- home */

/* The main menu: a slowly panning block landscape with the builds, the
   recent worlds and a big Play button for the most recent build. */

const home = { worlds: [], servers: [], favorites: [], hidden: [],
               loaded: false, request: 0, reloadTimer: 0,
               chosen: "", pending: null, bgFailed: "", hydrated: false,
               flyLock: false, flyToken: 0 };

function homeProfile(slug) {
  return S.instances.find((inst) => inst.slug === slug) || null;
}

/* Stable identities for cards on Home. Favorites and hidden cards are stored
   in settings.json as a list of these keys. */
function homeWorldKey(slug, world) {
  return `world:${slug || ""}/${world || ""}`;
}

function homeServerKey(slug, server) {
  return `server:${slug || ""}/${String(server || "").trim().toLowerCase()}`;
}

function homeKeyIn(list, key) {
  const needle = String(key || "").toLowerCase();
  return (list || []).some((item) => String(item).toLowerCase() === needle);
}

function homeKeyFavorite(key) { return homeKeyIn(home.favorites, key); }
function homeKeyHidden(key) { return homeKeyIn(home.hidden, key); }

function homePendingMatchesKey(key) {
  const pending = home.pending;
  if (!pending) return false;
  const pendingKey = pending.kind === "world"
    ? homeWorldKey(pending.slug, pending.world)
    : homeServerKey(pending.slug, pending.server);
  return pendingKey.toLowerCase() === String(key || "").toLowerCase();
}

/* The build/world/server pick survives a restart: it lives in settings.json
   (home_pick) so it is restored before Home first renders. */
function applyHomePick(pick) {
  if (home.hydrated) return;
  home.hydrated = true;
  if (!pick || typeof pick !== "object") return;
  const slug = typeof pick.slug === "string" ? pick.slug : "";
  if (slug && homeProfile(slug)) home.chosen = slug;
  if (pick.kind === "world" && slug && pick.world) {
    home.pending = { kind: "world", slug, world: String(pick.world),
                     name: String(pick.name || pick.world) };
  } else if (pick.kind === "server" && slug && pick.server) {
    home.pending = { kind: "server", slug, server: String(pick.server),
                     name: String(pick.name || pick.server) };
  }
}

function homePersistPick() {
  const pending = home.pending;
  const slug = home.chosen || (pending && pending.slug) || "";
  const pick = { slug, kind: "" };
  if (pending && pending.slug === slug
      && (pending.kind === "world" || pending.kind === "server")) {
    pick.kind = pending.kind;
    pick.name = pending.name || "";
    if (pending.kind === "world") pick.world = pending.world || "";
    else pick.server = pending.server || "";
  }
  try {
    Promise.resolve(call("set_home_pick", pick)).catch(() => {});
  } catch (_) { /* remembering the pick must never break selection */ }
}

/* The build Home offers to play: the one the user clicked here, otherwise
   the most recently launched one, otherwise the selected build. */
function homeLastInstance() {
  if (!S.instances.length) return null;
  const chosen = home.chosen ? homeProfile(home.chosen) : null;
  if (chosen) return chosen;
  let best = null;
  for (const inst of S.instances) {
    if (!best || (Number(inst.last_played) || 0) > (Number(best.last_played) || 0)) {
      best = inst;
    }
  }
  if (best && Number(best.last_played)) return best;
  return S.instance || homeProfile(S.selected) || S.instances[0];
}

/* A click on a build row makes it the default build of the main menu; the
   page stays on Home and the Play button switches to it. */
async function selectHomeBuild(slug) {
  const inst = homeProfile(slug);
  if (!inst) return;
  home.chosen = slug;
  home.pending = null;
  homePersistPick();
  renderHome();
  await selectProfileSilently(slug);
  renderHome();
  setStatus(`Selected "${inst.name}" — Play starts it.`);
}

/* Recent worlds and servers arm the big Play button instead of launching on
   a single click. This keeps a stray click from starting a game, while the
   small launch button next to the row still gets there in one go. */
function homePendingValid() {
  const pending = home.pending;
  if (!pending) return null;
  if (!homeProfile(pending.slug)) return null;
  if (pending.kind === "world") {
    const exists = (home.worlds || []).some((world) =>
      world.profile_slug === pending.slug && world.world === pending.world);
    return exists ? pending : null;
  }
  if (pending.kind === "server") {
    const exists = (home.servers || []).some((server) =>
      server.profile_slug === pending.slug && server.ip === pending.server);
    return exists ? pending : null;
  }
  return null;
}

function homePendingMatches(slug, kind, value) {
  const pending = homePendingValid();
  if (!pending || pending.kind !== kind || pending.slug !== slug) return false;
  return kind === "world" ? pending.world === value : pending.server === value;
}

/* Reflect the current pick on the already-rendered world and server cards.
   The lists keep their nodes when the data has not changed, so the CSS
   transition on the picked slot runs uninterrupted by re-renders. */
function syncHomePick() {
  for (const row of $$(".home-world.home-pick")) {
    const slot = row.closest(".home-world-slot");
    const isWorld = row.dataset.world !== undefined;
    const value = isWorld ? row.dataset.world : row.dataset.server;
    const selected = homePendingMatches(row.dataset.slug || "",
      isWorld ? "world" : "server", value);
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-pressed", selected ? "true" : "false");
    row.title = isWorld
      ? (selected
        ? "Selected — press Play to continue"
        : "Select this world, then press Play")
      : (selected
        ? "Selected — press Play to join"
        : "Select this server, then press Play");
    if (slot) slot.classList.toggle("picked", selected);
  }
}

function homePickRow(slug, kind, value) {
  for (const row of $$(".home-pick")) {
    if ((row.dataset.slug || "") !== (slug || "")) continue;
    if (kind === "world" && row.dataset.world === value) return row;
    if (kind === "server" && row.dataset.server === value) return row;
  }
  return null;
}

/* The card icon arcs into the big Play tile when a world or server is
   picked, so the choice visibly lands on the button it arms. */
function homeCancelFly() {
  home.flyToken = (home.flyToken || 0) + 1;
  home.flyLock = false;
}

function homeFlyPickToPlay(row) {
  if (!row) return;
  const reduce = window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) return;
  const play = $("#home-play");
  const glyph = play && play.querySelector(".home-play-glyph");
  const source = row.querySelector(".home-world-icon");
  if (!play || !glyph || !source) return;
  const from = source.getBoundingClientRect();
  const to = glyph.getBoundingClientRect();
  if (!from.width || !to.width) return;

  const token = (home.flyToken || 0) + 1;
  home.flyToken = token;
  home.flyLock = true;

  const clone = source.cloneNode(true);
  clone.classList.add("home-fly-icon");
  clone.setAttribute("aria-hidden", "true");
  clone.style.left = `${from.left}px`;
  clone.style.top = `${from.top}px`;
  clone.style.width = `${from.width}px`;
  clone.style.height = `${from.height}px`;
  document.body.appendChild(clone);

  const dx = (to.left + to.width / 2) - (from.left + from.width / 2);
  const dy = (to.top + to.height / 2) - (from.top + from.height / 2);
  const scale = to.width / from.width;
  const side = dx >= 0 ? -34 : 34;
  const midX = dx * 0.42 + side;
  const midY = dy * 0.46 - 38;
  const midScale = Math.max(1.22, scale * 1.15);

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    clone.remove();
  };
  const anim = clone.animate([
    { transform: "translate(0px, 0px) scale(1) rotate(0deg)", opacity: 1 },
    { transform: `translate(${midX}px, ${midY}px) scale(${midScale}) rotate(-13deg)`,
      opacity: 1, offset: 0.55 },
    { transform: `translate(${dx}px, ${dy}px) scale(${scale}) rotate(0deg)`,
      opacity: 0.92 },
  ], {
    duration: 360,
    easing: "cubic-bezier(.3, .7, .25, 1)",
    fill: "forwards",
  });
  anim.addEventListener("finish", cleanup);
  anim.addEventListener("cancel", cleanup);
  window.setTimeout(cleanup, 700);

  window.setTimeout(() => {
    cleanup();
    if (home.flyToken !== token) return;
    home.flyLock = false;
    if (screen === "home") renderHomePlay();
    if (!play.isConnected) return;
    play.classList.remove("fly-landed");
    void play.offsetWidth;
    play.classList.add("fly-landed");
    window.setTimeout(() => play.classList.remove("fly-landed"), 520);
  }, 360);
}

async function selectHomeWorld(slug, world) {
  const inst = homeProfile(slug);
  if (!inst) return;
  if (homePendingMatches(slug, "world", world)) {
    homeCancelFly();
    home.pending = null;
    homePersistPick();
    renderHome();
    setStatus(`Play now starts "${inst.name}".`);
    return;
  }
  const row = homePickRow(slug, "world", world);
  home.chosen = slug;
  home.pending = { kind: "world", slug, world, name: world };
  homePersistPick();
  // While the game is running or starting the big tile is Stop/Cancel, so the
  // icon must not fly into it; the pick waits for the next Play.
  if (!isInstanceRunning(slug) && !isInstanceStarting(slug)) homeFlyPickToPlay(row);
  renderHome();
  setStatus(`Selected "${world}" in "${inst.name}" — press Play to continue.`);
  await selectProfileSilently(slug);
  renderHome();
}

async function selectHomeServer(slug, server, name) {
  const inst = homeProfile(slug);
  if (!inst) return;
  if (homePendingMatches(slug, "server", server)) {
    homeCancelFly();
    home.pending = null;
    homePersistPick();
    renderHome();
    setStatus(`Play now starts "${inst.name}".`);
    return;
  }
  const label = name || server;
  const row = homePickRow(slug, "server", server);
  home.chosen = slug;
  home.pending = { kind: "server", slug, server, name: label };
  homePersistPick();
  if (!isInstanceRunning(slug) && !isInstanceStarting(slug)) homeFlyPickToPlay(row);
  renderHome();
  setStatus(`Selected "${label}" in "${inst.name}" — press Play to join.`);
  await selectProfileSilently(slug);
  renderHome();
}

function homeLoaderLabel(inst) {
  if (!inst) return "vanilla";
  if (inst.loader === "any") return "vanilla";
  const loader = LOADER_LABELS[inst.loader] || inst.loader;
  return inst.loader_version ? `${loader} ${inst.loader_version}` : loader;
}

function homeAgo(epochSeconds) {
  const stamp = Number(epochSeconds) || 0;
  if (!stamp) return "";
  const diff = Math.max(0, Date.now() / 1000 - stamp);
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} d ago`;
  return new Date(stamp * 1000).toLocaleDateString();
}

function renderHome() {
  // Keep a pick restored from settings while the lists are still loading;
  // validity is checked wherever the pending selection is used.
  applyHomeBackground();
  const last = homeLastInstance();
  const title = $("#home-title");
  if (title) title.textContent = last ? last.name : "No profiles yet";
  const meta = $("#home-meta");
  if (meta) {
    meta.textContent = last
      ? `Minecraft ${last.base} · ${homeLoaderLabel(last)}`
      : "Create a profile to get started.";
  }
  renderHomeBadges(last);
  renderHomePlay();
  renderHomeBuilds();
  renderHomeFavorites();
  renderHomeServers();
  renderHomeWorlds();
  renderHomeHidden();
  syncHomePick();
}

function renderHomeBadges(inst) {
  const time = $("#home-playtime");
  if (time) {
    time.classList.toggle("hidden", !inst);
    const text = $("#home-playtime-text");
    if (text && inst) text.textContent = formatPlaytime(inst.playtime);
  }
}

const HOME_SERVER_FALLBACK_ICON = "server-default.png";

function homePickIcon(pending) {
  if (!pending) return "";
  if (pending.kind === "world") {
    const world = (home.worlds || []).find((item) =>
      item.profile_slug === pending.slug && item.world === pending.world);
    return (world && world.icon) || "";
  }
  if (pending.kind === "server") {
    const server = (home.servers || []).find((item) =>
      item.profile_slug === pending.slug && item.ip === pending.server);
    return (server && server.icon) || HOME_SERVER_FALLBACK_ICON;
  }
  return "";
}

function renderHomePlay() {
  const last = homeLastInstance();
  const button = $("#home-play");
  if (!button) return;
  const running = !!last && isInstanceRunning(last.slug);
  const starting = !!last && isInstanceStarting(last.slug);
  const stopping = running && isInstanceStopping(last.slug);
  const pending = last ? homePendingValid() : null;
  // A remembered world/server arms the Play action only while the button is
  // actually going to launch something. Once the game is running or starting
  // the same button is Stop/Cancel and must keep its running/starting look
  // instead of turning into the green armed Play button.
  const armed = !!pending && pending.slug === last.slug
    && !running && !starting;
  // With no build yet the same button opens the create screen, so it never
  // needs to be greyed out. While the game is being prepared the button turns
  // into Cancel so the launch can be aborted.
  button.disabled = false;
  button.classList.toggle("running", running);
  button.classList.toggle("stopping", stopping);
  button.classList.toggle("starting", starting);
  button.classList.toggle("armed", armed);
  $("#home-play-label").textContent = running
    ? (stopping ? "Kill" : "Stop") : (starting ? "Cancel launch" : "Play");
  const sub = $("#home-play-sub");
  if (sub) {
    sub.textContent = !last
      ? ""
      : (running ? (stopping ? "Stopping…" : "Game is running")
        : (starting ? "Preparing the game… Click to cancel"
          : (armed
            ? (pending.kind === "server"
              ? `Join "${pending.name}" · ${last.name}`
              : `Continue in "${pending.name}" · ${last.name}`)
            : `Minecraft ${last.base} · ${homeLoaderLabel(last)}`)));
  }
  // While a newly picked icon is flying in, the Play tile keeps showing the
  // previous pick (if any) instead of dropping it immediately.
  let pickShown;
  let chosenIcon;
  let pickKind;
  if (home.flyLock) {
    const prev = home.playState || { pick: false, icon: "", kind: "" };
    pickShown = prev.pick && !running && !starting;
    chosenIcon = prev.icon || "";
    pickKind = prev.kind || "";
  } else {
    pickShown = armed && !running && !starting;
    chosenIcon = pickShown ? homePickIcon(pending) : "";
    pickKind = pickShown ? pending.kind : "";
    home.playState = { pick: pickShown, icon: chosenIcon, kind: pickKind };
  }
  const glyph = $("#home-play-icon");
  const glyphImg = $("#home-play-glyph-img");
  const glyphBox = glyph ? glyph.closest(".home-play-glyph") : null;
  if (glyphBox) {
    glyphBox.classList.toggle("fallback-icon", !!pickShown && !chosenIcon);
  }
  if (glyphImg) {
    if (chosenIcon) {
      if (glyphImg.getAttribute("src") !== chosenIcon) glyphImg.src = chosenIcon;
      glyphImg.classList.remove("hidden");
      glyphImg.hidden = false;
    } else {
      glyphImg.classList.add("hidden");
      glyphImg.hidden = true;
      glyphImg.removeAttribute("src");
    }
  }
  if (glyph) {
    glyph.style.display = chosenIcon ? "none" : "";
    const href = stopping
      ? "i-x"
      : (running || starting
        ? "i-stop"
        : (pickShown
          ? (pickKind === "world" ? "i-world" : "i-builds")
          : "i-play"));
    setIconHref(glyph, href);
  }
  button.title = !last
    ? "Create a profile to get started."
    : (running ? (stopping ? "Force kill the game" : "Stop the game")
      : (starting ? "Cancel launch"
        : (armed
          ? (pending.kind === "server"
            ? `Play "${last.name}" on "${pending.name}"`
            : `Play "${last.name}" in "${pending.name}"`)
          : `Play "${last.name}"`)));
  button.setAttribute("aria-label", button.title);
}

function homeBuildIcon(inst) {
  const icon = elem("span", "home-build-icon");
  if (inst.icon) {
    const img = new Image();
    img.alt = "";
    img.decoding = "async";
    img.src = inst.icon;
    img.addEventListener("error", () => {
      img.remove();
      defaultBuildIcon(icon);
    });
    icon.appendChild(img);
  } else {
    defaultBuildIcon(icon);
  }
  return icon;
}

/* Selecting a build only moves the accent highlight; the rows themselves
   stay put. Rebuilding them on every click made the list blink (icons
   reloaded, a hovered row lost its hover) and nudged the layout, so they are
   only replaced when the build data really changes. */
let homeBuildsKey = "";

/* Most recently played builds first. The order must not depend on the
   highlighted row, otherwise selecting a build would rebuild the list. */
function homeBuildsSorted() {
  return (S.instances || []).slice().sort((a, b) =>
    (Number(b.last_played) || 0) - (Number(a.last_played) || 0));
}

function homeBuildsSignature() {
  return homeBuildsSorted().map((inst) => [
    inst.slug,
    inst.name,
    inst.base,
    inst.loader || "",
    inst.loader_version || "",
    Number(inst.last_played) || 0,
    inst.icon || "",
  ].join("\u0000")).join("\u0001");
}

function renderHomeBuilds() {
  const list = $("#home-builds");
  if (!list) return;
  const key = homeBuildsSignature();
  if (key !== homeBuildsKey || !list.childElementCount) {
    homeBuildsKey = key;
    list.replaceChildren();
    if (!S.instances.length) {
      list.appendChild(elem("div", "home-empty",
                            "Create a profile to get started."));
      return;
    }
    const last = homeLastInstance();
    for (const inst of homeBuildsSorted()) {
      const row = elem("div", "home-build" +
        (last && inst.slug === last.slug ? " last" : ""));
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.dataset.slug = inst.slug;
      row.title = `${inst.name} — Minecraft ${inst.base} · ${homeLoaderLabel(inst)}`;
      row.appendChild(homeBuildIcon(inst));
      const text = elem("span", "home-build-text");
      text.appendChild(elem("span", "home-build-name", inst.name));
      text.appendChild(elem("span", "home-build-meta",
        `Minecraft ${inst.base} · ${homeLoaderLabel(inst)}`));
      row.appendChild(text);
      const play = elem("button", "home-build-play");
      play.type = "button";
      play.dataset.homePlay = inst.slug;
      play.title = "Play this build";
      play.setAttribute("aria-label", `Play ${inst.name}`);
      play.appendChild(iconNode("i-play"));
      row.appendChild(play);
      list.appendChild(row);
    }
  }
  const last = homeLastInstance();
  for (const row of $$(".home-build", list)) {
    row.classList.toggle("last", !!last && row.dataset.slug === last.slug);
  }
}

/* Servers come from each profile's servers.dat, so the list is the player's
   own multiplayer book, filtered to what the Play button can start. Every
   saved server is shown — there is no collapsed preview to expand. */
let homeServersKey = "";

function homeServersSignature(servers) {
  return "ok:" + servers.map((server) => [
    server.profile_slug || "",
    server.ip || "",
    server.name || "",
    server.profile_name || "",
    server.icon ? server.icon.length : 0,
  ].join("\u0000")).join("\u0001");
}

function homeServerSlot(server) {
  const slug = server.profile_slug || "";
  const address = server.ip || "";
  const label = server.name || address;
  const slot = elem("div", "home-world-slot");
  const row = elem("button", "home-world home-server home-pick");
  row.type = "button";
  row.dataset.slug = slug;
  row.dataset.server = address;
  row.dataset.name = label;
  const icon = elem("span", "home-world-icon");
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  img.src = server.icon || HOME_SERVER_FALLBACK_ICON;
  img.addEventListener("error", () => {
    if (img.dataset.fallback) {
      img.remove();
      icon.appendChild(iconNode("i-builds"));
      return;
    }
    img.dataset.fallback = "1";
    img.src = HOME_SERVER_FALLBACK_ICON;
  });
  icon.appendChild(img);
  row.appendChild(icon);
  const text = elem("span", "home-world-text");
  text.appendChild(elem("span", "home-world-name", label));
  text.appendChild(elem("span", "home-world-meta",
    `${server.ip}${server.profile_name ? ` · ${server.profile_name}` : ""}`));
  row.appendChild(text);
  const check = iconNode("i-check");
  check.classList.add("home-world-check");
  row.appendChild(check);
  slot.appendChild(row);

  // A separate button launches this server directly, so the row click can
  // stay a safe selection.
  const launch = elem("button", "home-world-launch");
  launch.type = "button";
  launch.dataset.launchKind = "server";
  launch.dataset.slug = slug;
  launch.dataset.server = address;
  launch.title = "Join this server";
  launch.setAttribute("aria-label",
    `Join "${label}"${server.profile_name ? ` in "${server.profile_name}"` : ""}`);
  launch.appendChild(iconNode("i-play"));
  launch.appendChild(elem("span", "home-world-launch-label", "Join"));
  slot.appendChild(launch);
  return slot;
}

function homeVisibleServers() {
  return (home.servers || [])
    .map((server) => ({
      kind: "server",
      key: homeServerKey(server.profile_slug, server.ip),
      item: server,
    }))
    .filter((entry) => !homeKeyHidden(entry.key) && !homeKeyFavorite(entry.key))
    .slice(0, 8);
}

function renderHomeServers() {
  const list = $("#home-servers");
  if (!list) return;
  const section = $("#home-servers-section");
  const visible = homeVisibleServers();
  if (section) section.hidden = !visible.length;
  const key = homeServersSignature(visible.map((entry) => entry.item));
  if (key === homeServersKey) return;
  homeServersKey = key;
  list.replaceChildren();
  for (const entry of visible) list.appendChild(homeServerSlot(entry.item));
}

let homeWorldsKey = "";

function homeWorldsSignature(entries) {
  if (!home.loaded) return "loading";
  return "ok:" + entries.map((entry) => {
    const world = entry.item;
    return [
      world.profile_slug || "",
      world.world || "",
      world.profile_name || "",
      Number(world.modified) || 0,
      world.icon ? world.icon.length : 0,
    ].join("\u0000");
  }).join("\u0001");
}

function homeWorldSlot(world) {
  const slot = elem("div", "home-world-slot");
  const row = elem("button", "home-world home-pick");
  row.type = "button";
  row.dataset.slug = world.profile_slug;
  row.dataset.world = world.world;
  row.dataset.name = world.world;
  const icon = elem("span", "home-world-icon");
  const inst = homeProfile(world.profile_slug);
  const src = world.icon || (inst && inst.icon) || "";
  if (src) {
    const img = new Image();
    img.alt = "";
    img.decoding = "async";
    img.src = src;
    img.addEventListener("error", () => {
      img.remove();
      icon.appendChild(iconNode("i-world"));
    });
    icon.appendChild(img);
  } else {
    icon.appendChild(iconNode("i-world"));
  }
  row.appendChild(icon);
  const text = elem("span", "home-world-text");
  text.appendChild(elem("span", "home-world-name", world.world));
  text.appendChild(elem("span", "home-world-meta",
    `${world.profile_name || ""} · ${homeAgo(world.modified)}`
      .replace(/^ · /, "")));
  row.appendChild(text);
  const check = iconNode("i-check");
  check.classList.add("home-world-check");
  row.appendChild(check);
  slot.appendChild(row);

  // A separate button launches the world in one click; the row itself only
  // arms the big Play button.
  const launch = elem("button", "home-world-launch");
  launch.type = "button";
  launch.dataset.launchKind = "world";
  launch.dataset.slug = world.profile_slug;
  launch.dataset.world = world.world;
  launch.title = "Play this world";
  launch.setAttribute("aria-label",
    `Play "${world.world}"${world.profile_name ? ` in "${world.profile_name}"` : ""}`);
  launch.appendChild(iconNode("i-play"));
  launch.appendChild(elem("span", "home-world-launch-label", "Play"));
  slot.appendChild(launch);

  return slot;
}

function homeVisibleWorlds() {
  return (home.worlds || [])
    .map((world) => ({
      kind: "world",
      key: homeWorldKey(world.profile_slug, world.world),
      item: world,
    }))
    .filter((entry) => !homeKeyHidden(entry.key) && !homeKeyFavorite(entry.key))
    .slice(0, 8);
}

function renderHomeWorlds() {
  const list = $("#home-worlds");
  if (!list) return;
  const section = $("#home-worlds-section");
  const visible = homeVisibleWorlds();
  const key = homeWorldsSignature(visible);
  if (key !== homeWorldsKey) {
    homeWorldsKey = key;
    list.replaceChildren();
    if (!home.loaded) {
      list.appendChild(elem("div", "home-empty", "Loading…"));
    } else if (!visible.length) {
      if (!(home.worlds || []).length) {
        list.appendChild(elem("div", "home-empty", "No recent worlds yet."));
      }
    } else {
      for (const entry of visible) list.appendChild(homeWorldSlot(entry.item));
    }
  }
  if (section) {
    section.hidden = home.loaded && !visible.length && (home.worlds || []).length > 0;
  }
}

let homeFavoritesKey = "";

function homeFavoriteEntries() {
  const byKey = new Map();
  for (const server of home.servers || []) {
    const key = homeServerKey(server.profile_slug, server.ip);
    if (!byKey.has(key.toLowerCase())) {
      byKey.set(key.toLowerCase(), { kind: "server", key, item: server });
    }
  }
  for (const world of home.worlds || []) {
    const key = homeWorldKey(world.profile_slug, world.world);
    if (!byKey.has(key.toLowerCase())) {
      byKey.set(key.toLowerCase(), { kind: "world", key, item: world });
    }
  }
  const out = [];
  const seen = new Set();
  for (const raw of home.favorites || []) {
    const lower = String(raw || "").toLowerCase();
    const entry = byKey.get(lower);
    if (!entry || seen.has(lower) || homeKeyHidden(entry.key)) continue;
    seen.add(lower);
    out.push(entry);
  }
  return out;
}

function renderHomeFavorites() {
  const list = $("#home-favorites");
  if (!list) return;
  const section = $("#home-favorites-section");
  const entries = homeFavoriteEntries();
  if (section) section.hidden = !entries.length;
  const key = entries.map((entry) => {
    const item = entry.item;
    return entry.kind === "world"
      ? ["w", entry.key, item.world || "", item.profile_name || "",
         Number(item.modified) || 0, item.icon ? item.icon.length : 0].join("\u0000")
      : ["s", entry.key, item.ip || "", item.name || "", item.profile_name || "",
         item.icon ? item.icon.length : 0].join("\u0000");
  }).join("\u0001");
  if (key === homeFavoritesKey) return;
  homeFavoritesKey = key;
  list.replaceChildren();
  for (const entry of entries) {
    list.appendChild(entry.kind === "world"
      ? homeWorldSlot(entry.item) : homeServerSlot(entry.item));
  }
}

function homeHiddenEntries() {
  const out = [];
  for (const world of home.worlds || []) {
    const key = homeWorldKey(world.profile_slug, world.world);
    if (homeKeyHidden(key)) out.push({ kind: "world", key, item: world });
  }
  for (const server of home.servers || []) {
    const key = homeServerKey(server.profile_slug, server.ip);
    if (homeKeyHidden(key)) out.push({ kind: "server", key, item: server });
  }
  return out;
}

let homeHiddenKey = "";

function renderHomeHidden() {
  const list = $("#home-hidden-list");
  if (!list) return;
  const section = $("#home-hidden-section");
  const entries = homeHiddenEntries();
  if (section) section.hidden = !entries.length;
  const key = entries.map((entry) => {
    const item = entry.item;
    return [entry.key,
            entry.kind === "world" ? item.world || "" : (item.name || item.ip || ""),
            entry.kind === "world" ? item.profile_name || "" : item.ip || "",
            item.profile_name || ""].join("\u0000");
  }).join("\u0001");
  if (key === homeHiddenKey) return;
  homeHiddenKey = key;
  list.replaceChildren();
  for (const entry of entries) {
    const item = entry.item;
    const row = elem("div", "home-hidden-row");
    const text = elem("span", "home-hidden-text");
    const label = entry.kind === "world" ? item.world : (item.name || item.ip);
    text.appendChild(elem("span", "home-hidden-name", label));
    const meta = entry.kind === "world"
      ? `World${item.profile_name ? ` · ${item.profile_name}` : ""}`
      : `${item.ip}${item.profile_name ? ` · ${item.profile_name}` : ""}`;
    text.appendChild(elem("span", "home-hidden-meta", meta));
    row.appendChild(text);
    const restore = elem("button", "home-hidden-restore");
    restore.type = "button";
    restore.dataset.homeRestore = entry.key;
    restore.title = "Show this again on Home";
    restore.appendChild(iconNode("i-restore"));
    restore.appendChild(elem("span", "", "Restore"));
    row.appendChild(restore);
    list.appendChild(row);
  }
}

/* ------------------------------------------------------- home card menu */

let homeMenu = null;
const homeMenuState = { target: null, confirm: "", timer: 0 };

function ensureHomeMenu() {
  if (homeMenu) return homeMenu;
  homeMenu = document.createElement("div");
  homeMenu.className = "ctx-menu";
  homeMenu.id = "home-menu";
  homeMenu.setAttribute("role", "menu");
  document.body.appendChild(homeMenu);
  return homeMenu;
}

function resetHomeDeleteConfirm() {
  clearTimeout(homeMenuState.timer);
  homeMenuState.timer = 0;
  homeMenuState.confirm = "";
  if (!homeMenu) return;
  const button = homeMenu.querySelector(".ctx-item.danger");
  if (!button) return;
  button.classList.remove("confirm");
  const label = button.querySelector(".ctx-label");
  if (label) label.textContent = button.dataset.label || "Delete";
}

function hideHomeMenu() {
  homeMenuState.target = null;
  resetHomeDeleteConfirm();
  if (homeMenu) homeMenu.classList.remove("open");
}

function homeMenuItem({ label, icon, danger, disabled, onClick }) {
  const button = elem("button", "ctx-item", null);
  button.type = "button";
  button.setAttribute("role", "menuitem");
  if (danger) button.classList.add("danger");
  button.disabled = !!disabled;
  if (icon) button.appendChild(iconNode(icon));
  button.appendChild(elem("span", "ctx-label", label));
  button.addEventListener("click", () => onClick(button));
  return button;
}

function homeMenuTarget(row) {
  if (!row) return null;
  const slug = row.dataset.slug || "";
  if (!slug) return null;
  if (row.dataset.world !== undefined) {
    const world = row.dataset.world || "";
    if (!world) return null;
    return { kind: "world", slug, world, server: "", name: world,
             key: homeWorldKey(slug, world) };
  }
  const server = row.dataset.server || "";
  if (!server) return null;
  return { kind: "server", slug, world: "", server,
           name: row.dataset.name || server,
           key: homeServerKey(slug, server) };
}

function showHomeMenu(x, y, row) {
  const target = homeMenuTarget(row);
  if (!target) return;
  const menu = ensureHomeMenu();
  hideHomeMenu();
  homeMenuState.target = target;
  menu.replaceChildren();

  if (target.kind === "world") {
    menu.appendChild(homeMenuItem({
      label: "Play this world", icon: "i-play",
      onClick: () => { hideHomeMenu(); homePlayWorld(target.slug, target.world); },
    }));
    menu.appendChild(homeMenuItem({
      label: "View 3D map", icon: "i-world",
      onClick: () => {
        hideHomeMenu();
        const inst = homeProfile(target.slug);
        openWorldMap(target.slug, target.world, target.world,
          (inst && inst.name) || "");
      },
    }));
  } else {
    menu.appendChild(homeMenuItem({
      label: "Join this server", icon: "i-play",
      onClick: () => { hideHomeMenu(); homePlayServer(target.slug, target.server); },
    }));
    menu.appendChild(homeMenuItem({
      label: "Copy address", icon: "i-copy",
      onClick: () => {
        hideHomeMenu();
        copyFilesText(target.server, `Copied ${target.server} to the clipboard.`);
      },
    }));
  }
  menu.appendChild(elem("div", "ctx-sep"));
  const favorite = homeKeyFavorite(target.key);
  menu.appendChild(homeMenuItem({
    label: favorite ? "Remove from favorites" : "Add to favorites",
    icon: "i-star",
    onClick: () => { hideHomeMenu(); setHomeFavorite(target.key, !favorite); },
  }));
  menu.appendChild(homeMenuItem({
    label: "Hide from Home", icon: "i-home",
    onClick: () => { hideHomeMenu(); setHomeHidden(target.key, true); },
  }));
  menu.appendChild(elem("div", "ctx-sep"));
  const deleteLabel = target.kind === "world" ? "Delete world" : "Delete server";
  const deleteButton = homeMenuItem({
    label: deleteLabel, icon: "i-trash", danger: true,
    onClick: () => confirmHomeDelete(target, deleteButton),
  });
  deleteButton.dataset.label = deleteLabel;
  menu.appendChild(deleteButton);

  menu.classList.add("open");
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function confirmHomeDelete(target, button) {
  if (homeMenuState.confirm !== target.key) {
    resetHomeDeleteConfirm();
    homeMenuState.confirm = target.key;
    button.classList.add("confirm");
    const label = button.querySelector(".ctx-label");
    if (label) label.textContent = "Confirm delete";
    homeMenuState.timer = setTimeout(resetHomeDeleteConfirm, 5000);
    setStatus(target.kind === "world"
      ? `Press Delete again to move "${target.world}" to the launcher trash. You can restore it later.`
      : `Press Delete again to remove "${target.name}" from this profile's server list.`);
    return;
  }
  hideHomeMenu();
  deleteHomeTarget(target);
}

async function deleteHomeTarget(target) {
  const method = target.kind === "world" ? "home_world_delete" : "home_server_delete";
  const value = target.kind === "world" ? target.world : target.server;
  let result = null;
  try {
    result = await call(method, target.slug, value);
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not delete the item.", true);
    return;
  }
  if (homePendingMatchesKey(target.key)) {
    home.pending = null;
    homePersistPick();
  }
  if (result.message) setStatus(result.message);
  loadHome();
}

function applyHomePrefs(result) {
  if (result && Array.isArray(result.favorites)) home.favorites = result.favorites;
  if (result && Array.isArray(result.hidden)) home.hidden = result.hidden;
  if (uiCache && uiCache.homeState) {
    uiCache.homeState.favorites = home.favorites;
    uiCache.homeState.hidden = home.hidden;
  }
}

async function setHomeFavorite(key, enabled) {
  let result = null;
  try {
    result = await call("set_home_favorite", key, !!enabled);
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not update favorites.", true);
    return;
  }
  applyHomePrefs(result);
  renderHome();
  setStatus(enabled ? "Added to favorites." : "Removed from favorites.");
}

async function setHomeHidden(key, hidden) {
  let result = null;
  try {
    result = await call("set_home_hidden", key, !!hidden);
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not update Home.", true);
    return;
  }
  if (hidden && homePendingMatchesKey(key)) {
    home.pending = null;
    homePersistPick();
  }
  applyHomePrefs(result);
  renderHome();
  setStatus(hidden
    ? "Hidden from Home. Restore it under Hidden from Home."
    : "Restored to Home.");
}

function bindHomeLists() {
  const scroll = document.querySelector(".home-scroll");
  if (!scroll) return;
  scroll.addEventListener("contextmenu", (event) => {
    const slot = event.target.closest(".home-world-slot");
    if (!slot || !slot.closest("#home-favorites, #home-servers, #home-worlds")) return;
    const row = slot.querySelector(".home-world.home-pick");
    if (!row) return;
    event.preventDefault();
    showHomeMenu(event.clientX, event.clientY, row);
  });
  const hiddenList = $("#home-hidden-list");
  if (hiddenList) {
    hiddenList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-home-restore]");
      if (!button) return;
      setHomeHidden(button.dataset.homeRestore, false);
    });
  }
  document.addEventListener("mousedown", (event) => {
    if (!homeMenu || !homeMenu.classList.contains("open")) return;
    if (event.target.closest("#home-menu")) return;
    hideHomeMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideHomeMenu();
  });
  window.addEventListener("resize", hideHomeMenu);
  scroll.addEventListener("scroll", hideHomeMenu, true);
}

/* Re-render just the Play button when the game starts or stops. */
function syncHome() {
  if (screen === "home") renderHomePlay();
}

async function loadHome() {
  // Show cached data immediately if available
  if (uiCache.homeState && !home.loaded) {
    home.loaded = true;
    home.worlds = uiCache.homeState.worlds || [];
    home.servers = uiCache.homeState.servers || [];
    home.favorites = uiCache.homeState.favorites || [];
    home.hidden = uiCache.homeState.hidden || [];
    if (screen === "home") renderHome();
  }
  
  const seq = ++home.request;
  const result = await call("home_state");
  if (seq !== home.request) return;
  home.loaded = true;
  home.worlds = (result && result.ok && Array.isArray(result.worlds))
    ? result.worlds : [];
  home.servers = (result && result.ok && Array.isArray(result.servers))
    ? result.servers : [];
  home.favorites = (result && result.ok && Array.isArray(result.favorites))
    ? result.favorites : [];
  home.hidden = (result && result.ok && Array.isArray(result.hidden))
    ? result.hidden : [];
  
  // Update cache
  if (result && result.ok) {
    uiCache.homeState = {
      worlds: home.worlds,
      servers: home.servers,
      favorites: home.favorites,
      hidden: home.hidden,
    };
  }
  
  if (screen === "home") renderHome();
}

function maybeReloadHome() {
  if (screen !== "home") return;
  clearTimeout(home.reloadTimer);
  home.reloadTimer = setTimeout(loadHome, 400);
}

/* Launch (or stop) one build, optionally straight into one of its worlds
   or onto one of its saved servers. */
async function homeStart(slug, world = "", server = "") {
  const inst = homeProfile(slug);
  if (!inst || playBusy) return;
  home.chosen = slug;
  if (isInstanceRunning(slug)) {
    if (world || server) {
      renderHome();
      setStatus("This profile is already running.", true);
      return;
    }
    // Once Stop has been pressed the same control is Kill: clicking it asks
    // for confirmation before forcing the process to close.
    if (isInstanceStopping(slug)) {
      renderHome();
      openKillConfirm(slug);
      return;
    }
    // Stopping never clears the remembered world/server pick.
    homePersistPick();
    await selectProfileSilently(slug);
    await stopGame();
    renderHome();
    return;
  }
  if (isInstanceStarting(slug)) {
    if (world || server) {
      renderHome();
      return;
    }
    homePersistPick();
    await cancelLaunch(slug);
    renderHome();
    return;
  }
  // Remember what is being launched: world/server picks stay armed after the
  // game starts (and across restarts), while a plain build launch clears an
  // older world/server pick.
  if (world) {
    home.pending = { kind: "world", slug, world, name: world };
  } else if (server) {
    const serverName = ((home.servers || []).find((item) =>
      item.ip === server && item.profile_slug === slug) || {}).name || server;
    home.pending = { kind: "server", slug, server, name: serverName };
  } else {
    home.pending = null;
  }
  homePersistPick();
  await selectProfileSilently(slug);
  markStarting(slug);
  if (typeof startLaunchTask === "function") startLaunchTask(slug);
  renderHome();
  const serverName = server
    ? ((home.servers || []).find((item) =>
        item.ip === server && item.profile_slug === slug) || {}).name || server
    : "";
  setStatus(server
    ? `Starting "${inst.name}" on "${serverName}"…`
    : world
      ? `Starting "${inst.name}" in "${world}"…`
      : `Starting "${inst.name}"…`);
  let result;
  try {
    result = await call("play", server ? "" : world, server);
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  if (!result || !result.ok) {
    clearStarting(slug);
    if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
    if (result && result.cancelled) {
      setStatus(result.error || "Launch cancelled.");
    } else {
      setStatus((result && result.error) || "Could not start the game.", true);
    }
    renderHome();
    return;
  }
  await refreshState();
  if (screen === "home") loadHome();
  renderHome();
}

function homePlay() {
  const last = homeLastInstance();
  if (!last) {
    setScreen("create");
    return;
  }
  // While the game is running or being prepared the big button is Stop,
  // Kill or Cancel. Do not pass a remembered world/server here, otherwise
  // homeStart treats the click as a second launch instead of stopping.
  if (isInstanceRunning(last.slug)) {
    if (isInstanceStopping(last.slug)) {
      openKillConfirm(last.slug);
      return;
    }
    return homeStart(last.slug);
  }
  if (isInstanceStarting(last.slug)) {
    return homeStart(last.slug);
  }
  const pending = homePendingValid();
  if (pending && pending.slug === last.slug) {
    return homeStart(pending.slug,
      pending.kind === "world" ? pending.world : "",
      pending.kind === "server" ? pending.server : "");
  }
  return homeStart(last.slug);
}

function homePlayWorld(slug, world) {
  if (!slug || !world) return;
  return homeStart(slug, world);
}

function homePlayServer(slug, server) {
  if (!slug || !server) return;
  return homeStart(slug, "", server);
}

/* ------------------------------------------------------------ panorama */

/* The background picked in Settings replaces the panorama. GIFs go into an
   <img>, MP4/WebM into a muted looping <video>; both are served by the
   launcher's loopback server because the page itself runs over http. */

function homeBackground() {
  const bg = S && S.background;
  if (!bg || !bg.active || !bg.url || home.bgFailed === bg.url) return null;
  return bg;
}

/* A background that cannot be decoded falls back to the panorama instead of
   leaving a black rectangle. */
function bindHomeBackground() {
  const recover = () => {
    const bg = S && S.background;
    if (!bg || !bg.active || !bg.url) return;
    home.bgFailed = bg.url;
    const video = $("#home-bg-video");
    if (video) video.hidden = true;
    const image = $("#home-bg-image");
    if (image) image.hidden = true;
    if (screen === "home") startHomePanorama();
  };
  const video = $("#home-bg-video");
  if (video) video.addEventListener("error", recover);
  const image = $("#home-bg-image");
  if (image) image.addEventListener("error", recover);
}

function applyHomeBackground() {
  const image = $("#home-bg-image");
  const video = $("#home-bg-video");
  const canvas = $("#home-panorama");
  const bg = homeBackground();
  const kind = bg ? bg.kind : "";
  if (canvas) canvas.classList.toggle("off", !!bg);
  if (image) {
    if (kind === "image") {
      if (image.getAttribute("src") !== bg.url) image.src = bg.url;
      image.hidden = false;
    } else {
      image.hidden = true;
    }
  }
  if (video) {
    if (kind === "video") {
      if (video.getAttribute("src") !== bg.url) {
        video.src = bg.url;
        video.load();
      }
      video.hidden = false;
      if (screen === "home") {
        const playing = video.play();
        if (playing && playing.catch) playing.catch(() => {});
      }
    } else {
      if (!video.hidden) video.pause();
      video.hidden = true;
    }
  }
}

const panorama = {
  raf: 0, last: 0, time: 0, scroll: 0, reduce: false,
  canvas: null, ctx: null, width: 0, height: 0, dpr: 1,
  features: null, accent: "248, 250, 252",
};

function panoramaSeed(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function panoramaWrap(value, size) {
  return ((value % size) + size) % size;
}

function panoramaFeatures(width, height) {
  const rnd = panoramaSeed(20261116);
  const tile = Math.max(640, Math.round(width * 1.25));
  const stars = [];
  const starCount = Math.round(Math.min(90, Math.max(28, width / 20)));
  for (let i = 0; i < starCount; i += 1) {
    stars.push({
      x: rnd() * tile,
      y: rnd() * height * 0.52,
      size: rnd() < 0.82 ? 1 : 2,
      alpha: 0.12 + rnd() * 0.4,
    });
  }
  const clouds = [];
  for (let i = 0; i < 14; i += 1) {
    const blocks = [];
    const blockCount = 2 + Math.floor(rnd() * 3);
    for (let b = 0; b < blockCount; b += 1) {
      blocks.push({
        dx: b * (18 + rnd() * 16),
        dy: (rnd() - 0.5) * 10,
        w: 26 + rnd() * 40,
        h: 10 + rnd() * 8,
      });
    }
    clouds.push({
      x: rnd() * tile,
      y: height * (0.05 + rnd() * 0.32),
      blocks,
      alpha: 0.06 + rnd() * 0.09,
      speed: 0.08 + rnd() * 0.1,
    });
  }
  const trees = [];
  for (let i = 0; i < 11; i += 1) {
    trees.push({ x: rnd() * tile, scale: 0.55 + rnd() * 0.85 });
  }
  return { tile, stars, clouds, trees };
}

const HOME_HILLS = {
  far: { speed: 0.1, block: 18, p1: 0.8, p2: 2.4, p3: 5.1 },
  mid: { speed: 0.27, block: 16, p1: 2.1, p2: 5.6, p3: 1.3 },
  near: { speed: 0.56, block: 14, p1: 4.4, p2: 0.7, p3: 3.6 },
};

function homeHillHeight(x, tile, opts) {
  const phase = (x / tile) * Math.PI * 2;
  const wave = Math.sin(phase + opts.p1)
    + 0.55 * Math.sin(phase * 2 + opts.p2)
    + 0.24 * Math.sin(phase * 3 + opts.p3);
  return opts.base - opts.amp * (0.5 + 0.5 * (wave / 1.79));
}

function homeHillLayer(ctx, width, height, tile, scroll, opts, colors) {
  const name = opts.name;
  const layer = HOME_HILLS[name];
  const offset = panoramaWrap(scroll * layer.speed, tile);
  const step = layer.block;
  const geometry = { base: height * opts.base, amp: height * opts.amp };
  const options = Object.assign({}, layer, geometry);
  const tops = [];
  ctx.beginPath();
  ctx.moveTo(-step, height);
  for (let x = -step; x <= width + step; x += step) {
    const top = homeHillHeight(x + offset, tile, options);
    tops.push({ x, y: Math.round(top / step) * step });
  }
  for (const point of tops) ctx.lineTo(point.x, point.y);
  ctx.lineTo(width + step, height);
  ctx.closePath();
  ctx.fillStyle = colors.fill;
  ctx.fill();
  if (colors.top) {
    ctx.strokeStyle = colors.top;
    ctx.lineWidth = Math.max(2, step * 0.3);
    ctx.beginPath();
    tops.forEach((point, index) => {
      if (index === 0) ctx.moveTo(point.x, point.y);
      else ctx.lineTo(point.x, point.y);
    });
    ctx.stroke();
  }
  return { options, offset };
}

function homeTree(ctx, x, ground, scale, color) {
  const trunk = Math.max(3, Math.round(4 * scale));
  const trunkHeight = Math.round(30 * scale);
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x - trunk / 2),
               Math.round(ground - trunkHeight), trunk, trunkHeight);
  const leaf = Math.max(10, Math.round(20 * scale));
  const top = ground - trunkHeight - leaf * 0.6;
  const blocks = [
    [x - leaf * 0.9, top, leaf * 1.8, leaf * 0.8],
    [x - leaf * 0.6, top - leaf * 0.5, leaf * 1.2, leaf * 0.8],
    [x - leaf * 0.35, top - leaf * 0.95, leaf * 0.7, leaf * 0.6],
  ];
  for (const [bx, by, bw, bh] of blocks) {
    ctx.fillRect(Math.round(bx), Math.round(by),
                 Math.round(bw), Math.round(bh));
  }
}

function homePanoramaDraw() {
  const ctx = panorama.ctx;
  if (!ctx || !panorama.width || !panorama.height) return;
  const width = panorama.width;
  const height = panorama.height;
  const features = panorama.features
    || (panorama.features = panoramaFeatures(width, height));
  const tile = features.tile;
  const scroll = panorama.scroll;
  const light = activeMode === "light";
  const accent = panorama.accent;

  ctx.setTransform(panorama.dpr, 0, 0, panorama.dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const sky = ctx.createLinearGradient(0, 0, 0, height);
  if (light) {
    sky.addColorStop(0, "#7fb9dd");
    sky.addColorStop(0.48, "#cfe6ef");
    sky.addColorStop(1, "#f2e2c4");
  } else {
    sky.addColorStop(0, "#050b14");
    sky.addColorStop(0.42, "#0d1e35");
    sky.addColorStop(0.72, "#1b3c54");
    sky.addColorStop(1, "#2b5459");
  }
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  const glow = ctx.createRadialGradient(
    width * 0.72, height * 0.66, 0,
    width * 0.72, height * 0.66, Math.max(width, height) * 0.85);
  glow.addColorStop(0, `rgba(${accent}, ${light ? 0.2 : 0.3})`);
  glow.addColorStop(0.55, `rgba(${accent}, ${light ? 0.06 : 0.1})`);
  glow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  if (!light) {
    ctx.fillStyle = "#dfeaff";
    for (const star of features.stars) {
      const x = panoramaWrap(star.x - scroll * 0.03, tile);
      const twinkle = 0.6 + 0.4 * Math.sin(panorama.time * 1.7 + star.x);
      ctx.globalAlpha = star.alpha * twinkle;
      for (const ox of [x, x + tile, x - tile]) {
        if (ox < -4 || ox > width + 4) continue;
        ctx.fillRect(Math.round(ox), Math.round(star.y),
                     star.size, star.size);
      }
    }
    ctx.globalAlpha = 1;
  }

  const sunX = panoramaWrap(width * 0.76 - scroll * 0.05, width + 240) - 120;
  const sunY = height * 0.2;
  const sunSize = Math.max(34, Math.min(64, width * 0.042));
  const sunGlow = ctx.createRadialGradient(
    sunX, sunY, 0, sunX, sunY, sunSize * 4);
  sunGlow.addColorStop(0, light ? "rgba(255,244,205,.8)"
                                : "rgba(255,216,160,.5)");
  sunGlow.addColorStop(0.32, light ? "rgba(255,238,195,.34)"
                                   : "rgba(255,190,120,.16)");
  sunGlow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = sunGlow;
  ctx.fillRect(sunX - sunSize * 4, sunY - sunSize * 4,
               sunSize * 8, sunSize * 8);
  ctx.fillStyle = light ? "#fff5d6" : "#ffe3b0";
  ctx.fillRect(Math.round(sunX - sunSize / 2), Math.round(sunY - sunSize / 2),
               sunSize, sunSize);

  ctx.fillStyle = light ? "#ffffff" : "#e9f2ff";
  for (const cloud of features.clouds) {
    const x = panoramaWrap(cloud.x - scroll * cloud.speed, tile);
    ctx.globalAlpha = cloud.alpha;
    for (const ox of [x, x + tile, x - tile]) {
      for (const block of cloud.blocks) {
        const bx = ox + block.dx;
        if (bx > width + 90 || bx + block.w < -90) continue;
        ctx.fillRect(Math.round(bx), Math.round(cloud.y + block.dy),
                     Math.round(block.w), Math.round(block.h));
      }
    }
  }
  ctx.globalAlpha = 1;

  homeHillLayer(ctx, width, height, tile, scroll,
    { name: "far", base: 0.62, amp: 0.11 },
    { fill: light ? "#a9cbd4" : "#10293c" });
  homeHillLayer(ctx, width, height, tile, scroll,
    { name: "mid", base: 0.73, amp: 0.13 },
    { fill: light ? "#6f9f8f" : "#0c2029" });
  const near = homeHillLayer(ctx, width, height, tile, scroll,
    { name: "near", base: 0.85, amp: 0.1 },
    { fill: light ? "#39664a" : "#08160f",
      top: `rgba(${accent}, ${light ? 0.55 : 0.4})` });

  ctx.fillStyle = light ? "#2c513a" : "#0a1a11";
  for (const tree of features.trees) {
    const x = panoramaWrap(tree.x - scroll * near.options.speed, tile);
    for (const ox of [x, x + tile, x - tile]) {
      if (ox < -60 || ox > width + 60) continue;
      const ground = homeHillHeight(ox + near.offset, tile, near.options);
      homeTree(ctx, ox, ground, tree.scale, ctx.fillStyle);
    }
  }

  const vignette = ctx.createRadialGradient(
    width * 0.5, height * 0.45, Math.min(width, height) * 0.2,
    width * 0.5, height * 0.45, Math.max(width, height) * 0.8);
  vignette.addColorStop(0, "rgba(0,0,0,0)");
  vignette.addColorStop(1, light ? "rgba(18,32,42,.2)" : "rgba(0,0,0,.5)");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);
}

function homePanoramaFrame(now) {
  if (!panorama.ctx) return;
  if (!panorama.last) panorama.last = now;
  const delta = Math.min(0.05, (now - panorama.last) / 1000);
  panorama.last = now;
  panorama.time += delta;
  if (!panorama.reduce) panorama.scroll += delta * 16;
  homePanoramaDraw();
  panorama.raf = panorama.reduce ? 0 : requestAnimationFrame(homePanoramaFrame);
}

function resizeHomePanorama() {
  const canvas = panorama.canvas || $("#home-panorama");
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (width < 2 || height < 2) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  panorama.canvas = canvas;
  panorama.ctx = panorama.ctx || canvas.getContext("2d");
  if (canvas.width !== Math.round(width * dpr)
      || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  panorama.width = width;
  panorama.height = height;
  panorama.dpr = dpr;
  panorama.features = panoramaFeatures(width, height);
  if (!panorama.raf) homePanoramaDraw();
}

function startHomePanorama() {
  // The launch splash owns the first frames; the panorama starts once it is
  // gone so the fade stays smooth.
  if (typeof bootSplashBlocking !== "undefined" && bootSplashBlocking) return;
  const canvas = $("#home-panorama");
  if (!canvas) return;
  applyHomeBackground();
  if (homeBackground()) {
    // The custom image/video covers the canvas: no need to animate it.
    if (panorama.raf) cancelAnimationFrame(panorama.raf);
    panorama.raf = 0;
    panorama.last = 0;
    return;
  }
  panorama.canvas = canvas;
  panorama.ctx = canvas.getContext("2d");
  panorama.reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  panorama.accent = (getComputedStyle(document.documentElement)
    .getPropertyValue("--accent-rgb").trim()) || panorama.accent;
  resizeHomePanorama();
  if (!panorama.raf) {
    panorama.last = 0;
    panorama.raf = requestAnimationFrame(homePanoramaFrame);
  }
}

function stopHomePanorama() {
  if (panorama.raf) cancelAnimationFrame(panorama.raf);
  panorama.raf = 0;
  panorama.last = 0;
  const video = $("#home-bg-video");
  if (video) video.pause();
}

/* Accent and colour mode changed: pick the new colours up right away. */
function refreshHomePanorama() {
  panorama.accent = (getComputedStyle(document.documentElement)
    .getPropertyValue("--accent-rgb").trim()) || panorama.accent;
  if (screen === "home" && !panorama.raf) homePanoramaDraw();
}

/* The Play button leans a few degrees towards the pointer. */
function bindHomePlayTilt() {
  const button = $("#home-play");
  if (!button) return;
  button.addEventListener("pointermove", (event) => {
    const rect = button.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (event.clientX - rect.left) / rect.width - 0.5;
    const y = (event.clientY - rect.top) / rect.height - 0.5;
    button.style.setProperty("--tilt-y", `${(x * 7).toFixed(2)}deg`);
    button.style.setProperty("--tilt-x", `${(-y * 6).toFixed(2)}deg`);
  });
  button.addEventListener("pointerleave", () => {
    button.style.removeProperty("--tilt-x");
    button.style.removeProperty("--tilt-y");
  });
}

bindHomeBackground();
bindHomePlayTilt();
bindHomeLists();
