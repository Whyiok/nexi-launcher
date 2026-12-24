"use strict";

/* The launcher companion: Axi. It sits at the left edge of the top bar or at
   the bottom of the main menu panel. It breathes while idle; grab it and it
   switches to its emoting face, sways in your hand and trails the cursor.
   Near a perch it latches onto the surface, and dropping it there seats it on
   that spot. Settings has a switch that hides the companion entirely; the
   chosen perch is kept for when it comes back. */

const PETS = {
  axi: { idle: "axi.png", emote: "axi_emote.png", label: "Axi" },
};
const AXI_DRAG_THRESHOLD = 5;
const PET_SPOT_KEY = "nexi.petSpot";
/* Axi always lives at the bottom edge of the main panel. */
const PET_SPOTS = ["main"];
/* How close a drop has to be to a perch before it snaps onto it. */
const PET_DROP_MARGIN = 54;
const PET_TOP_DROP_MARGIN = 26;
/* Magnetic carry: while the companion is in your hand it latches onto a
   surface as soon as the cursor comes close. The wider release radius keeps
   it stuck until the cursor really moves away again. */
const PET_SNAP_MARGIN = 24;
const PET_SNAP_RELEASE = 40;
/* Idle pacing: wait a while (up to four seconds), take a few short steps,
   then rest again. */
const PET_WALK_IDLE_MIN = 1400;
const PET_WALK_IDLE_MAX = 4000;
const PET_WALK_STEP_MIN = 2000;
const PET_WALK_STEP_MAX = 3000;

let petKind = "axi";
/* The Settings switch hides the companion; the perch below is not touched, so
   switching it back on returns Axi to the same place. */
let petEnabled = true;
/* Where the companion lives: the top bar or the bottom of the main menu
   panel. Dragging it onto one of those spots switches and remembers it. */
let petSpot = "main";

function petKnown(kind) {
  return !!PETS[kind];
}

function petArt(kind) {
  return PETS[kind] || PETS.axi;
}

function petFace(kind, face) {
  const art = petArt(kind);
  return face === "emote" && art.emote ? art.emote : art.idle;
}

function applyPet(kind) {
  const off = !kind || kind === "none";
  petEnabled = !off;
  document.body.classList.toggle("pet-off", off);
  if (off) {
    petStopWalking(true);
    clearTimeout(axi.emoteTimer);
    if (axi.el) {
      axi.el.classList.remove("hop");
      axiSetFace(petFace(petKind, "idle"));
    }
    return;
  }
  const next = petKnown(kind) ? kind : "axi";
  const art = petArt(next);
  if (axi.el) {
    const label = art.label || "Companion";
    axi.el.title = label;
    axi.el.setAttribute("aria-label", label);
  }
  if (next === petKind) {
    if (axi.el && !axi.holding && !axi.returning) {
      axiSetFace(petFace(petKind, "idle"));
    }
    return;
  }
  petKind = next;
  if (axi.el && !axi.holding && !axi.returning) {
    clearTimeout(axi.emoteTimer);
    axi.el.classList.remove("hop");
    axiSetFace(petFace(petKind, "idle"));
  }
}

function petTopSlot() {
  return $("#pet-slot");
}

function petHomeDock() {
  return $("#pet-dock");
}

function petMainDock() {
  return $("#main-pet-dock");
}

function petVisible(el) {
  if (!el) return false;
  const hasBox = el.offsetWidth > 0 || el.offsetHeight > 0
    || el.getClientRects().length > 0;
  if (!hasBox) return false;
  /* An inactive screen keeps its layout box while visibility is hidden; the
     perches inside it must not attract the companion then. */
  return window.getComputedStyle(el).visibility !== "hidden";
}

