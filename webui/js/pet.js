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
const PET_SPOTS = ["top", "home", "main"];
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
let petSpot = "top";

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
  const aside = document.querySelector(".home-friends");
  if (petVisible(aside) && petNear(aside, x, y, PET_DROP_MARGIN)) return "home";
  const main = petMainDock();
  if (petVisible(main) && petNear(main, x, y, PET_DROP_MARGIN)) return "main";
  const topbar = document.querySelector(".topbar");
  if (petVisible(topbar) && petNear(topbar, x, y, PET_TOP_DROP_MARGIN)) {
    return "top";
  }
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
  const next = PET_SPOTS.includes(spot) ? spot : "top";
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

function axiBeginHold() {
  clearTimeout(axi.spotTimer);
  axi.spotTimer = 0;
  // The sprite may be mid-stroll, offset from its slot. Measure where it is
  // drawn right now, then stop the walk and lift it from that exact spot so it
  // does not jump away from the pointer.
  const drawn = axi.body ? axi.body.getBoundingClientRect() : null;
  petStopWalking(true);
  const rect = drawn && drawn.width ? drawn : axi.el.getBoundingClientRect();
  axi.el.style.transition = "none";
  axi.el.style.position = "fixed";
  axi.el.style.left = `${rect.left}px`;
  axi.el.style.top = `${rect.top}px`;
  axi.el.style.width = `${rect.width}px`;
  axi.el.style.height = `${rect.height}px`;
  axi.el.style.zIndex = "80";
  axi.el.style.transform = "translate3d(0, 0, 0)";
  axi.origin = {
    left: parseFloat(axi.el.style.left) || rect.left,
    top: parseFloat(axi.el.style.top) || rect.top,
    width: parseFloat(axi.el.style.width) || rect.width,
    height: parseFloat(axi.el.style.height) || rect.height,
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
  try { axi.el.setPointerCapture(event.pointerId); } catch (err) { /* noop */ }
}

function axiOnMove(event) {
  if (!axi.armed || event.pointerId !== axi.pointerId) return;
  const dx = event.clientX - axi.startX;
  const dy = event.clientY - axi.startY;
  if (!axi.holding) {
    if (Math.hypot(dx, dy) < AXI_DRAG_THRESHOLD) return;
    axiBeginHold();
  }
  axi.moved = true;
  axi.lastX = event.clientX;
  axi.lastY = event.clientY;
  /* Follow the cursor, but latch onto a perch when it is within reach. The
     snap target is fixed, so the easing in axiFrame() lets the pet glide
     onto the surface instead of jumping. */
  const snap = petSnapSurface(axi.lastX, axi.lastY);
  petSetSnap(snap);
  const target = snap ? petSnapTarget(snap) : null;
  if (target) {
    axi.tx = target.x;
    axi.ty = target.y;
  } else {
    axi.tx = dx;
    axi.ty = dy;
  }
  petUpdateDrop(axi.lastX, axi.lastY);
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
  const canDrop = wasMoved && event.type !== "pointercancel"
    && Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
  /* Resolve the drop before clearing pet-dragging: the shelf on the main
     panel only has a box while the pet is carried. */
  const drop = canDrop
    ? axi.snapSpot || petDropSpot(event.clientX, event.clientY)
    : petSpot;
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
  if (drop !== petSpot) {
    applyPetSpot(drop, { persist: true, animate: true });
    axiSetFace(petFace(petKind, "idle"));
    axi.returning = false;
    petScheduleWalk(2800);
    return;
  }
  axi.el.style.transition =
    "transform .34s cubic-bezier(.2, .8, .3, 1)";
  axi.el.style.transform = "translate3d(0, 0, 0) rotate(0deg)";
  setTimeout(() => {
    axiResetInline();
    axiSetFace(petFace(petKind, "idle"));
    axi.returning = false;
    petScheduleWalk(2400);
  }, 360);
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
  axi.el.addEventListener("pointermove", axiOnMove);
  axi.el.addEventListener("pointerup", axiOnUp);
  axi.el.addEventListener("pointercancel", axiOnUp);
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
  /* Restore the perch chosen last time: the top bar or the main menu panel. */
  let savedSpot = "top";
  try {
    savedSpot = localStorage.getItem(PET_SPOT_KEY) || "top";
  } catch (err) { /* storage may be unavailable */ }
  applyPetSpot(savedSpot, { persist: false });
  petScheduleWalk(3200);
}

axiInit();
