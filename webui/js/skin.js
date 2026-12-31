"use strict";

/* ------------------------------------------------------------------ skin */

const skin = {
  data: "", variant: "classic", type: "", account: "", busy: false, seq: 0,
};

const skinHistory = {
  items: [], seq: 0, busy: false, confirm: false, timer: null,
};

/* The skin library lives in Settings → Skins: the 3D preview on the left and
   the saved, standard and cape collections on the right. */
const skinPicker = {
  open: false,
  standard: [],
  standardSrc: "",
  standardSource: "",
  capes: [],
  cape: "",
  capesError: "",
  capesBusy: false,
  capesSeq: 0,
  capeSeq: 0,
  capeChain: Promise.resolve(),
  capesFor: "",
  capesOk: false,
  capePending: new Set(),
};

function skinLibraryReason() {
  const account = (S.accounts || []).find((item) => item.id === skin.account);
  return account && account.type === "microsoft" ? ""
    : "A Microsoft account is required to change your skin.";
}

function setSkinVariantButtons(variant) {
  $$("#skin-library-seg button, #skin-edit-arms .skin-arm-option")
    .forEach((button) => {
      const on = button.dataset.skinVariant === variant;
      button.classList.toggle("on", on);
      button.setAttribute("aria-checked", on ? "true" : "false");
    });
  updateSegFill($("#skin-library-seg"));
}

function setSkinVariantEnabled(enabled) {
  const reason = enabled ? ""
    : "A Microsoft account is required to change the skin model.";
  $$("#skin-library-seg button, #skin-edit-arms .skin-arm-option")
    .forEach((button) => {
      button.disabled = false;
      gateControl(button, reason);
    });
}

const skinView = {
  tex: null,
  src: "",
  token: 0,
  variant: "classic",
  ready: false,
  capeTex: null,
  capeSrc: "",
  capeToken: 0,
  yaw: 0,
  pitch: 0,
  targetYaw: 0,
  targetPitch: 0,
  bodyYaw: 0,
  bodyPitch: 0,
  targetBodyYaw: 0,
  targetBodyPitch: 0,
  dragging: false,
  lastX: 0,
  lastY: 0,
  idleTimer: 0,
  raf: 0,
  /* Idle "breathing" animation: time since it started and the current set
     of offsets shared by every vertex of a frame. */
  idleT: 0,
  lastT: 0,
  idle: null,
};

function skinRotateY(x, z, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [x * c + z * s, -x * s + z * c];
}

function skinRotateX(y, z, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [y * c - z * s, y * s + z * c];
}

/* Idle motion: the model keeps its feet planted and simply breathes. The
   arms and legs swing a little with every breath, the head drifts and the
   cape flutters. `prefers-reduced-motion` keeps skinView.idle null, so the
   pose stays perfectly still for those users. */
function skinIdleOffsets() {
  const t = skinView.idleT;
  const breath = Math.sin(t * 1.35);
  const sway = Math.sin(t * 0.55);
  return {
    bob: breath * 0.05,
    sway: sway * 0.022,
    head: breath * 0.012,
    headYaw: Math.sin(t * 0.45) * 0.045,
    armR: breath * 0.04,
    armL: -breath * 0.04,
    legR: -breath * 0.01,
    legL: breath * 0.01,
    cape: 0.022 + Math.sin(t * 1.55 + 0.4) * 0.04,
  };
}

function skinLimbAngle(group) {
  const idle = skinView.idle;
  return idle ? idle[group] || 0 : 0;
}

/* Rotate a limb or cape vertex around its pivot (shoulder, hip, cape top). */
function skinLimbVertex(x, y, z, group, pivot) {
  const angle = skinLimbAngle(group);
  if (!pivot || !angle) return [x, y, z];
  const rot = skinRotateX(y - pivot[1], z - pivot[2], angle);
  return [x, rot[0] + pivot[1], rot[1] + pivot[2]];
}

function skinPlaceVertex(point, group, pivot) {
  let [x, y, z] = point;
  if (group === "head") {
    const idle = skinView.idle || { head: 0, headYaw: 0 };
    const pitch = skinRotateX(y - 24, z, skinView.pitch + idle.head);
    const yaw = skinRotateY(x, pitch[1], skinView.yaw + idle.headYaw);
    x = yaw[0];
    z = yaw[1];
    y = pitch[0] + 24;
  } else if (pivot) {
    const rotated = skinLimbVertex(x, y, z, group, pivot);
    x = rotated[0];
    y = rotated[1];
    z = rotated[2];
  }
  const sway = skinView.idle ? skinView.idle.sway : 0;
  const tilt = skinRotateX(y - 16, z, skinView.bodyPitch);
  y = tilt[0] + 16;
  z = tilt[1];
  const body = skinRotateY(x, z, skinView.bodyYaw + sway);
  return { x: body[0], y, z: body[1] };
}

function skinRotateNormal(normal, group, pivot) {
  let [x, y, z] = normal;
  if (group === "head") {
    const idle = skinView.idle || { head: 0, headYaw: 0 };
    const pitch = skinRotateX(y, z, skinView.pitch + idle.head);
    const yaw = skinRotateY(x, pitch[1], skinView.yaw + idle.headYaw);
    x = yaw[0];
    z = yaw[1];
    y = pitch[0];
  } else if (pivot) {
    const angle = skinLimbAngle(group);
    if (angle) {
      const rot = skinRotateX(y, z, angle);
      y = rot[0];
      z = rot[1];
    }
  }
  const sway = skinView.idle ? skinView.idle.sway : 0;
  const tilt = skinRotateX(y, z, skinView.bodyPitch);
  y = tilt[0];
  z = tilt[1];
  const body = skinRotateY(x, z, skinView.bodyYaw + sway);
  return [body[0], y, body[1]];
}

/* Boxes in skin pixels: head 8³, torso 8×12×4, limbs 4 (or slim 3) wide.
   Limbs and the cape carry a pivot so the idle animation can swing them
   around the shoulder, hip and shoulders respectively. */