function petNear(el, x, y, margin) {
  if (!el || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  const rect = el.getBoundingClientRect();
  const gap = Number(margin) || 0;
  return x >= rect.left - gap && x <= rect.right + gap
    && y >= rect.top - gap && y <= rect.bottom + gap;
}

/* Which spot a drop at (x, y) means. A perch grabs the companion when the
   cursor is merely near it, so releasing close to a surface still lands.
   The main menu panel wins over the top bar; anywhere else keeps the pet. */
function petDropSpot(x, y) {
  const main = petMainDock();
  if (petVisible(main)) return "main";
  return petSpot;
}

/* Distance from a point to the nearest edge of a rectangle; zero inside. */
function petRectDistance(rect, x, y) {
  const dx = Math.max(rect.left - x, 0, x - rect.right);
  const dy = Math.max(rect.top - y, 0, y - rect.bottom);
  return Math.hypot(dx, dy);
}

/* The exact 52px square in the top bar the companion occupies. When it is
   not there the slot is hidden, so the square is derived from the bar. */
function petTopPerchRect() {
  const slot = petTopSlot();
  if (petVisible(slot)) return slot.getBoundingClientRect();
  const topbar = document.querySelector(".topbar");
  if (!petVisible(topbar)) return null;
  const rect = topbar.getBoundingClientRect();
  const left = rect.left + 26;
  const centerY = rect.top + rect.height / 2;
  return {
    left,
    right: left + 52,
    top: centerY - 26,
    bottom: centerY + 26,
  };
}

/* The small area the companion actually stands on for each spot. Magnetising
   against these (instead of the whole bar or panel) keeps the pull local. */
function petPerchRect(spot) {
  if (spot === "top") return petTopPerchRect();
  const dock = spot === "home" ? petHomeDock() : petMainDock();
  if (!petVisible(dock)) return null;
  return dock.getBoundingClientRect();
}

/* Returns the nearest perch the cursor is close enough to, or null. */
function petSnapSurface(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (axi.snapSpot) {
    const held = petPerchRect(axi.snapSpot);
    if (held && petRectDistance(held, x, y) <= PET_SNAP_RELEASE) {
      return axi.snapSpot;
    }
  }
  let best = null;
  let bestDistance = Infinity;
  PET_SPOTS.forEach((spot) => {
    const rect = petPerchRect(spot);
    if (!rect) return;
    const distance = petRectDistance(rect, x, y);
    if (distance <= PET_SNAP_MARGIN && distance < bestDistance) {
      best = spot;
      bestDistance = distance;
    }
  });
  return best;
}

/* Transform that parks the companion in the middle of a perch. The element
   is position: fixed during the drag, so these are offsets from the spot it
   was picked up at. */
function petSnapTarget(spot) {
  const origin = axi.origin;
  if (!origin) return null;
  const rect = petPerchRect(spot);
  if (!rect) return null;
  /* On the shelves the feet rest on the bottom edge; the top bar seat is the
     slot itself. */
  const y = spot === "top"
    ? (rect.top + rect.bottom) / 2 - origin.top - origin.height / 2
    : rect.bottom - 2 - origin.top - origin.height;
  return {
    x: (rect.left + rect.right) / 2 - origin.left - origin.width / 2,
    y,
  };
}

function petSetSnap(spot) {
  const next = spot || null;
  axi.snapSpot = next;
  if (axi.el) axi.el.classList.toggle("snapped", !!next);
}

function petUpdateDrop(x, y) {
  const drop = axi.snapSpot || petDropSpot(x, y);
  const dock = petHomeDock();
  if (dock) {
    dock.classList.toggle("drop-target", drop === "home" && petSpot !== "home");
  }
  const main = petMainDock();
  if (main) {
    main.classList.toggle("drop-target", drop === "main" && petSpot !== "main");
  }
  const topbar = document.querySelector(".topbar");
  if (topbar) {
    topbar.classList.toggle("pet-drop-target",
      drop === "top" && petSpot !== "top");
  }
}

function petClearDrop() {
  const dock = petHomeDock();
  if (dock) dock.classList.remove("drop-target");
  const main = petMainDock();
  if (main) main.classList.remove("drop-target");
  const topbar = document.querySelector(".topbar");
  if (topbar) topbar.classList.remove("pet-drop-target");
}

/* Move the companion between the top bar and the main menu panel. The FLIP
   transform makes it glide from where it was dropped to its new perch. */
function applyPetSpot(spot, options) {
  const next = PET_SPOTS.includes(spot) ? spot : "main";
  const target = next === "home" ? petHomeDock()
    : next === "main" ? petMainDock() : petTopSlot();
  if (!axi.el || !target) return;
  const opts = options || {};
  const before = opts.animate ? axi.el.getBoundingClientRect() : null;
  petStopWalking(true);
  axiResetInline();
  if (axi.el.parentElement !== target) target.appendChild(axi.el);
  petSpot = next;
  axi.slot = target;
  const top = petTopSlot();
  if (top) top.classList.toggle("empty", next !== "top");
  const dock = petHomeDock();
  if (dock) dock.classList.toggle("has-pet", next === "home");
  const main = petMainDock();
  if (main) main.classList.toggle("has-pet", next === "main");
  document.body.dataset.petSpot = next;
  if (opts.persist) {
    try { localStorage.setItem(PET_SPOT_KEY, next); } catch (err) { /* noop */ }
    if (typeof call === "function") {
      try { call("set_pet_spot", next).catch(() => {}); } catch (err) { /* noop */ }
    }
  }
  if (before) {
    const after = axi.el.getBoundingClientRect();
    const dx = before.left - after.left;
    const dy = before.top - after.top;
    if (dx || dy) {
      axi.el.style.transition = "none";
      axi.el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      void axi.el.offsetWidth;
      axi.el.style.transition = "transform .32s cubic-bezier(.2, .8, .3, 1)";
      axi.el.style.transform = "translate3d(0, 0, 0)";
      clearTimeout(axi.spotTimer);
      axi.spotTimer = setTimeout(() => {
        axi.spotTimer = 0;
        if (!axi.holding) axiResetInline();
      }, 340);
    }
  }
}

/* Move the companion to the spot saved in settings.json. Called on every
   state sync, so it only does work when the spot really changed. */
function applyPetSpotState(spot) {
  if (!PET_SPOTS.includes(spot) || spot === petSpot) return;
  applyPetSpot(spot, { persist: false });
}

const axi = {
  el: null,
  img: null,
  body: null,
  slot: null,
  origin: null,
  snapSpot: null,
  armed: false,
  holding: false,
  returning: false,
  pointerId: null,
  startX: 0,
  startY: 0,
  lastX: 0,
  lastY: 0,
  lastMoveTime: 0,
  velX: 0,
  velY: 0,
  x: 0,
  y: 0,
  tx: 0,
  ty: 0,
  lean: 0,
  raf: 0,
  moved: false,
  emoteTimer: 0,
  spotTimer: 0,
  walking: false,
  walkTimer: 0,
  walkOffset: 0,
  walkDir: 0,
};

function axiSetFace(src) {
  if (axi.img.getAttribute("src") !== src) axi.img.setAttribute("src", src);
}

function axiFrame() {
  if (!axi.holding) {
    axi.raf = 0;
    return;
  }
  axi.x += (axi.tx - axi.x) * 0.34;
  axi.y += (axi.ty - axi.y) * 0.34;
  const drift = axi.snapSpot ? 0 : axi.tx - axi.x;
  const lean = Math.max(-15, Math.min(15, drift * 0.55));
  axi.lean += (lean - axi.lean) * 0.2;
  axi.el.style.transform =
    `translate3d(${axi.x.toFixed(2)}px, ${axi.y.toFixed(2)}px, 0) `
    + `rotate(${axi.lean.toFixed(2)}deg)`;
  axi.raf = requestAnimationFrame(axiFrame);
}

/* A fixed element is positioned against its nearest transformed/filtered
   ancestor rather than the viewport. The bottom dock uses translateX(-50%),
   so subtract that ancestor's origin before assigning viewport coordinates. */
function petFixedOrigin() {
  let node = axi.el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node);
    const transform = style.transform && style.transform !== "none";
    const filter = style.filter && style.filter !== "none";
    const perspective = style.perspective && style.perspective !== "none";
    const contain = style.contain
      && /(paint|layout|strict|content)/.test(style.contain);
    const willChange = style.willChange
      && /(transform|filter|perspective)/.test(style.willChange);
    if (transform || filter || perspective || contain || willChange) {
      const box = node.getBoundingClientRect();
      return {
        x: box.left + node.clientLeft,
        y: box.top + node.clientTop,
      };
    }
    node = node.parentElement;
  }
  return { x: 0, y: 0 };
}