function skinBoxes(variant) {
  const armW = variant === "slim" ? 3 : 4;
  const armR = -4 - armW;
  const armL = 4 + armW;
  const boxes = [];
  const add = (group, x0, x1, y0, y1, z0, z1,
               u, v, w, h, d, inflate = 0, pivot = null) => {
    boxes.push({
      group,
      x0: x0 - inflate, x1: x1 + inflate,
      y0: y0 - inflate, y1: y1 + inflate,
      z0: z0 - inflate, z1: z1 + inflate,
      u, v, w, h, d, pivot,
    });
  };
  add("head", -4, 4, 24, 32, -4, 4, 0, 0, 8, 8, 8);
  add("head", -4, 4, 24, 32, -4, 4, 32, 0, 8, 8, 8, 0.5);
  add("body", -4, 4, 12, 24, -2, 2, 16, 16, 8, 12, 4);
  add("body", -4, 4, 12, 24, -2, 2, 16, 32, 8, 12, 4, 0.5);
  add("armR", armR, -4, 12, 24, -2, 2, 40, 16, armW, 12, 4,
    0, [(armR - 4) / 2, 24, 0]);
  add("armR", armR, -4, 12, 24, -2, 2, 40, 32, armW, 12, 4, 0.5,
    [(armR - 4) / 2, 24, 0]);
  add("armL", 4, armL, 12, 24, -2, 2, 32, 48, armW, 12, 4,
    0, [(4 + armL) / 2, 24, 0]);
  add("armL", 4, armL, 12, 24, -2, 2, 48, 48, armW, 12, 4, 0.5,
    [(4 + armL) / 2, 24, 0]);
  add("legR", -4, 0, 0, 12, -2, 2, 0, 16, 4, 12, 4, 0, [-2, 12, 0]);
  add("legR", -4, 0, 0, 12, -2, 2, 0, 32, 4, 12, 4, 0.5, [-2, 12, 0]);
  add("legL", 0, 4, 0, 12, -2, 2, 16, 48, 4, 12, 4, 0, [2, 12, 0]);
  add("legL", 0, 4, 0, 12, -2, 2, 0, 48, 4, 12, 4, 0.5, [2, 12, 0]);
  return boxes;
}

/* Six faces of a box; corners follow the skin's unwrapped texture net. */
function skinBoxFaces(box) {
  const { x0, x1, y0, y1, z0, z1, u, v, w, h, d } = box;
  const faces = [];
  const add = (src, pts, normal) => faces.push({
    src, pts, normal, group: box.group, pivot: box.pivot,
  });
  add([u + d, v + d, w, h], [
    [x0, y1, z1], [x1, y1, z1], [x1, y0, z1], [x0, y0, z1]], [0, 0, 1]);
  add([u + 2 * d + w, v + d, w, h], [
    [x1, y1, z0], [x0, y1, z0], [x0, y0, z0], [x1, y0, z0]], [0, 0, -1]);
  add([u, v + d, d, h], [
    [x0, y1, z0], [x0, y1, z1], [x0, y0, z1], [x0, y0, z0]], [-1, 0, 0]);
  add([u + d + w, v + d, d, h], [
    [x1, y1, z1], [x1, y1, z0], [x1, y0, z0], [x1, y0, z1]], [1, 0, 0]);
  add([u + d, v, w, d], [
    [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], [0, 1, 0]);
  add([u + d + w, v, w, d], [
    [x1, y0, z0], [x0, y0, z0], [x0, y0, z1], [x1, y0, z1]], [0, -1, 0]);
  return faces;
}

/* Legacy 64×32 skins get the left limbs mirrored into the modern slots. */
function prepareSkinTexture(img) {
  const tex = document.createElement("canvas");
  tex.width = 64;
  tex.height = 64;
  const ctx = tex.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  const legacy = img.naturalHeight <= 32;
  ctx.drawImage(img, 0, 0, 64, legacy ? 32 : 64);
  if (!legacy) return tex;
  const mirror = (sx, sy, w, h, dx, dy) => {
    ctx.save();
    ctx.translate(dx + w, dy);
    ctx.scale(-1, 1);
    ctx.drawImage(img, sx, sy, w, h, 0, 0, w, h);
    ctx.restore();
  };
  /* Left leg from the right leg. */
  mirror(4, 16, 4, 4, 20, 48);
  mirror(8, 16, 4, 4, 24, 48);
  mirror(8, 20, 4, 12, 16, 52);
  mirror(4, 20, 4, 12, 20, 52);
  mirror(0, 20, 4, 12, 24, 52);
  mirror(12, 20, 4, 12, 28, 52);
  /* Left arm from the right arm. */
  mirror(44, 16, 4, 4, 36, 48);
  mirror(48, 16, 4, 4, 40, 48);
  mirror(48, 20, 4, 12, 32, 52);
  mirror(44, 20, 4, 12, 36, 52);
  mirror(40, 20, 4, 12, 40, 52);
  mirror(52, 20, 4, 12, 44, 52);
  return tex;
}

function renderSkinView(target) {
  const canvas = target || $("#skin-canvas");
  if (!canvas || !skinView.ready || !skinView.tex) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round((rect.width || canvas.width / dpr) * dpr));
  const height = Math.max(1,
    Math.round((rect.height || canvas.height / dpr) * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = false;

  skinView.idle = skinView.idleT > 0 ? skinIdleOffsets() : null;
  const idle = skinView.idle || { bob: 0 };
  const scale = Math.min(width / 19, height / 35);
  const cx = width / 2;
  const cy = height / 2;
  const project = (p) =>
    [cx + p.x * scale, cy - (p.y - 16 + idle.bob) * scale];

  /* The shadow shrinks and fades slightly as the model floats up. */
  const lift = idle.bob;
  ctx.fillStyle = `rgba(0, 0, 0, ${0.3 - lift * 0.06})`;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 16 * scale, (6.4 - lift * 0.45) * scale,
    1.3 * scale, 0, 0, Math.PI * 2);
  ctx.fill();

  const queue = [];
  const addBox = (box, tex, cape) => {
    for (const face of skinBoxFaces(box)) {
      const normal = skinRotateNormal(face.normal, face.group, face.pivot);
      if (normal[2] <= 0.02) continue;
      const placed = face.pts
        .map((pt) => skinPlaceVertex(pt, face.group, face.pivot));
      let depth = 0;
      for (const p of placed) depth += p.z;
      // The first half of a cape texture is the side that faces away from the
      // body, so the visible back of the cape uses it instead of the mirrored
      // inner half a plain box unwrap would pick.
      const src = cape && face.normal[2] < 0 ? [1, 1, 10, 16] : face.src;
      queue.push({
        src,
        tex,
        pts: placed.map(project),
        depth: depth / 4,
      });
    }
  };
  for (const box of skinBoxes(skinView.variant)) {
    addBox(box, skinView.tex, false);
  }
  if (skinView.capeTex) {
    addBox({
      group: "cape",
      x0: -5, x1: 5, y0: 8, y1: 24, z0: -3, z1: -2,
      u: 0, v: 0, w: 10, h: 16, d: 1,
      pivot: [0, 24, -2.5],
    }, skinView.capeTex, true);
  }
  queue.sort((a, b) => a.depth - b.depth);

  for (const face of queue) {
    const pts = face.pts;
    let mx = 0;
    let my = 0;
    for (const p of pts) {
      mx += p[0];
      my += p[1];
    }
    mx /= 4;
    my /= 4;
    /* Grow each quad by ~0.7px so neighbouring faces never leave seams. */
    const grown = pts.map(([x, y]) => {
      const dx = x - mx;
      const dy = y - my;
      const len = Math.hypot(dx, dy) || 1;
      return [x + (dx / len) * 0.7, y + (dy / len) * 0.7];
    });
    const [sx, sy, sw, sh] = face.src;
    const p0 = grown[0];
    const p1 = grown[1];
    const p3 = grown[3];
    ctx.setTransform(
      p1[0] - p0[0], p1[1] - p0[1],
      p3[0] - p0[0], p3[1] - p0[1],
      p0[0], p0[1]);
    ctx.drawImage(face.tex, sx, sy, sw, sh, 0, 0, 1, 1);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/* A still, slightly turned 3D pose for the skin cards. It borrows the live
   renderer, then restores every field the page preview owns. */
function renderSkinThumb(canvas, tex, variant) {
  if (!canvas || !tex) return;
  const saved = {
    tex: skinView.tex,
    src: skinView.src,
    ready: skinView.ready,
    variant: skinView.variant,
    yaw: skinView.yaw,
    pitch: skinView.pitch,
    bodyYaw: skinView.bodyYaw,
    bodyPitch: skinView.bodyPitch,
    capeTex: skinView.capeTex,
    idle: skinView.idle,
    idleT: skinView.idleT,
  };
  skinView.tex = tex;
  skinView.ready = true;
  skinView.variant = variant === "slim" ? "slim" : "classic";
  skinView.yaw = 0;
  skinView.pitch = 0;
  skinView.bodyYaw = -0.3;
  skinView.bodyPitch = 0;
  skinView.capeTex = null;
  skinView.idle = null;
  skinView.idleT = 0;
  try {
    renderSkinView(canvas);
  } finally {
    Object.assign(skinView, saved);
  }
}

function skinMotionAllowed() {
  return !(window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function skinLoop(ts) {
  skinView.raf = 0;
  if (!skinView.ready || !skinVisible()) {
    skinView.lastT = 0;
    return;
  }
  const now = typeof ts === "number" ? ts : performance.now();
  if (!skinView.lastT) skinView.lastT = now;
  const dt = Math.min(0.05, Math.max(0, (now - skinView.lastT) / 1000));
  skinView.lastT = now;
  const animate = skinMotionAllowed();
  if (animate) skinView.idleT += dt;
  else skinView.idleT = 0;
  const ease = 0.2;
  skinView.yaw += (skinView.targetYaw - skinView.yaw) * ease;
  skinView.pitch += (skinView.targetPitch - skinView.pitch) * ease;
  skinView.bodyYaw += (skinView.targetBodyYaw - skinView.bodyYaw) * ease;
  skinView.bodyPitch += (skinView.targetBodyPitch - skinView.bodyPitch) * ease;
  renderSkinView();
  const turning = Math.abs(skinView.targetYaw - skinView.yaw) > 0.0005
    || Math.abs(skinView.targetPitch - skinView.pitch) > 0.0005
    || Math.abs(skinView.targetBodyYaw - skinView.bodyYaw) > 0.0005
    || Math.abs(skinView.targetBodyPitch - skinView.bodyPitch) > 0.0005;
  if (animate || turning) {
    skinView.raf = requestAnimationFrame(skinLoop);
  } else {
    skinView.lastT = 0;
  }
}

/* The live preview lives on the Skins page, so it only animates there. */
function skinVisible() {
  return screen === "skins";
}

function kickSkinView() {
  if (!skinView.ready || !skinVisible()) return;
  if (!skinView.raf) skinView.raf = requestAnimationFrame(skinLoop);
}

function stopSkinView() {
  if (skinView.raf) cancelAnimationFrame(skinView.raf);
  skinView.raf = 0;
  skinView.lastT = 0;
  skinView.dragging = false;
  skinView.targetYaw = 0;
  skinView.targetPitch = 0;
  skinView.targetBodyYaw = 0;
  skinView.targetBodyPitch = 0;
  cancelSkinSpinReset();
  const canvas = $("#skin-canvas");
  if (canvas) canvas.classList.remove("dragging");
}

/* A model left turned for a while goes back to its front view, so the skin
   screen always settles on the same pose. */
const SKIN_SPIN_IDLE_MS = 5000;

function cancelSkinSpinReset() {
  if (skinView.idleTimer) window.clearTimeout(skinView.idleTimer);
  skinView.idleTimer = 0;
}

function scheduleSkinSpinReset() {
  cancelSkinSpinReset();
  skinView.idleTimer = window.setTimeout(() => {
    skinView.idleTimer = 0;
    if (skinView.dragging) {
      scheduleSkinSpinReset();
      return;
    }
    if (!skinView.targetBodyYaw && !skinView.targetBodyPitch) return;
    skinView.targetBodyYaw = 0;
    skinView.targetBodyPitch = 0;
    kickSkinView();
  }, SKIN_SPIN_IDLE_MS);
}

/* Where the head sits when the model stands still (yaw/pitch = 0). The renderer
   draws the head centre 12 skin pixels above the canvas middle, so distances
   are measured from that point: a pointer exactly over the resting head looks
   straight ahead. */
function skinHeadAnchor(rect) {
  const scale = Math.min(rect.width / 19, rect.height / 35);
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2 - 12 * scale,
  };
}

/* The head follows the cursor anywhere in the window. */
function trackSkinPointer(event) {
  if (!skinVisible()) return;
  const canvas = $("#skin-canvas");
  if (!canvas || !skinView.ready) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const anchor = skinHeadAnchor(rect);
  const nx = (event.clientX - anchor.x) / (rect.width / 2);
  const ny = (event.clientY - anchor.y) / (rect.height / 2);
  /* The head follows the cursor in every direction. */
  skinView.targetYaw = Math.max(-1, Math.min(1, nx)) * 0.9;
  skinView.targetPitch = Math.max(-1, Math.min(1, ny)) * 0.55;
  kickSkinView();
}

function skinDragStart(event) {
  if (!skinView.ready || event.button !== 0) return;
  skinView.dragging = true;
  skinView.lastX = event.clientX;
  skinView.lastY = event.clientY;
  cancelSkinSpinReset();
  event.currentTarget.classList.add("dragging");
  if (event.currentTarget.setPointerCapture) {
    event.currentTarget.setPointerCapture(event.pointerId);
  }
}

function skinDragMove(event) {
  if (!skinView.dragging) return;
  const dx = event.clientX - skinView.lastX;
  skinView.lastX = event.clientX;
  skinView.lastY = event.clientY;
  /* Dragging spins the model left/right only. */
  skinView.targetBodyYaw += dx * 0.012;
  skinView.targetBodyPitch = 0;
  scheduleSkinSpinReset();
  kickSkinView();
}

function skinDragEnd(event) {
  if (!skinView.dragging) return;
  skinView.dragging = false;
  if (skinView.targetBodyYaw || skinView.targetBodyPitch) {
    scheduleSkinSpinReset();
  }
  event.currentTarget.classList.remove("dragging");
  if (event.currentTarget.releasePointerCapture) {
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch (error) {
      /* pointer capture may already be gone */
    }
  }
}

function drawSkinPreview(dataUrl, variant) {
  const canvas = $("#skin-canvas");
  if (!canvas) return;
  skinView.variant = variant === "slim" ? "slim" : "classic";
  if (!dataUrl) {
    skinView.token += 1;
    skinView.src = "";
    skinView.tex = null;
    skinView.ready = false;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  if (dataUrl === skinView.src && skinView.tex) {
    kickSkinView();
    return;
  }
  const token = ++skinView.token;
  const img = new Image();
  img.onload = () => {
    if (token !== skinView.token) return;
    skinView.src = dataUrl;
    skinView.tex = prepareSkinTexture(img);
    skinView.ready = true;
    kickSkinView();
    renderSkinPickerStandard();
  };
  img.src = dataUrl;
}

/* Small flat full-body thumbnail in the account card. It draws the front
   faces of the same 64×64 texture the 3D editor uses, so the accounts page
   shows the active build's skin without spinning up a second WebGL-style
   scene. */
const accountSkinPreview = {
  id: "", data: "", src: "", variant: "classic", tex: null, token: 0, seq: 0,
};

/* Flat full-body front view, shared by the account thumbnail and the skin
   picker cards. */
function paintSkinFigure(canvas, tex, variant) {
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!tex) return;
  ctx.imageSmoothingEnabled = false;
  const scale = Math.max(1, Math.floor(Math.min(width / 16, height / 32)));
  const ox = Math.round((width - 16 * scale) / 2);
  const oy = Math.round((height - 32 * scale) / 2);
  const armW = variant === "slim" ? 3 : 4;
  const part = (sx, sy, sw, sh, x, y) => {
    ctx.drawImage(tex, sx, sy, sw, sh,
      ox + x * scale, oy + y * scale, sw * scale, sh * scale);
  };
  // Character's right side appears on the viewer's left.
  part(44, 20, armW, 12, -4 - armW, 8);
  part(44, 36, armW, 12, -4 - armW, 8);
  part(4, 20, 4, 12, -4, 20);
  part(4, 36, 4, 12, -4, 20);
  // Character's left side appears on the viewer's right.
  part(36, 52, armW, 12, 4, 8);
  part(52, 52, armW, 12, 4, 8);
  part(20, 52, 4, 12, 0, 20);
  part(4, 52, 4, 12, 0, 20);
  part(20, 20, 8, 12, -4, 8);
  part(20, 36, 8, 12, -4, 8);
  part(8, 8, 8, 8, -4, 0);
  part(40, 8, 8, 8, -4, 0);
}

function paintAccountSkinPreview() {
  const canvas = $("#account-skin-canvas");
  if (!canvas) return;
  paintSkinFigure(canvas, accountSkinPreview.tex,
    accountSkinPreview.variant);
}

function drawAccountSkinPreview() {
  const canvas = $("#account-skin-canvas");
  if (!canvas) return;
  if (!accountSkinPreview.data) {
    accountSkinPreview.tex = null;
    accountSkinPreview.src = "";
    paintAccountSkinPreview();
    return;
  }
  if (accountSkinPreview.data === accountSkinPreview.src
      && accountSkinPreview.tex) {
    paintAccountSkinPreview();
    return;
  }
  const token = ++accountSkinPreview.token;
  const img = new Image();
  img.onload = () => {
    if (token !== accountSkinPreview.token) return;
    accountSkinPreview.src = accountSkinPreview.data;
    accountSkinPreview.tex = prepareSkinTexture(img);
    paintAccountSkinPreview();
  };
  img.src = accountSkinPreview.data;
}

async function loadAccountSkinPreview(account) {
  const card = document.querySelector(".account-card");
  if (card) card.classList.toggle("no-skin", !account);
  if (!account) {
    accountSkinPreview.id = "";
    accountSkinPreview.data = "";
    drawAccountSkinPreview();
    return;
  }
  if (account.id === accountSkinPreview.id) return;
  accountSkinPreview.id = account.id;
  accountSkinPreview.data = "";
  accountSkinPreview.tex = null;
  drawAccountSkinPreview();
  const seq = ++accountSkinPreview.seq;
  let result = null;
  try {
    result = await call("skin_state", account.id);
  } catch (error) {
    result = null;
  }
  if (seq !== accountSkinPreview.seq) return;
  if (result && result.ok) {
    accountSkinPreview.data = result.skin || "";
    accountSkinPreview.variant = result.variant === "slim" ? "slim" : "classic";
  }
  drawAccountSkinPreview();
}

/* The skin pane may reload the same account after an edit; reuse its fresh
   texture instead of asking the backend again. */
function syncAccountSkinPreview(result) {
  if (!result || !result.ok) return;
  if (result.id !== accountSkinPreview.id) return;
  accountSkinPreview.data = result.skin || "";
  accountSkinPreview.variant = result.variant === "slim" ? "slim" : "classic";
  drawAccountSkinPreview();
}

/* Paint the 8×8 head (base + hat layer) from a local skin texture into an
   avatar slot. Falls back to the initial letter when the PNG cannot load. */
function paintSkinFace(slot, dataUrl, fallback) {
  if (!slot) return;
  const token = Number(slot.dataset.faceToken || 0) + 1;
  slot.dataset.faceToken = String(token);
  slot.textContent = fallback || "?";
  if (!dataUrl) return;
  const img = new Image();
  img.onload = () => {
    if (Number(slot.dataset.faceToken) !== token) return;
    const tex = prepareSkinTexture(img);
    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    canvas.setAttribute("aria-hidden", "true");
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tex, 8, 8, 8, 8, 0, 0, 8, 8);
    ctx.drawImage(tex, 40, 8, 8, 8, 0, 0, 8, 8);
    slot.replaceChildren(canvas);
  };
  img.src = dataUrl;
}

function renderSkinAccountFaces() {
  const accounts = S.accounts || [];
  const current = accounts.find((account) => account.id === skin.account);
  const letter = current ? (current.name || "?").slice(0, 1) : "?";
  const data = current ? skin.data : "";
  paintSkinFace($("#skin-account-face"), data, letter);
  const row = document.querySelector(
    `.skin-account-option[data-account-id="${CSS.escape(skin.account || "")}"]`);
  if (row) {
    paintSkinFace(row.querySelector(".skin-account-option-face"), data, letter);
  }
}

function skinAccountType(account) {
  return String(account.label
    || { microsoft: "Microsoft", nexi: "Nexi" }[account.type] || "Account");
}

function closeSkinAccountMenu() {
  const pop = $("#skin-account-pop");
  const toggle = $("#skin-account-toggle");
  if (pop) pop.classList.add("hidden");
  if (toggle) toggle.setAttribute("aria-expanded", "false");
}

function toggleSkinAccountMenu() {
  const pop = $("#skin-account-pop");
  const toggle = $("#skin-account-toggle");
  if (!pop || !toggle || toggle.disabled) return;
  const open = pop.classList.contains("hidden");
  pop.classList.toggle("hidden", !open);
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    const on = pop.querySelector(".skin-account-option[aria-selected=\"true\"]");
    if (on) on.focus({ preventScroll: true });
  }
}

/* The skin page works on the Microsoft account that owns the game. */
function fillSkinAccounts() {
  const toggle = $("#skin-account-toggle");
  const label = $("#skin-account-label");
  const face = $("#skin-account-face");
  const pop = $("#skin-account-pop");
  if (!toggle || !label || !face || !pop) return;
  const accounts = S.accounts || [];
  // Only a Microsoft account can change a skin here. A Nexi account points at
  // a Minecraft identity but is managed on the Nexi site.
  const online = accounts.filter((account) => account.type === "microsoft");
  const current = accounts.find((account) => account.id === skin.account);
  if (!current || !online.includes(current)) {
    const active = online.find((account) => account.id === S.active_account);
    const fallback = active || online[0] || accounts[0];
    skin.account = fallback ? fallback.id : "";
  }
  const selected = accounts.find((account) => account.id === skin.account);
  toggle.disabled = !online.length;
  label.textContent = selected ? selected.name : "No account";
  face.textContent = selected ? (selected.name || "?").slice(0, 1) : "?";

  pop.replaceChildren();
  if (!accounts.length) {
    const empty = document.createElement("span");
    empty.className = "skin-account-empty";
    empty.textContent = "Add an account in Settings first.";
    pop.appendChild(empty);
    return;
  }
  for (const account of accounts) {
    const available = online.includes(account);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "skin-account-option"
      + (account.id === skin.account ? " on" : "")
      + (available ? "" : " off");
    row.dataset.accountId = account.id;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected",
      account.id === skin.account ? "true" : "false");
    row.disabled = !available;
    const rowFace = document.createElement("span");
    rowFace.className = "skin-account-option-face";
    rowFace.textContent = (account.name || "?").slice(0, 1);
    const text = document.createElement("span");
    text.className = "skin-account-option-text";
    const name = document.createElement("span");
    name.className = "skin-account-option-name";
    name.textContent = account.name;
    const meta = document.createElement("span");
    meta.className = "skin-account-option-meta";
    meta.textContent = skinAccountType(account)
      + (available ? "" : " · unavailable");
    text.append(name, meta);
    row.append(rowFace, text);
    if (account.id === skin.account) {
      const check = document.createElement("span");
      check.className = "skin-account-option-check";
      check.innerHTML = '<svg class="icon"><use href="#i-check"/></svg>';
      row.appendChild(check);
    }
    row.addEventListener("click", async () => {
      closeSkinAccountMenu();
      if (account.id === skin.account) return;
      await changeSkinAccount(account.id);
    });
    pop.appendChild(row);
  }
}

async function loadSkin() {
  fillSkinAccounts();
  const seq = ++skin.seq;
  
  // Try to show cached data immediately if available
  if (uiCache.skinState && skin.account === uiCache.skinState.account) {
    applySkinState(uiCache.skinState, true);
  }
  
  skin.busy = true;
  let result = null;
  try {
    result = await call("skin_state", skin.account);
  } finally {
    skin.busy = false;
  }
  if (seq !== skin.seq) return;
  
  // Update cache with fresh data
  if (result && result.ok) {
    uiCache.skinState = { ...result, account: skin.account };
  } else {
    uiCache.skinState = null;
  }
  
  applySkinState(result, false);
  renderSkinPicker();
}

function gateSkinApply(reason) {
  gateControl($("#btn-skins-apply"), reason);
}

/* The old Settings → Skin pane is gone; the same state now fills the full
   Skins page, so every label is optional. */
function skinText(selector, text, title) {
  const node = $(selector);
  if (!node) return;
  node.textContent = text;
  if (title !== undefined) node.title = title;
}

function applySkinState(result, fromCache) {
  if (!result || !result.ok) {
    skin.data = "";
    skin.type = "";
    renderSkinAccountFaces();
    setSkinVariantButtons("classic");
    setSkinVariantEnabled(false);
    drawSkinPreview("", "classic");
    skinText("#skin-sub", fromCache ? "Loading…" : "No account selected");
    skinText("#skin-account-hint",
      (result && result.error) || "Add an account in Settings first.");
    skinText("#skin-library-sub", "Add an account in Settings first.");
    skinText("#skin-picker-hint",
      (result && result.error) || "Add an account in Settings first.");
    skinText("#skin-note", "");
    skinText("#skin-path", "", "");
    const reason = (result && result.error) || "Add an account in Settings first.";
    gateSkinApply(reason);
    loadSkinHistory(false);
    return;
  }
  skin.data = result.skin || "";
  skin.variant = result.variant === "slim" ? "slim" : "classic";
  skin.type = result.type || "";
  renderSkinAccountFaces();
  if (typeof syncAccountSkinPreview === "function") {
    syncAccountSkinPreview(result);
  }
  const editable = Boolean(result.online);
  setSkinVariantButtons(skin.variant);
  setSkinVariantEnabled(editable);
  drawSkinPreview(skin.data, skin.variant);
  const type = result.type === "microsoft" ? "Microsoft" : "Account";
  const label = result.name ? `${result.name} · ${type}` : type;
  skinText("#skin-sub", label);
  skinText("#skin-library-sub", result.name ? label
    : "Your skin, cape and the skin library.");
  skinText("#skin-picker-hint", result.name ? label
    : "Pick a skin and cape for the account, then apply them.");
  skinText("#skin-account-hint", result.online
    ? "The skin belongs to this account and shows in every profile."
    : "Sign in with the Microsoft account that owns the game.");
  skinText("#skin-note", result.online
    ? "A skin is a 64×64 or 64×32 PNG. It is stored by the launcher and "
      + "only sent to the account you apply it to."
    : "Sign in with a Microsoft account to manage its skin.");
  skinText("#skin-path", result.path || (result.default
    ? "Built-in default skin — choose a PNG to replace it."
    : "No skin chosen yet"), result.path || "");
  gateSkinApply(!editable
    ? "A Microsoft account is required to change your skin."
    : (!skin.data ? "Choose a skin PNG first." : ""));
  loadSkinHistory(editable);
}

async function chooseSkin() {
  if (skin.busy) return;
  if (skin.type !== "microsoft") return;
  skin.busy = true;
  setStatus("Choose a skin PNG…");
  let result;
  try {
    result = await call("skin_pick", skin.account);
  } finally {
    skin.busy = false;
  }
  if (!result) {
    setStatus("Could not open the file picker.", true);
    return;
  }
  if (!result.ok) {
    if (result.cancelled) setStatus("Ready.");
    else setStatus(result.error || "Could not use that image.", true);
    return;
  }
  await loadSkin();
  setStatus("Skin saved.");
}

function readSkinFile(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => resolve("");
    reader.readAsDataURL(file);
  });
}