/* The main panel ("the window where everything lives"): the companion is
   kept inside this rectangle while carried and thrown, so it can roam over
   the content but never escapes the launcher chrome. */
function petMainBounds() {
  const main = document.querySelector(".content");
  const rect = main ? main.getBoundingClientRect() : null;
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { left: 0, top: 0, right: width, bottom: height };
  }
  return {
    left: Math.max(0, rect.left),
    top: Math.max(0, rect.top),
    right: Math.min(width, rect.right),
    bottom: Math.min(height, rect.bottom),
  };
}

/* A viewport layer above the launcher UI. While carried, the companion is
   moved here so it passes over panels and dialogs instead of disappearing
   behind them (the dock's stacking context caps its own z-index). */
function petOverlay() {
  let layer = document.getElementById("pet-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "pet-layer";
    layer.className = "pet-layer";
    document.body.appendChild(layer);
  }
  return layer;
}

function axiBeginHold() {
  clearTimeout(axi.spotTimer);
  axi.spotTimer = 0;
  // The sprite may be mid-stroll, offset from its slot. Measure where it is
  // drawn right now, then stop the walk and lift it from that exact spot so it
  // does not jump away from the pointer.
  const drawn = axi.body ? axi.body.getBoundingClientRect() : null;
  petStopWalking(true);
  const rect = drawn && drawn.width ? drawn : axi.el.getBoundingClientRect();
  petOverlay().appendChild(axi.el);
  try { axi.el.setPointerCapture(axi.pointerId); } catch (err) { /* noop */ }
  axi.el.style.transition = "none";
  axi.el.style.position = "fixed";
  axi.el.style.left = `${rect.left}px`;
  axi.el.style.top = `${rect.top}px`;
  axi.el.style.width = `${rect.width}px`;
  axi.el.style.height = `${rect.height}px`;
  axi.el.style.zIndex = "80";
  axi.el.style.transform = "translate3d(0, 0, 0)";
  axi.origin = {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
  axi.snapSpot = null;
  axi.el.classList.remove("snapped");
  axi.x = 0;
  axi.y = 0;
  axi.tx = 0;
  axi.ty = 0;
  axi.lean = 0;
  axi.holding = true;
  axi.lastX = axi.startX;
  axi.lastY = axi.startY;
  axi.el.classList.add("holding");
  document.body.classList.add("pet-holding");
  document.body.classList.add("pet-dragging");
  axiSetFace(petFace(petKind, "emote"));
  if (!axi.raf) axi.raf = requestAnimationFrame(axiFrame);
}

function axiOnDown(event) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  if (axi.returning || axi.holding) return;
  event.preventDefault();
  petStopWalking(false);
  axi.armed = true;
  axi.moved = false;
  axi.pointerId = event.pointerId;
  axi.startX = event.clientX;
  axi.startY = event.clientY;
  axi.lastX = event.clientX;
  axi.lastY = event.clientY;
  axi.lastMoveTime = performance.now();
  axi.velX = 0;
  axi.velY = 0;
  try { axi.el.setPointerCapture(event.pointerId); } catch (err) { /* noop */ }
}

function axiOnMove(event) {
  if (!axi.armed || event.pointerId !== axi.pointerId) return;
  const now = performance.now();
  const dx = event.clientX - axi.startX;
  const dy = event.clientY - axi.startY;
  if (!axi.holding) {
    if (Math.hypot(dx, dy) < AXI_DRAG_THRESHOLD) return;
    axiBeginHold();
  }
  const dt = (now - axi.lastMoveTime) / 1000;
  if (dt > 0.001 && dt < 0.2) {
    const clamp = (value) => Math.max(-3000, Math.min(3000, value));
    const instX = clamp((event.clientX - axi.lastX) / dt);
    const instY = clamp((event.clientY - axi.lastY) / dt);
    axi.velX = axi.velX * 0.6 + instX * 0.4;
    axi.velY = axi.velY * 0.6 + instY * 0.4;
  } else if (dt >= 0.2) {
    axi.velX = 0;
    axi.velY = 0;
  }
  axi.lastX = event.clientX;
  axi.lastY = event.clientY;
  axi.lastMoveTime = now;
  axi.moved = true;
  /* Follow the grab point under the cursor, but stay inside the main
     panel. No magnetic snap while carrying: the perch pulls Axi in only on
     release, when he falls back to the bottom. */
  const origin = axi.origin;
  if (origin) {
    const box = petMainBounds();
    const minDx = box.left - origin.left;
    const maxDx = Math.max(minDx,
      box.right - origin.width - origin.left);
    const minDy = box.top - origin.top;
    const maxDy = Math.max(minDy,
      box.bottom - origin.height - origin.top);
    axi.tx = Math.max(minDx, Math.min(maxDx, dx));
    axi.ty = Math.max(minDy, Math.min(maxDy, dy));
  } else {
    axi.tx = dx;
    axi.ty = dy;
  }
  petClearDrop();
}