/* Dropping a PNG on the "Add skin" card works like the file picker. */
async function dropSkinFile(transfer) {
  const file = transfer && transfer.files ? transfer.files[0] : null;
  if (!file || skin.busy) return;
  if (skin.type !== "microsoft") {
    setStatus("Sign in with a Microsoft account to manage its skin.", true);
    return;
  }
  if (!/^image\//.test(file.type) && !/\.png$/i.test(file.name)) {
    setStatus("Choose a skin PNG…", true);
    return;
  }
  const dataUrl = await readSkinFile(file);
  if (!dataUrl) {
    setStatus("Could not read that image.", true);
    return;
  }
  skin.busy = true;
  setStatus("Choose a skin PNG…");
  let result = null;
  try {
    result = await call("skin_set_image", dataUrl, skin.account, skin.variant);
  } catch (_) {
    result = null;
  } finally {
    skin.busy = false;
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save that skin.", true);
    return;
  }
  await loadSkin();
  await loadSkinHistory(true);
  renderSkinPicker();
  renderSkinEditor();
  setStatus("Skin saved.");
}

async function changeSkinVariant(variant) {
  if (skin.busy) return;
  if (skin.type !== "microsoft") return;
  if (variant !== "classic" && variant !== "slim") return;
  if (variant === skin.variant) return;
  skin.variant = variant;
  setSkinVariantButtons(variant);
  drawSkinPreview(skin.data, variant);
  const result = await call("skin_variant", variant, skin.account);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the model.", true);
  }
}

async function applySkin() {
  if (skin.busy || skin.type !== "microsoft" || !skin.data) return false;
  skin.busy = true;
  const applyButton = $("#btn-skins-apply");
  if (applyButton) applyButton.classList.add("busy");
  setStatus("Uploading the skin…");
  let result;
  try {
    result = await call("skin_apply", skin.account);
  } finally {
    skin.busy = false;
    if (applyButton) applyButton.classList.remove("busy");
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Skin upload failed.", true);
    gateSkinApply(!skin.data ? "Choose a skin PNG first." : "");
    return false;
  }
  setStatus(result.message || "Skin applied.");
  await loadSkin();
  return true;
}

/* A skin handed over by the Nexi site (``nexi://skin?...``) has already been
   saved for the account by the backend; open the skin page so it can be
   reviewed and applied with one click. */
async function openSkinFromSite(ev) {
  if (ev && ev.account) skin.account = ev.account;
  await refreshState();
  setScreen("skins");
  if (typeof openSkinPicker === "function") await openSkinPicker();
  const variant = ev && ev.variant === "slim" ? "Slim" : "Classic";
  const name = (ev && ev.name) || "Skin";
  setStatus(ev && ev.message
    ? ev.message
    : `${name} (${variant}) is ready — press “Apply to account”.`);
}