function axiResetInline() {
  const style = axi.el.style;
  style.position = "";
  style.left = "";
  style.top = "";
  style.width = "";
  style.height = "";
  style.zIndex = "";
  style.transform = "";
  style.transition = "";
}

/* ------------------------------------------------------------- walking */

/* Horizontal travel available on the current perch, as offsets from the
   spot the companion was placed at. On the top bar it may roam the empty
   run up to the search and tabs; on the shelves it uses their full width. */
function petWalkBounds() {
  if (!axi.el) return { min: 0, max: 0 };
  if (petSpot === "top") {
    const slot = petTopSlot();
    const topbar = document.querySelector(".topbar");
    if (!petVisible(slot) || !petVisible(topbar)) return { min: 0, max: 0 };
    const slotRect = slot.getBoundingClientRect();
    const bar = topbar.getBoundingClientRect();
    /* The stroll stays in the empty run next to the slot: the brand lockup
       and the orb on its left, the search field and the tabs on its right,
       are interface the companion must never sit on. */
    const before = slot.previousElementSibling;
    const leftEdge = petVisible(before)
      ? before.getBoundingClientRect().right + 8
      : bar.left + 6;
    const right = document.querySelector(".topbar-search")
      || document.querySelector(".topbar-center")
      || document.querySelector(".topbar-right");
    const rightEdge = petVisible(right)
      ? right.getBoundingClientRect().left - 12
      : bar.right - 26;
    return {
      min: Math.min(0, leftEdge - slotRect.left),
      max: Math.max(0, rightEdge - slotRect.right),
    };
  }
  const parent = axi.el.parentElement;
  if (!parent) return { min: 0, max: 0 };
  const petWidth = axi.el.getBoundingClientRect().width || 58;
  if (petSpot === "main") {
    const box = petMainBounds();
    const track = parent.getBoundingClientRect();
    const centreLeft = track.left + track.width / 2 - petWidth / 2;
    return {
      min: box.left + 6 - centreLeft,
      max: Math.max(box.left + 6 - centreLeft,
        box.right - petWidth - 6 - centreLeft),
    };
  }
  const room = Math.max(0, ((parent.clientWidth || 0) - petWidth) / 2 - 6);
  return { min: -room, max: room };
}

function petClearWalk() {
  clearTimeout(axi.walkTimer);
  axi.walkTimer = 0;
}

function petStopWalking(reset) {
  petClearWalk();
  axi.walking = false;
  if (axi.el) axi.el.classList.remove("walking");
  if (reset && axi.body) {
    axi.walkOffset = 0;
    axi.body.style.transition = "";
    axi.body.style.transform = "";
  }
}

function petScheduleWalk(delay) {
  if (!petEnabled || !axi.el || axi.holding || axi.returning) return;
  petClearWalk();
  const wait = delay == null
    ? PET_WALK_IDLE_MIN
      + Math.random() * (PET_WALK_IDLE_MAX - PET_WALK_IDLE_MIN)
    : delay;
  axi.walkTimer = setTimeout(petBeginWalk, wait);
}

/* One walk cycle: stroll for two or three seconds, stop, turn around and
   later stroll back the other way. The position accumulates, so the pet roams
   the whole perch instead of circling a fixed spawn point. */
function petBeginWalk() {
  axi.walkTimer = 0;
  if (!axi.el || !axi.body || axi.holding || axi.returning
      || !petVisible(axi.el)) {
    petScheduleWalk(6000);
    return;
  }
  const bounds = petWalkBounds();
  if (bounds.max - bounds.min < 10) {
    petScheduleWalk(7000);
    return;
  }
  const current = Math.max(bounds.min,
    Math.min(bounds.max, axi.walkOffset || 0));
  let dir = axi.walkDir || (Math.random() < 0.5 ? -1 : 1);
  const duration = PET_WALK_STEP_MIN
    + Math.random() * (PET_WALK_STEP_MAX - PET_WALK_STEP_MIN);
  const speed = 26 + Math.random() * 10;
  const distance = speed * duration / 1000;
  let target = current + dir * distance;
  if (target >= bounds.max) target = bounds.max;
  else if (target <= bounds.min) target = bounds.min;
  if (Math.abs(target - current) < 1) {
    dir = -dir;
    target = Math.max(bounds.min,
      Math.min(bounds.max, current + dir * distance));
  }
  /* The sprite is drawn facing left, so walking right needs the mirror. */
  const facing = target >= current ? -1 : 1;
  axi.walkOffset = target;
  axi.walkDir = dir;
  axi.walking = true;
  axi.el.classList.add("walking");
  /* Flip to face the new direction instantly (no mirrored animation), then
     slide there. Separating the two transforms keeps the turn from squashing
     the sprite through the transition. */
  axi.body.style.transition = "none";
  axi.body.style.transform =
    `translateX(${current.toFixed(1)}px) scaleX(${facing})`;
  void axi.body.offsetWidth;
  axi.body.style.transition = `transform ${Math.round(duration)}ms linear`;
  axi.body.style.transform = `translateX(${target.toFixed(1)}px) scaleX(${facing})`;
  axi.walkTimer = setTimeout(() => {
    axi.walkTimer = 0;
    if (axi.holding || axi.returning) return;
    /* Rest for a moment at the end of the stroll, then head the other way. */
    petStopWalking(false);
    axi.walkDir = -axi.walkDir;
    petScheduleWalk(1200 + Math.random() * 2800);
  }, duration + 140);
}

/* Released mid-air: Axi falls under gravity to the dock at the bottom and
   lands with a small hop instead of snapping back to his spot. */