/* ------------------------------------------------------------ skin history */

function skinHistoryDate(seconds) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString();
}

/* A head crop of the 64×64 texture, drawn sharply into a small canvas. */
function skinFaceCanvas(dataUrl) {
  const canvas = document.createElement("canvas");
  const size = 96;
  canvas.width = size;
  canvas.height = size;
  canvas.className = "skin-history-face";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  const img = new Image();
  img.onload = () => {
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, 8, 8, 8, 8, 0, 0, size, size);
  };
  img.src = dataUrl;
  return canvas;
}

function resetSkinHistoryConfirm() {
  skinHistory.confirm = false;
  if (skinHistory.timer) {
    window.clearTimeout(skinHistory.timer);
    skinHistory.timer = null;
  }
  const clear = $("#btn-skin-history-clear");
  if (clear) clear.textContent = "Clear";
}

function renderSkinHistory() {
  const grid = $("#skin-history-grid");
  const empty = $("#skin-history-empty");
  if (grid && empty) {
    grid.replaceChildren();
    grid.classList.toggle("hidden", skinHistory.items.length === 0);
    empty.classList.toggle("hidden", skinHistory.items.length > 0);
    for (const item of skinHistory.items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "skin-history-item"
        + (item.active ? " active" : "");
      button.dataset.hash = item.hash;
      const label = [item.source, skinHistoryDate(item.added)]
        .filter(Boolean).join(" · ");
      button.title = label || "Skin";
      button.setAttribute("aria-label", label || "Skin");
      button.appendChild(skinFaceCanvas(item.skin));
      if (item.active) {
        const mark = document.createElement("span");
        mark.className = "skin-history-active";
        mark.setAttribute("aria-hidden", "true");
        button.appendChild(mark);
      }
      button.addEventListener("click", () => useSkinHistory(item.hash));
      grid.appendChild(button);
    }
  }
  if ($("#skin-picker-saved")) renderSkinPickerSaved();
}

async function loadSkinHistory(enabled) {
  const box = $("#skin-history");
  resetSkinHistoryConfirm();
  if (box) box.classList.toggle("hidden", !enabled);
  const seq = ++skinHistory.seq;
  if (!enabled) {
    skinHistory.items = [];
    renderSkinHistory();
    return;
  }
  let result = null;
  try {
    result = await call("skin_history", skin.account);
  } catch (_) {
    result = null;
  }
  if (seq !== skinHistory.seq) return;
  skinHistory.items = result && result.ok ? result.items || [] : [];
  renderSkinHistory();
}

async function useSkinHistory(hash) {
  if (skinHistory.busy || !hash) return;
  skinHistory.busy = true;
  skinHistory.confirm = false;
  const grid = $("#skin-history-grid");
  if (grid) grid.classList.add("busy");
  let result = null;
  try {
    result = await call("skin_history_use", hash, skin.account);
  } catch (_) {
    result = null;
  } finally {
    skinHistory.busy = false;
  }
  if (grid) grid.classList.remove("busy");
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not use that skin.", true);
    return;
  }
  setStatus("Skin loaded from history. Press “Apply to account” to send it.");
  await loadSkin();
}

async function clearSkinHistory() {
  if (skinHistory.busy) return;
  const button = $("#btn-skin-history-clear");
  if (!button) return;
  if (!skinHistory.confirm) {
    skinHistory.confirm = true;
    button.textContent = "Confirm clear";
    if (skinHistory.timer) window.clearTimeout(skinHistory.timer);
    skinHistory.timer = window.setTimeout(resetSkinHistoryConfirm, 6000);
    return;
  }
  resetSkinHistoryConfirm();
  skinHistory.busy = true;
  button.disabled = true;
  let result = null;
  try {
    result = await call("skin_history_clear", skin.account);
  } catch (_) {
    result = null;
  } finally {
    skinHistory.busy = false;
    button.disabled = false;
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not clear the skin history.",
      true);
    return;
  }
  skinHistory.items = [];
  renderSkinHistory();
  setStatus("Skin history cleared.");
}

/* ------------------------------------------------------------ skin library */

function skinFigureCard(data, variant) {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 128;
  canvas.className = "skin-figure";
  const img = new Image();
  img.onload = () => {
    const tex = prepareSkinTexture(img);
    if (typeof renderSkinThumb === "function") renderSkinThumb(canvas, tex, variant);
    else paintSkinFigure(canvas, tex, variant);
  };
  img.src = data;
  return canvas;
}