function axiFallToDock() {
  const from = axi.el.getBoundingClientRect();
  const dock = petMainDock();
  const ground = dock && petVisible(dock)
    ? dock.getBoundingClientRect()
    : null;
  const box = petMainBounds();
  const width = from.width || 58;
  const height = from.height || 58;
  const minLeft = box.left + 4;
  const maxLeft = Math.max(minLeft, box.right - width - 4);
  const minTop = box.top + 4;
  const groundY = Math.max(minTop, Math.min(box.bottom - height,
    (ground ? ground.bottom : box.bottom) - height));
  let x = Math.max(minLeft, Math.min(from.left, maxLeft));
  let y = Math.max(minTop, Math.min(from.top, groundY));
  const offset = petFixedOrigin();
  const style = axi.el.style;
  style.transition = "none";
  style.position = "fixed";
  style.left = `${from.left - offset.x}px`;
  style.top = `${from.top - offset.y}px`;
  style.width = `${width}px`;
  style.height = `${height}px`;
  style.transform = "translate3d(0, 0, 0)";

  /* Carry the drag speed into the throw. Releasing after pausing lets the
     momentum fade so a still drop just falls straight down. */
  const idle = Math.max(0, performance.now() - (axi.lastMoveTime || 0));
  const decay = idle <= 90 ? 1 : idle >= 260 ? 0 : 1 - (idle - 90) / 170;
  const limit = (value, max) => Math.max(-max, Math.min(max, value));
  let vx = limit(axi.velX * decay, 2200);
  let vy = limit(axi.velY * decay, 1800);
  let bounces = 0;
  let resting = false;
  let last = performance.now();
  const started = last;

  const finish = () => {
    axiResetInline();
    applyPetSpot("main", { persist: false });
    /* Apply the landing offset in the same frame with transitions off, so
       the pet never flashes at the dock's centre. */
    axi.el.style.transition = "none";
    axi.el.style.transform = "translate3d(0, 0, 0)";
    const dockNow = petMainDock();
    if (dockNow && axi.body) {
      const track = dockNow.getBoundingClientRect();
      const centreLeft = track.left + track.width / 2 - width / 2;
      const boxNow = petMainBounds();
      const minOffset = boxNow.left + 6 - centreLeft;
      const maxOffset = Math.max(minOffset,
        boxNow.right - width - 6 - centreLeft);
      const settle = Math.max(minOffset, Math.min(maxOffset, x - centreLeft));
      axi.walkOffset = settle;
      axi.body.style.transition = "none";
      axi.body.style.transform = `translateX(${settle.toFixed(1)}px)`;
    }
    void axi.el.offsetWidth;
    requestAnimationFrame(() => {
      if (!axi.holding && !axi.returning) {
        axi.el.style.transition = "";
        axi.el.style.transform = "";
      }
    });
    axiSetFace(petFace(petKind, "idle"));
    axi.returning = false;
    petScheduleWalk(1800);
  };

  const step = (now) => {
    const dt = Math.min(0.032, Math.max(0.001, (now - last) / 1000));
    last = now;
    if (!axi.returning) return;
    if (!resting) {
      vy += 3200 * dt;
      x += vx * dt;
      y += vy * dt;
      if (x < minLeft) {
        x = minLeft;
        vx = Math.abs(vx) * 0.5;
      } else if (x > maxLeft) {
        x = maxLeft;
        vx = -Math.abs(vx) * 0.5;
      }
      if (y < minTop) {
        y = minTop;
        vy = Math.max(0, -vy) * 0.3;
      }
      if (y >= groundY) {
        y = groundY;
        if (vy > 260 && bounces < 2) {
          vy = -vy * 0.34;
          vx *= 0.68;
          bounces += 1;
        } else {
          vy = 0;
          resting = true;
        }
      }
    } else {
      x += vx * dt;
      vx *= Math.exp(-6 * dt);
      if (Math.abs(vx) < 14) vx = 0;
      if (x < minLeft) { x = minLeft; vx = 0; }
      else if (x > maxLeft) { x = maxLeft; vx = 0; }
    }
    const dx = x - from.left;
    const dy = y - from.top;
    const tilt = resting
      ? 0 : Math.max(-14, Math.min(14, vx / 110));
    style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) `
      + `rotate(${tilt.toFixed(2)}deg)`;
    if ((resting && vx === 0) || now - started > 4000) {
      finish();
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function axiOnUp(event) {
  if (!axi.armed || event.pointerId !== axi.pointerId) return;
  axi.armed = false;
  try { axi.el.releasePointerCapture(event.pointerId); } catch (err) { /* noop */ }
  axi.pointerId = null;
  if (!axi.holding) {
    if (!axi.moved) {
      axiPet();
      petScheduleWalk(1500);
    }
    return;
  }
  const wasMoved = axi.moved;
  axi.holding = false;
  if (axi.raf) {
    cancelAnimationFrame(axi.raf);
    axi.raf = 0;
  }
  axi.el.classList.remove("holding");
  petSetSnap(null);
  document.body.classList.remove("pet-holding");
  document.body.classList.remove("pet-dragging");
  petClearDrop();
  axi.returning = true;
  if (!wasMoved) {
    axiResetInline();
    axiSetFace(petFace(petKind, "idle"));
    axi.returning = false;
    axiPet();
    petScheduleWalk(1500);
    return;
  }
  axiFallToDock();
}

/* A plain click (no drag) is a pat: short emote and a hop. */
function axiPet() {
  clearTimeout(axi.emoteTimer);
  axi.el.classList.remove("hop");
  void axi.el.offsetWidth;
  axi.el.classList.add("hop");
  axiSetFace(petFace(petKind, "emote"));
  axi.emoteTimer = setTimeout(() => {
    axi.el.classList.remove("hop");
    axiSetFace(petFace(petKind, "idle"));
  }, 640);
}

function axiInit() {
  axi.el = $("#pet");
  axi.img = $("#pet-img");
  axi.body = $("#pet-body");
  axi.slot = $("#pet-slot");
  if (!axi.el || !axi.img || !axi.body || !axi.slot) return;
  /* Warm the browser cache so a face swap never stutters. */
  Object.values(PETS).forEach((art) => {
    [art.idle, art.emote].forEach((src) => {
      const img = new Image();
      img.src = src;
    });
  });
  axi.el.addEventListener("pointerdown", axiOnDown);
  /* Window-level move/up handlers keep the drag alive even after the sprite
     is lifted into the overlay layer and passes over other elements. */
  window.addEventListener("pointermove", axiOnMove);
  window.addEventListener("pointerup", axiOnUp);
  window.addEventListener("pointercancel", axiOnUp);
  axi.el.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      petStopWalking(false);
      axiPet();
      petScheduleWalk(1500);
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && axi.holding) {
      axi.tx = 0;
      axi.ty = 0;
      axiOnUp({ pointerId: axi.pointerId });
    }
  });
  window.addEventListener("blur", () => {
    if (axi.holding && axi.pointerId !== null) {
      axi.tx = 0;
      axi.ty = 0;
      axiOnUp({ pointerId: axi.pointerId });
    }
  });
  /* Axi stays at the bottom of the panel regardless of older saved spots. */
  applyPetSpot("main", { persist: false });
  petScheduleWalk(3200);
}

axiInit();