function renderSkinPickerSaved() {
  const grids = [$("#skin-picker-saved"), $("#skin-picker-modal")].filter(Boolean);
  if (!grids.length) return;
  const reason = skinLibraryReason();
  const items = skinHistory.items || [];

  for (const grid of grids) {
    grid.replaceChildren();

    const add = document.createElement("button");
    add.type = "button";
    add.className = "skin-picker-item add";
    add.innerHTML = `<span class="skin-picker-add-icon">
        <svg class="icon"><use href="#i-plus"/></svg></span>
      <span class="skin-picker-add-label">Add skin</span>
      <span class="skin-picker-add-sub">Drop it here</span>`;
    gateControl(add, reason);
    add.addEventListener("click", async () => {
      await chooseSkin();
      renderSkinPickerSaved();
    });
    add.addEventListener("dragover", (event) => {
      event.preventDefault();
      add.classList.add("dragover");
    });
    add.addEventListener("dragleave", () => add.classList.remove("dragover"));
    add.addEventListener("drop", async (event) => {
      event.preventDefault();
      add.classList.remove("dragover");
      await dropSkinFile(event.dataTransfer);
    });
    grid.appendChild(add);

    for (const item of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "skin-picker-item"
        + (item.active ? " active" : "");
      button.appendChild(skinFigureCard(item.skin, item.variant));
      if (item.active) {
        const mark = document.createElement("span");
        mark.className = "skin-picker-check";
        mark.innerHTML = '<svg class="icon"><use href="#i-check"/></svg>';
        button.appendChild(mark);
      }
      button.title = item.source || "Saved skin";
      gateControl(button, reason);
      button.addEventListener("click", async () => {
        await useSkinHistory(item.hash);
        renderSkinPickerSaved();
      });
      grid.appendChild(button);
    }
  }
}

const SKIN_HUES = [0, 22, 48, 78, 132, 178, 214, 262, 302, 336];

function buildStandardSkins() {
  if (!skinView.tex || !skinView.src) return [];
  const key = `${skinView.src}:${skinView.variant}`;
  if (skinPicker.standardSrc === key && skinPicker.standard.length) {
    return skinPicker.standard;
  }
  skinPicker.standardSrc = key;
  const base = skinView.variant;
  skinPicker.standard = SKIN_HUES.map((hue, index) => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.filter = `hue-rotate(${hue}deg)`;
    ctx.drawImage(skinView.tex, 0, 0);
    return {
      id: `standard-${index}`,
      data: canvas.toDataURL("image/png"),
      variant: base,
    };
  });
  return skinPicker.standard;
}

function renderSkinPickerStandard() {
  const grid = $("#skin-picker-standard");
  if (!grid) return;
  grid.replaceChildren();
  const items = buildStandardSkins();
  const reason = skinLibraryReason();
  items.forEach((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "skin-picker-item"
      + (item.data === skinPicker.standardSource ? " active" : "");
    gateControl(button, reason);
    button.appendChild(skinFigureCard(item.data, item.variant));
    if (item.data === skinPicker.standardSource) {
      const mark = document.createElement("span");
      mark.className = "skin-picker-check";
      mark.innerHTML = '<svg class="icon"><use href="#i-check"/></svg>';
      button.appendChild(mark);
    }
    button.addEventListener("click", async () => {
      let result = null;
      try {
        result = await call("skin_set_image", item.data, skin.account,
          item.variant);
      } catch (_) {
        result = null;
      }
      if (!result || !result.ok) {
        setStatus((result && result.error)
          || "Could not save that skin.", true);
        return;
      }
      skinPicker.standardSource = item.data;
      await loadSkin();
      await loadSkinHistory(true);
      renderSkinPickerSaved();
      renderSkinPickerStandard();
    });
    grid.appendChild(button);
  });
}

function renderSkinPicker() {
  renderSkinPickerSaved();
  renderSkinPickerStandard();
}

/* --------------------------------------------------------------- capes */

function paintCapeSwatch(canvas, texture) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!texture) return;
  const img = new Image();
  img.onload = () => {
    ctx.imageSmoothingEnabled = false;
    // Modern cape textures are 64×32 with a one-pixel border; the older
    // 22×17 format starts right at the top-left corner.
    const legacy = img.naturalWidth < 64;
    const sx = legacy ? 0 : 1;
    const sy = legacy ? 0 : 1;
    // The front face is 10×16 pixels. Draw it into the full 40×64 canvas
    // (same 5:8 ratio) so the card has no side gaps and no distortion.
    ctx.drawImage(img, sx, sy, 10, 16, 0, 0, 40, 64);
  };
  img.src = texture;
}

function capeSwatch(texture) {
  const canvas = document.createElement("canvas");
  canvas.width = 40;
  canvas.height = 64;
  canvas.className = "cape-swatch";
  paintCapeSwatch(canvas, texture);
  return canvas;
}

/* The cape list is rendered immediately; Mojang textures are fetched one by
   one so a slow textures.minecraft.net never blocks the whole dialog. */
async function loadCapeSwatch(cape, canvas) {
  if (!cape || !cape.url || !canvas || cape.texture) return;
  if (skinPicker.capePending.has(cape.id)) return;
  const account = skin.account;
  skinPicker.capePending.add(cape.id);
  let result = null;
  try {
    result = await call("skin_cape_texture", cape.url, account);
  } catch (_) {
    result = null;
  } finally {
    skinPicker.capePending.delete(cape.id);
  }
  if (!result || !result.ok || !result.texture) return;
  if (account !== skin.account) return;
  cape.texture = result.texture;
  if (canvas.isConnected) paintCapeSwatch(canvas, result.texture);
  // The active cape also feeds the 3D preview; once its texture is here the
  // model can show it too.
  if (skinPicker.cape === cape.id) setCapePreview(result.texture);
}

function renderSkinCapes() {
  const grid = $("#skin-edit-capes");
  if (!grid) return;
  grid.replaceChildren();
  const hint = $("#skin-cape-hint");
  const skinsDisabled = S.mojang_skins === false;
  const items = skinsDisabled ? [] : (skinPicker.capes || []);
  const account = (S.accounts || []).find((item) => item.id === skin.account);
  const online = Boolean(account && account.type === "microsoft");
  const loading = !skinsDisabled && skinPicker.capesBusy && !items.length;

  if (loading) {
    for (let i = 0; i < 3; i += 1) {
      const ghost = document.createElement("span");
      ghost.className = "cape-option cape-skeleton";
      ghost.setAttribute("aria-hidden", "true");
      grid.appendChild(ghost);
    }
  }

  if (!loading && online && (items.length || skinPicker.cape)) {
    const none = document.createElement("button");
    none.type = "button";
    none.className = "cape-option" + (skinPicker.cape ? "" : " on");
    none.title = "Hide the cape";
    none.innerHTML = `<span class="cape-none">
      <svg class="icon"><use href="#i-x"/></svg>None</span>`;
    none.addEventListener("click", () => setSkinCape(""));
    grid.appendChild(none);
  }

  for (const cape of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cape-option" + (cape.active ? " on" : "");
    const label = cape.alias || "Cape";
    button.title = label;
    button.setAttribute("aria-label", label);
    const swatch = capeSwatch(cape.texture);
    button.appendChild(swatch);
    if (!cape.texture) loadCapeSwatch(cape, swatch);
    if (cape.active) {
      const mark = document.createElement("span");
      mark.className = "cape-check";
      mark.innerHTML = '<svg class="icon"><use href="#i-check"/></svg>';
      button.appendChild(mark);
    }
    button.addEventListener("click", () => setSkinCape(cape.id));
    grid.appendChild(button);
  }

  if (hint) {
    hint.textContent = skinsDisabled
      ? "Fetching skins from Mojang is disabled in Settings."
      : loading ? "Loading the capes…"
      : skinPicker.capesError
      || (!online ? "Sign in with a Microsoft account to change the cape."
        : items.length ? "Choose a cape to enable it, or None to hide it."
        : "This account does not own any capes.");
  }
}

function setCapePreview(dataUrl) {
  if (!dataUrl) {
    skinView.capeToken += 1;
    skinView.capeSrc = "";
    skinView.capeTex = null;
    kickSkinView();
    return;
  }
  if (dataUrl === skinView.capeSrc && skinView.capeTex) return;
  const token = ++skinView.capeToken;
  const img = new Image();
  img.onload = () => {
    if (token !== skinView.capeToken) return;
    const tex = document.createElement("canvas");
    tex.width = 64;
    tex.height = 32;
    const ctx = tex.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    // Old 22×17 capes start at the very corner, modern 64×32 ones have a
    // one-pixel border. Shift the old ones so both use the same crop.
    const legacy = img.naturalWidth < 64;
    ctx.drawImage(img, legacy ? 1 : 0, legacy ? 1 : 0);
    skinView.capeSrc = dataUrl;
    skinView.capeTex = tex;
    kickSkinView();
  };
  img.src = dataUrl;
}

function skinEditOpen() {
  const modal = $("#skin-edit-modal");
  return Boolean(modal && !modal.classList.contains("hidden"));
}

/* Mojang answers in a few seconds, so the list is kept per account and only
   fetched again when the account changes, the dialog reopens after a failure
   or a cape is switched. */
async function loadSkinCapes(force = false) {
  if (S.mojang_skins === false) {
    skinPicker.capesSeq += 1;
    skinPicker.capesBusy = false;
    skinPicker.capes = [];
    skinPicker.cape = "";
    skinPicker.capesError = "";
    skinPicker.capesFor = skin.account;
    skinPicker.capesOk = false;
    skinPicker.capePending.clear();
    setCapePreview("");
    if (skinEditOpen()) renderSkinCapes();
    return;
  }
  if (!force && skinPicker.capesFor === skin.account && skinPicker.capesOk) {
    renderSkinCapes();
    return;
  }
  const seq = ++skinPicker.capesSeq;
  skinPicker.capesBusy = true;
  skinPicker.capesFor = skin.account;
  skinPicker.capesOk = false;
  if (skinEditOpen()) renderSkinCapes();
  let result = null;
  try {
    result = await call("skin_capes", skin.account);
  } catch (_) {
    result = null;
  }
  if (seq !== skinPicker.capesSeq) return;
  skinPicker.capesBusy = false;
  if (!result || !result.ok) {
    skinPicker.capes = [];
    skinPicker.cape = "";
    skinPicker.capesError = (result && result.error)
      || "Could not load the capes.";
    setCapePreview("");
  } else {
    skinPicker.capes = Array.isArray(result.items) ? result.items : [];
    const active = skinPicker.capes.find((item) => item.active);
    skinPicker.cape = active ? active.id : "";
    skinPicker.capesError = "";
    skinPicker.capesOk = true;
    setCapePreview(active ? active.texture : "");
  }
  renderSkinCapes();
}

function setSkinCape(capeId) {
  const next = String(capeId || "");
  const prev = skinPicker.cape || "";
  if (prev === next) return;
  const seq = ++skinPicker.capeSeq;
  for (const item of skinPicker.capes) item.active = item.id === next;
  skinPicker.cape = next;
  const chosen = skinPicker.capes.find((item) => item.id === next);
  setCapePreview(next && chosen ? chosen.texture || "" : "");
  renderSkinCapes();
  setStatus(next ? "Enabling the cape…" : "Hiding the cape…");
  skinPicker.capeChain = (skinPicker.capeChain || Promise.resolve()).then(async () => {
    let result = null;
    try {
      result = await callQuiet("skin_cape_set", next, skin.account);
    } catch (_) {
      result = null;
    }
    if (seq !== skinPicker.capeSeq) return;
    if (!result || !result.ok) {
      for (const item of skinPicker.capes) item.active = item.id === prev;
      skinPicker.cape = prev;
      const back = skinPicker.capes.find((item) => item.id === prev);
      setCapePreview(prev && back ? back.texture || "" : "");
      renderSkinCapes();
      setStatus((result && result.error) || "Could not change the cape.", true);
      return;
    }
    setStatus(result.message || "Cape updated.");
  });
}

/* ---------------------------------------------------------- library loading */

async function openSkinPicker() {
  if (!skin.account) {
    const account = typeof activeGameAccount === "function"
      ? activeGameAccount() : null;
    skin.account = account ? account.id : "";
  }
  skinPicker.open = true;
  renderSkinPicker();
  renderSkinEditor();
  await loadSkin();
  await loadSkinHistory(skin.type === "microsoft");
  renderSkinPicker();
  renderSkinEditor();
  kickSkinView();
}

function renderSkinEditor() {
  const variant = skinView.variant || "classic";
  const bar = $("#skin-library-seg");
  if (bar) {
    bar.querySelectorAll("button[data-skin-variant]").forEach((button) => {
      button.classList.toggle("on", button.dataset.skinVariant === variant);
    });
    if (typeof updateSegFill === "function") updateSegFill(bar);
  }
  $$("#skin-edit-arms .skin-arm-option").forEach((button) => {
    const on = button.dataset.skinVariant === variant;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  renderSkinCapes();
}

/* The preview canvas is a single renderer, so it moves into the editor while
   the dialog is open and returns to the page when it closes. */
function openSkinEditModal() {
  const modal = $("#skin-edit-modal");
  if (!modal) return;
  const canvas = $("#skin-canvas");
  const slot = $("#skin-edit-canvas-slot");
  if (canvas && slot) slot.appendChild(canvas);
  modal.classList.remove("hidden");
  document.body.classList.add("skin-edit-open");
  loadSkinCapes();
  renderSkinEditor();
  kickSkinView();
}

function closeSkinEditModal() {
  const modal = $("#skin-edit-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  document.body.classList.remove("skin-edit-open");
  const canvas = $("#skin-canvas");
  const slot = $("#skin-preview-main");
  if (canvas && slot) slot.appendChild(canvas);
  kickSkinView();
}

async function saveSkinFromEditor() {
  if (skin.type !== "microsoft") {
    setStatus("A Microsoft account is required to change your skin.", true);
    return;
  }
  if (!skin.data) {
    setStatus("Choose a skin PNG first.", true);
    return;
  }
  const saved = await applySkin();
  if (saved) closeSkinEditModal();
}

async function changeSkinAccount(accountId) {
  skin.account = String(accountId || "");
  skinPicker.standardSrc = "";
  skinPicker.standardSource = "";
  skinPicker.standard = [];
  skinPicker.capes = [];
  skinPicker.capesError = "";
  skinPicker.capesFor = "";
  skinPicker.capesOk = false;
  skinPicker.capePending.clear();
  skinPicker.cape = "";
  setCapePreview("");
  await loadSkin();
  if (skinEditOpen()) await loadSkinCapes();
  renderSkinPicker();
  renderSkinEditor();
}
