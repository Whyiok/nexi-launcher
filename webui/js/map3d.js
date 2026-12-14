"use strict";

/* --------------------------------------------------------- native 3D world */

/* A streaming WebGL2 viewer for the tiles built by nexi/worldview.py.

   The backend cuts the world into 32x32 block tiles and meshes them on demand.
   The viewer keeps a ring of tiles around the camera, asks the launcher for the
   missing ones while flying and drops the ones left behind, so a big world can
   be explored without loading it whole.

   Per tile the backend sends five binary files: the opaque/cutout vertex
   buffer, the translucent one (water, ice, glass), a raw RGBA texture array
   with one layer per block texture, and a "skirt" for every compass side.
   A skirt is the wall of a tile edge that neighbours already hide; it is drawn
   only while that neighbour is not loaded, which is what keeps a half-streamed
   map from showing holes into the void.

   Vertices are eleven floats: position, uv, layer, baked colour (face shade *
   ambient occlusion * biome tint), an emissive flag and the number of
   animation frames the layer holds. A directional shadow map adds the sun;
   the sky is a gradient quad.

   Camera: click to capture the mouse, WASD to fly, Space/Shift for height,
   the wheel changes speed. */

const MAP3D_STRIDE = 11;            // floats per vertex
const MAP3D_BYTES = MAP3D_STRIDE * 4;
const MAP3D_FOV = Math.PI / 3.0;
const MAP3D_SHADOW_SIZE = 2048;
const MAP3D_LOAD_RADIUS = 3;        // tiles kept around the camera
const MAP3D_KEEP_RADIUS = 4;        // a tile is dropped past this ring
const MAP3D_MAX_INFLIGHT = 2;       // tile requests running at once
const MAP3D_WARM_TILES = 5;         // loaded before the first frame is shown
const MAP3D_SIDES = {
  north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0],
};

const map3d = {
  ready: false,
  disposed: true,
  session: 0,
  canvas: null,
  gl: null,
  program: null,
  shadowProgram: null,
  skyProgram: null,
  location: {},
  shadow: null,
  shadowFramebuffer: null,
  slider: null,
  tiles: new Map(),
  pending: new Set(),
  failed: new Set(),
  queue: [],
  inflight: 0,
  tileCenter: null,
  tileSize: 32,
  slug: "",
  world: "",
  tileSource: null,
  onStats: null,
  stats: { tiles: 0, faces: 0, blocks: 0 },
  statsAt: 0,
  center: [0, 64, 0],
  surface: 63,
  seaLevel: 63,
  yRange: [0, 128],
  camera: [0, 0, 0],
  yaw: Math.PI,
  pitch: -0.3,
  speed: 36,
  keys: new Set(),
  pointer: null,
  locked: false,
  dragging: false,
  needsDraw: true,
  lastFrame: 0,
  animStep: -1,          // last 100 ms slice drawn for fluid animation
  frame: 0,
  resizeBound: false,
  sun: [-0.45, 1.0, 0.35],
};

/* --------------------------------------------------------------- lifecycle */

function map3dDispose() {
  map3d.disposed = true;
  map3d.ready = false;
  map3d.session += 1;
  if (map3d.frame) {
    cancelAnimationFrame(map3d.frame);
    map3d.frame = 0;
  }
  map3dClearTiles();
  if (map3d.canvas && map3d.canvas.parentNode) {
    map3d.canvas.parentNode.removeChild(map3d.canvas);
  }
  const gl = map3d.gl;
  if (gl) {
    if (map3d.shadow) gl.deleteTexture(map3d.shadow);
    if (map3d.shadowFramebuffer) gl.deleteFramebuffer(map3d.shadowFramebuffer);
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
  }
  map3d.canvas = null;
  map3d.gl = null;
  map3d.program = null;
  map3d.shadowProgram = null;
  map3d.skyProgram = null;
  map3d.shadow = null;
  map3d.shadowFramebuffer = null;
  map3d.slider = null;
  map3d.pointer = null;
  map3d.locked = false;
  map3d.tileCenter = null;
  map3d.queue = [];
  map3d.pending.clear();
  map3d.failed.clear();
  map3d.inflight = 0;
  map3d.stats = { tiles: 0, faces: 0, blocks: 0 };
  map3d.keys.clear();
}

function map3dClearTiles() {
  for (const tile of map3d.tiles.values()) map3dDisposeTile(tile);
  map3d.tiles.clear();
}

function map3dDisposeTile(tile) {
  const gl = map3d.gl;
  if (!gl) return;
  if (!tile.empty) {
    // The HUD counts what is currently on screen, so dropped tiles have to
    // leave the totals again.
    map3d.stats.tiles = Math.max(0, map3d.stats.tiles - 1);
    map3d.stats.faces = Math.max(0, map3d.stats.faces - (tile.faces || 0));
    map3d.stats.blocks = Math.max(
      0, map3d.stats.blocks - (tile.size[0] || 0) * (tile.size[2] || 0));
  }
  if (tile.atlas) gl.deleteTexture(tile.atlas);
  for (const name of ["opaque", "trans", "skirt", "skirtTrans"]) {
    const part = tile[name];
    if (!part) continue;
    if (part.vao) gl.deleteVertexArray(part.vao);
    if (part.id) gl.deleteBuffer(part.id);
  }
}

/* ---------------------------------------------------------------- shaders */

const MAP3D_VERTEX = `#version 300 es
in vec3 aPos;
in vec2 aUV;
in float aLayer;
in vec3 aColor;
in float aEmissive;
in float aAnim;
uniform mat4 uViewProj;
out vec3 vUVL;
out vec3 vColor;
out float vEmissive;
out float vAnim;
out vec3 vWorld;

void main() {
  vUVL = vec3(aUV, aLayer);
  vColor = aColor;
  vEmissive = aEmissive;
  vAnim = aAnim;
  vWorld = aPos;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}
`;

const MAP3D_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2DArray;
precision highp sampler2DShadow;

uniform sampler2DArray uAtlas;
uniform sampler2DShadow uShadow;
uniform mat4 uLightMatrix;
uniform vec3 uFogColor;
uniform float uFogStart;
uniform float uFogEnd;
uniform vec3 uCamera;
uniform float uTime;             // seconds, drives fluid animation

in vec3 vUVL;
in vec3 vColor;
in float vEmissive;
in float vAnim;
in vec3 vWorld;
out vec4 outColor;

float sunAt(vec3 world) {
  vec4 light = uLightMatrix * vec4(world, 1.0);
  vec3 proj = light.xyz / light.w * 0.5 + 0.5;
  if (proj.x < 0.002 || proj.x > 0.998 || proj.y < 0.002 || proj.y > 0.998
      || proj.z > 0.999) {
    return 1.0;
  }
  vec2 texel = 1.0 / vec2(textureSize(uShadow, 0));
  float bias = 0.0016;
  float sum = 0.0;
  for (int y = -1; y <= 1; y += 1) {
    for (int x = -1; x <= 1; x += 1) {
      sum += texture(uShadow, vec3(proj.xy + vec2(x, y) * texel, proj.z - bias));
    }
  }
  return sum * (1.0 / 9.0);
}

void main() {
  // Fluid sprites hold one layer per animation frame; vAnim is the frame
  // count (1 for a still texture). Vanilla advances fluid frames every
  // two ticks, so the map cycles at ten frames per second.
  float frame = vAnim > 1.5 ? mod(floor(uTime * 10.0), vAnim) : 0.0;
  vec4 texel = texture(uAtlas, vec3(vUVL.xy, vUVL.z + frame));
  if (texel.a < 0.35) discard;
  float sun = mix(sunAt(vWorld), 1.0, vEmissive);
  vec3 color = texel.rgb * vColor * (0.8 + 0.3 * sun);
  float fog = smoothstep(uFogStart, uFogEnd, distance(vWorld, uCamera));
  color = mix(color, uFogColor, fog * 0.85);
  outColor = vec4(color, texel.a);
}
`;

const MAP3D_SHADOW_VERTEX = `#version 300 es
in vec3 aPos;
in vec2 aUV;
in float aLayer;
uniform mat4 uLightMatrix;
out vec3 vUVL;

void main() {
  vUVL = vec3(aUV, aLayer);
  gl_Position = uLightMatrix * vec4(aPos, 1.0);
}
`;

const MAP3D_SHADOW_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray uAtlas;
in vec3 vUVL;
out vec4 outColor;

void main() {
  if (texture(uAtlas, vUVL).a < 0.4) discard;
  outColor = vec4(1.0);
}
`;

const MAP3D_SKY_VERTEX = `#version 300 es
out vec2 vUV;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.9999, 1.0);
}
`;

const MAP3D_SKY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUV;
out vec4 outColor;

void main() {
  vec3 top = vec3(0.32, 0.51, 0.82);
  vec3 horizon = vec3(0.68, 0.79, 0.94);
  float t = smoothstep(0.35, 1.0, vUV.y);
  vec3 color = mix(horizon, top, t);
  outColor = vec4(color, 1.0);
}
`;

function map3dCompile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.error("map3d shader:", gl.getShaderInfoLog(shader));
    return null;
  }
  return shader;
}

function map3dProgram(gl, vertexSource, fragmentSource, attributes) {
  const vertex = map3dCompile(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = map3dCompile(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!vertex || !fragment) return null;
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  if (attributes) {
    attributes.forEach((name, index) => gl.bindAttribLocation(program, index, name));
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error("map3d link:", gl.getProgramInfoLog(program));
    return null;
  }
  return program;
}

/* ------------------------------------------------------------------ maths */

function m4Perspective(out, fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

function m4LookAt(out, eye, center, up) {
  let zx = eye[0] - center[0];
  let zy = eye[1] - center[1];
  let zz = eye[2] - center[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

function m4Multiply(out, a, b) {
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[row] * b[col * 4]
        + a[4 + row] * b[col * 4 + 1]
        + a[8 + row] * b[col * 4 + 2]
        + a[12 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

function m4Ortho(out, left, right, bottom, top, near, far) {
  out.fill(0);
  out[0] = 2 / (right - left);
  out[5] = 2 / (top - bottom);
  out[10] = -2 / (far - near);
  out[12] = -(right + left) / (right - left);
  out[13] = -(top + bottom) / (top - bottom);
  out[14] = -(far + near) / (far - near);
  out[15] = 1;
  return out;
}

/* Six clipped-space planes of one view-projection matrix, for tile culling. */
function map3dFrustum(m) {
  const rows = [
    [m[0], m[4], m[8], m[12]],
    [m[1], m[5], m[9], m[13]],
    [m[2], m[6], m[10], m[14]],
    [m[3], m[7], m[11], m[15]],
  ];
  const planes = [];
  const add = (sign, row) => {
    const plane = [
      rows[3][0] + sign * rows[row][0],
      rows[3][1] + sign * rows[row][1],
      rows[3][2] + sign * rows[row][2],
      rows[3][3] + sign * rows[row][3],
    ];
    const length = Math.hypot(plane[0], plane[1], plane[2]) || 1;
    planes.push([
      plane[0] / length, plane[1] / length,
      plane[2] / length, plane[3] / length,
    ]);
  };
  add(1, 0);      // left
  add(-1, 0);     // right
  add(1, 1);      // bottom
  add(-1, 1);     // top
  add(1, 2);      // near
  add(-1, 2);     // far
  return planes;
}

function map3dVisible(planes, tile) {
  const size = tile.size || [32, 128, 32];
  const cx = tile.origin[0] + size[0] / 2;
  const cy = tile.origin[1] + size[1] / 2;
  const cz = tile.origin[2] + size[2] / 2;
  const radius = 0.5 * Math.hypot(size[0], size[1], size[2]);
  for (const plane of planes) {
    if (plane[0] * cx + plane[1] * cy + plane[2] * cz + plane[3] < -radius) {
      return false;
    }
  }
  return true;
}

/* ---------------------------------------------------------------- loading */

async function map3dLoad(data) {
  map3dDispose();
  if (!data || !data.ok) return false;
  if (typeof data.tileSource !== "function" && typeof call !== "function") {
    return false;
  }
  const stage = $("#map-stage");
  if (!stage) return false;

  map3d.slug = String(data.slug || "");
  map3d.world = String(data.world || "");
  map3d.tileSource = typeof data.tileSource === "function"
    ? data.tileSource : null;
  map3d.onStats = typeof data.onStats === "function" ? data.onStats : null;
  map3d.tileSize = Number(data.tile) || 32;
  map3d.surface = Number(data.surface) || 63;
  map3d.seaLevel = Number(data.seaLevel) || 63;
  map3d.yRange = Array.isArray(data.yRange)
    ? data.yRange.map(Number) : [0, 128];
  map3d.center = Array.isArray(data.center)
    ? data.center.map(Number) : [0, map3d.surface, 0];
  map3d.sun = Array.isArray(data.sun)
    ? data.sun.map(Number) : [-0.45, 1.0, 0.35];

  const canvas = document.createElement("canvas");
  canvas.className = "map-canvas-3d";
  stage.appendChild(canvas);
  map3d.canvas = canvas;

  const gl = canvas.getContext("webgl2", {
    antialias: true, alpha: false, powerPreference: "high-performance",
  });
  if (!gl) {
    canvas.remove();
    map3d.canvas = null;
    console.error("map3d: WebGL2 is not available");
    return false;
  }
  map3d.gl = gl;

  // Model faces are wound so their outside is clockwise in our corner order;
  // declaring that lets the renderer cull duplicate back faces (the two sides
  // of crossed plants, overlapping boxes of stairs) instead of z-fighting.
  gl.frontFace(gl.CW);

  const program = map3dProgram(gl, MAP3D_VERTEX, MAP3D_FRAGMENT,
    ["aPos", "aUV", "aLayer", "aColor", "aEmissive", "aAnim"]);
  const shadowProgram = map3dProgram(gl, MAP3D_SHADOW_VERTEX,
    MAP3D_SHADOW_FRAGMENT, ["aPos", "aUV", "aLayer"]);
  const skyProgram = map3dProgram(gl, MAP3D_SKY_VERTEX, MAP3D_SKY_FRAGMENT);
  if (!program || !shadowProgram || !skyProgram) {
    canvas.remove();
    return false;
  }
  map3d.program = program;
  map3d.shadowProgram = shadowProgram;
  map3d.skyProgram = skyProgram;
  map3d.location = {
    viewProj: gl.getUniformLocation(program, "uViewProj"),
    atlas: gl.getUniformLocation(program, "uAtlas"),
    shadow: gl.getUniformLocation(program, "uShadow"),
    lightMatrix: gl.getUniformLocation(program, "uLightMatrix"),
    fogColor: gl.getUniformLocation(program, "uFogColor"),
    fogStart: gl.getUniformLocation(program, "uFogStart"),
    fogEnd: gl.getUniformLocation(program, "uFogEnd"),
    camera: gl.getUniformLocation(program, "uCamera"),
    time: gl.getUniformLocation(program, "uTime"),
  };
  map3d.slider = {
    lightMatrix: gl.getUniformLocation(shadowProgram, "uLightMatrix"),
    atlas: gl.getUniformLocation(shadowProgram, "uAtlas"),
  };

  const shadow = map3dShadowTexture(gl);
  const shadowFramebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFramebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D,
    shadow, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    console.warn("map3d: shadow framebuffer is incomplete");
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  map3d.shadow = shadow;
  map3d.shadowFramebuffer = shadowFramebuffer;

  map3d.session += 1;
  map3d.ready = true;
  map3d.disposed = false;
  map3d.needsDraw = true;
  map3d.lastFrame = performance.now();
  map3dResetCamera();
  map3dBind();
  map3dBindKeys();
  map3dCoords();
  if (!map3d.frame) map3d.frame = requestAnimationFrame(map3dLoop);

  map3dUpdateTiles();
  await map3dWarm(MAP3D_WARM_TILES);
  if (!map3d.ready) return false;
  map3d.needsDraw = true;
  map3dCoords();
  return true;
}

async function map3dFetchTileData(tx, tz) {
  if (map3d.tileSource) return map3d.tileSource(tx, tz);
  if (typeof call !== "function" || !map3d.slug) {
    throw new Error("no tile source");
  }
  // A tile that cannot be built is retried when the ring moves; it must not
  // pop an error toast over the map.
  const fetcher = typeof callQuiet === "function" ? callQuiet : call;
  return fetcher("world_tile", map3d.slug, map3d.world, tx, tz);
}

async function map3dFetchBuffer(url) {
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}

/* The nearest tile that is neither loaded nor already on its way. */
function map3dNextTile() {
  while (map3d.queue.length) {
    const key = map3d.queue.shift();
    if (map3d.tiles.has(key) || map3d.pending.has(key)
      || map3d.failed.has(key)) {
      continue;
    }
    return key;
  }
  return null;
}

function map3dUpdateTiles() {
  if (!map3d.ready) return;
  const tile = map3d.tileSize;
  /* Stream around what the camera is looking at, not around the camera itself:
     a diorama is usually viewed from a hill or from outside the build. */
  const forward = map3dForward();
  const drop = map3d.camera[1] - map3d.surface;
  const reach = forward[1] < -0.02
    ? Math.min(128, Math.max(16, drop / -forward[1]))
    : 32;
  const focusX = map3d.camera[0] + forward[0] * reach * 0.85;
  const focusZ = map3d.camera[2] + forward[2] * reach * 0.85;
  const cx = Math.floor(focusX / tile);
  const cz = Math.floor(focusZ / tile);
  if (map3d.tileCenter && map3d.tileCenter[0] === cx
    && map3d.tileCenter[1] === cz) {
    return;
  }
  map3d.tileCenter = [cx, cz];
  map3d.failed.clear();
  const wanted = [];
  for (let dz = -MAP3D_LOAD_RADIUS; dz <= MAP3D_LOAD_RADIUS; dz += 1) {
    for (let dx = -MAP3D_LOAD_RADIUS; dx <= MAP3D_LOAD_RADIUS; dx += 1) {
      const key = `${cx + dx},${cz + dz}`;
      if (map3d.tiles.has(key) || map3d.pending.has(key)) continue;
      wanted.push({ key, d: dx * dx + dz * dz });
    }
  }
  wanted.sort((a, b) => a.d - b.d);
  map3d.queue = wanted.map((item) => item.key);
  for (const [key, loaded] of map3d.tiles) {
    const far = Math.max(Math.abs(loaded.tx - cx), Math.abs(loaded.tz - cz));
    if (far > MAP3D_KEEP_RADIUS) {
      map3dDisposeTile(loaded);
      map3d.tiles.delete(key);
    }
  }
  map3dPump();
}

function map3dPump() {
  if (!map3d.ready) return;
  while (map3d.inflight < MAP3D_MAX_INFLIGHT) {
    const key = map3dNextTile();
    if (!key) return;
    const session = map3d.session;
    map3d.pending.add(key);
    map3d.inflight += 1;
    map3dLoadTile(key, session).catch((err) => {
      map3d.failed.add(key);
      console.warn("map3d: tile failed", key, err);
    }).finally(() => {
      map3d.pending.delete(key);
      map3d.inflight = Math.max(0, map3d.inflight - 1);
      if (map3d.session !== session) return;
      map3d.needsDraw = true;
      map3dPump();
    });
  }
}

async function map3dWarm(count) {
  const session = map3d.session;
  for (let index = 0; index < count; index += 1) {
    const key = map3dNextTile();
    if (!key) return;
    map3d.pending.add(key);
    try {
      await map3dLoadTile(key, session);
    } catch (err) {
      map3d.failed.add(key);
      console.warn("map3d: tile failed", key, err);
    } finally {
      map3d.pending.delete(key);
    }
    if (!map3d.ready || map3d.session !== session) return;
  }
}

async function map3dLoadTile(key, session) {
  const [tx, tz] = key.split(",").map(Number);
  const data = await map3dFetchTileData(tx, tz);
  if (!map3d.ready || map3d.session !== session) return;
  if (!data || !data.ok) {
    throw new Error((data && data.error) || "tile error");
  }
  if (data.empty) {
    map3d.tiles.set(key, { tx, tz, empty: true });
    return;
  }
  const [mesh, trans, skirt, skirtTrans, atlas] = await Promise.all([
    map3dFetchBuffer(data.meshUrl),
    data.transUrl ? map3dFetchBuffer(data.transUrl) : null,
    data.skirtUrl ? map3dFetchBuffer(data.skirtUrl) : null,
    data.skirtTransUrl ? map3dFetchBuffer(data.skirtTransUrl) : null,
    map3dFetchBuffer(data.atlasUrl),
  ]);
  if (!map3d.ready || map3d.session !== session) return;
  map3dUploadTile(key, data, { mesh, trans, skirt, skirtTrans, atlas });
  map3dReport();
}

function map3dVao(gl, buffer) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, MAP3D_BYTES, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, MAP3D_BYTES, 12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 1, gl.FLOAT, false, MAP3D_BYTES, 20);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 3, gl.FLOAT, false, MAP3D_BYTES, 24);
  gl.enableVertexAttribArray(4);
  gl.vertexAttribPointer(4, 1, gl.FLOAT, false, MAP3D_BYTES, 36);
  gl.enableVertexAttribArray(5);
  gl.vertexAttribPointer(5, 1, gl.FLOAT, false, MAP3D_BYTES, 40);
  gl.bindVertexArray(null);
  return vao;
}

function map3dPart(gl, buffer) {
  if (!buffer || !buffer.byteLength) return null;
  const id = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, id);
  gl.bufferData(gl.ARRAY_BUFFER, buffer, gl.STATIC_DRAW);
  return {
    id,
    vao: map3dVao(gl, id),
    count: Math.floor(buffer.byteLength / MAP3D_BYTES),
  };
}

function map3dUploadTile(key, data, buffers) {
  const gl = map3d.gl;
  const pixels = Number(data.tilePixels) || 32;
  const layerBytes = pixels * pixels * 4;
  const maxLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) || 256;
  const layers = Math.min(Number(data.layers) || 0, maxLayers,
    Math.floor(buffers.atlas.byteLength / layerBytes));
  if (!layers) return;
  const atlasData = new Uint8Array(buffers.atlas, 0, layers * layerBytes);
  const atlas = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, pixels, pixels, layers, 0,
    gl.RGBA, gl.UNSIGNED_BYTE, atlasData);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER,
    gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  map3dAnisotropy(gl, gl.TEXTURE_2D_ARRAY);

  const opaque = map3dPart(gl, buffers.mesh);
  if (!opaque) {
    gl.deleteTexture(atlas);
    return;
  }
  const tile = {
    tx: data.tile[0],
    tz: data.tile[1],
    empty: false,
    origin: (data.origin || [0, 0, 0]).map(Number),
    size: (data.size || [32, 128, 32]).map(Number),
    atlas,
    opaque,
    trans: map3dPart(gl, buffers.trans),
    skirt: map3dPart(gl, buffers.skirt),
    skirtTrans: map3dPart(gl, buffers.skirtTrans),
    skirtRanges: data.skirt || {},
    skirtTransRanges: data.skirtTrans || {},
    faces: Number(data.faces) || 0,
    animated: Boolean(data.animated),
  };
  const previous = map3d.tiles.get(key);
  if (previous) map3dDisposeTile(previous);
  map3d.tiles.set(key, tile);
  map3d.stats.tiles += 1;
  map3d.stats.faces += tile.faces;
  map3d.stats.blocks += tile.size[0] * tile.size[2];
  map3d.needsDraw = true;
}

function map3dReport() {
  if (!map3d.onStats) return;
  const now = performance.now();
  if (now - map3d.statsAt < 400) return;
  map3d.statsAt = now;
  try {
    map3d.onStats({ ...map3d.stats, tile: map3d.tileSize });
  } catch (err) {
    /* a broken hint never stops the map */
  }
}

function map3dAnisotropy(gl, target) {
  const ext = gl.getExtension("EXT_texture_filter_anisotropic")
    || gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic");
  if (!ext) return;
  try {
    const max = gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
    gl.texParameterf(target, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
  } catch (err) {
    /* optional nicety */
  }
}

function map3dShadowTexture(gl) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, MAP3D_SHADOW_SIZE,
    MAP3D_SHADOW_SIZE, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE,
    gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  return texture;
}

/* -------------------------------------------------------------- rendering */

function map3dForward() {
  const cp = Math.cos(map3d.pitch);
  return [
    cp * Math.sin(map3d.yaw),
    Math.sin(map3d.pitch),
    cp * Math.cos(map3d.yaw),
  ];
}

function map3dLightMatrix() {
  const sun = map3d.sun;
  const length = Math.hypot(sun[0], sun[1], sun[2]) || 1;
  const direction = [sun[0] / length, sun[1] / length, sun[2] / length];
  const half = 128;
  const depth = 320;
  const focus = [
    map3d.camera[0],
    Math.min(map3d.surface + 30, Math.max(map3d.surface - 30,
      map3d.camera[1])),
    map3d.camera[2],
  ];
  const eye = [
    focus[0] + direction[0] * depth,
    focus[1] + direction[1] * depth,
    focus[2] + direction[2] * depth,
  ];
  let up = [0, 1, 0];
  if (Math.abs(direction[1]) > 0.98) up = [0, 0, 1];
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const out = new Float32Array(16);
  m4LookAt(view, eye, focus, up);
  m4Ortho(proj, -half, half, -half, half, 0.1, depth * 2.0);
  m4Multiply(out, proj, view);
  return out;
}

function map3dCamera() {
  const eye = map3d.camera;
  const forward = map3dForward();
  const center = [
    eye[0] + forward[0], eye[1] + forward[1], eye[2] + forward[2],
  ];
  const aspect = map3d.canvas.width / Math.max(1, map3d.canvas.height);
  const proj = new Float32Array(16);
  const view = new Float32Array(16);
  const viewProj = new Float32Array(16);
  m4Perspective(proj, MAP3D_FOV, aspect, 0.15, 2000);
  m4LookAt(view, eye, center, [0, 1, 0]);
  m4Multiply(viewProj, proj, view);
  return viewProj;
}

function map3dResize() {
  const canvas = map3d.canvas;
  if (!canvas) return false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    return true;
  }
  return false;
}

/* Is the tile's edge facing a direction that has no loaded neighbour yet?
   Then the wall of that edge still has to be drawn. */
function map3dNeedsSkirt(tile, side) {
  const offset = MAP3D_SIDES[side];
  const other = map3d.tiles.get(`${tile.tx + offset[0]},${tile.tz + offset[1]}`);
  return !other || other.empty;
}

function map3dDrawPart(gl, part, ranges, tile, skirts) {
  if (!part) return;
  if (!skirts) {
    gl.bindVertexArray(part.vao);
    gl.drawArrays(gl.TRIANGLES, 0, part.count);
    return;
  }
  gl.bindVertexArray(part.vao);
  for (const side of ["north", "south", "east", "west"]) {
    if (!map3dNeedsSkirt(tile, side)) continue;
    const range = ranges[side];
    if (!range || !range[1]) continue;
    gl.drawArrays(gl.TRIANGLES, range[0], range[1]);
  }
}

function map3dDraw() {
  const gl = map3d.gl;
  if (!map3d.ready || !gl || !map3d.program) return;
  const loc = map3d.location;
  map3dResize();
  const viewProj = map3dCamera();
  const lightMatrix = map3dLightMatrix();
  const planes = map3dFrustum(viewProj);
  const visible = [];
  for (const tile of map3d.tiles.values()) {
    if (tile.empty || !tile.opaque) continue;
    if (!map3dVisible(planes, tile)) continue;
    visible.push(tile);
  }

  /* Shadow pass: opaque geometry only, alpha-tested so leaves cast holes. */
  gl.bindFramebuffer(gl.FRAMEBUFFER, map3d.shadowFramebuffer);
  gl.viewport(0, 0, MAP3D_SHADOW_SIZE, MAP3D_SHADOW_SIZE);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.enable(gl.CULL_FACE);
  gl.cullFace(gl.BACK);
  gl.useProgram(map3d.shadowProgram);
  gl.uniformMatrix4fv(map3d.slider.lightMatrix, false, lightMatrix);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1i(map3d.slider.atlas, 0);
  for (const tile of visible) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tile.atlas);
    map3dDrawPart(gl, tile.opaque, tile.skirtRanges, tile, false);
    map3dDrawPart(gl, tile.skirt, tile.skirtRanges, tile, true);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  gl.viewport(0, 0, map3d.canvas.width, map3d.canvas.height);
  /* Below the sea the view turns into a blue-green haze, like the game's
     water fog; above it the horizon fades into a light blue distance. */
  const underwater = map3d.camera[1] < map3d.seaLevel - 0.25;
  if (underwater) {
    gl.clearColor(0.16, 0.34, 0.52, 1.0);
  } else {
    gl.clearColor(0.42, 0.58, 0.8, 1.0);
  }
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  /* Sky gradient. */
  if (!underwater) {
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    gl.useProgram(map3d.skyProgram);
    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }

  gl.useProgram(map3d.program);
  gl.uniformMatrix4fv(loc.viewProj, false, viewProj);
  gl.uniformMatrix4fv(loc.lightMatrix, false, lightMatrix);
  gl.uniform1f(loc.time, performance.now() * 0.001);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1i(loc.atlas, 0);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, map3d.shadow);
  gl.uniform1i(loc.shadow, 1);
  if (underwater) {
    gl.uniform3f(loc.fogColor, 0.11, 0.30, 0.47);
    gl.uniform1f(loc.fogStart, 8);
    gl.uniform1f(loc.fogEnd, 72);
  } else {
    gl.uniform3f(loc.fogColor, 0.62, 0.74, 0.9);
    gl.uniform1f(loc.fogStart, 220);
    gl.uniform1f(loc.fogEnd, 760);
  }
  gl.uniform3f(loc.camera, map3d.camera[0], map3d.camera[1], map3d.camera[2]);
  gl.enable(gl.CULL_FACE);
  gl.cullFace(gl.BACK);
  gl.disable(gl.BLEND);

  for (const tile of visible) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tile.atlas);
    map3dDrawPart(gl, tile.opaque, tile.skirtRanges, tile, false);
    map3dDrawPart(gl, tile.skirt, tile.skirtRanges, tile, true);
  }

  /* Water, ice and glass, blended and without depth writes. */
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.depthMask(false);
  for (const tile of visible) {
    if (!tile.trans && !tile.skirtTrans) continue;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tile.atlas);
    map3dDrawPart(gl, tile.trans, null, tile, false);
    map3dDrawPart(gl, tile.skirtTrans, tile.skirtTransRanges, tile, true);
  }
  gl.depthMask(true);
  gl.disable(gl.BLEND);
  gl.bindVertexArray(null);
  map3d.needsDraw = false;
}

/* --------------------------------------------------------------- movement */

function map3dUpdateMovement() {
  if (!map3d.ready || map3d.disposed) return;
  const now = performance.now();
  let dt = (now - map3d.lastFrame) / 1000;
  map3d.lastFrame = now;
  if (!Number.isFinite(dt)) return;
  dt = Math.min(dt, 0.1);
  const keys = map3d.keys;
  if (!keys.size) return;

  const forward = map3dForward();
  const flat = Math.hypot(forward[0], forward[2]) || 1;
  const fx = forward[0] / flat;
  const fz = forward[2] / flat;
  const rx = -fz;
  const rz = fx;
  let moveX = 0;
  let moveZ = 0;
  if (keys.has("w") || keys.has("ц") || keys.has("arrowup")) {
    moveX += fx; moveZ += fz;
  }
  if (keys.has("s") || keys.has("ы") || keys.has("arrowdown")) {
    moveX -= fx; moveZ -= fz;
  }
  if (keys.has("d") || keys.has("в") || keys.has("arrowright")) {
    moveX += rx; moveZ += rz;
  }
  if (keys.has("a") || keys.has("ф") || keys.has("arrowleft")) {
    moveX -= rx; moveZ -= rz;
  }
  let vertical = 0;
  if (keys.has(" ")) vertical += 1;
  if (keys.has("shift") || keys.has("control")) vertical -= 1;
  if (!moveX && !moveZ && !vertical) return;

  const length = Math.hypot(moveX, moveZ);
  if (length > 1) {
    moveX /= length;
    moveZ /= length;
  }
  const boost = keys.has("control") ? 2.4 : 1;
  const step = map3d.speed * boost * dt;
  const camera = map3d.camera;
  camera[0] += moveX * step;
  camera[1] = Math.max(-100, Math.min(420, camera[1] + vertical * step));
  camera[2] += moveZ * step;
  map3d.needsDraw = true;
  map3dUpdateTiles();
  map3dCoords();
}

function map3dAnimated() {
  for (const tile of map3d.tiles.values()) {
    if (tile.animated) return true;
  }
  return false;
}

function map3dLoop() {
  if (map3d.disposed) return;
  map3dUpdateMovement();
  map3dUpdateTiles();
  map3dPump();
  if (map3d.needsDraw) {
    map3dDraw();
  } else if (map3dAnimated()) {
    // Fluid sprites advance ten times a second; redrawing between those
    // steps would only burn the GPU on an unchanged picture.
    const step = Math.floor(performance.now() / 100);
    if (step !== map3d.animStep) {
      map3d.animStep = step;
      map3dDraw();
    }
  }
  map3d.frame = requestAnimationFrame(map3dLoop);
}

/* --------------------------------------------------------------- controls */

function map3dResetCamera() {
  const center = map3d.center;
  map3d.camera = [
    center[0],
    Math.max(center[1] + 26, map3d.surface + 26),
    center[2] + 84,
  ];
  map3d.yaw = Math.PI;
  map3d.pitch = -0.30;
  map3d.speed = 36;
  map3d.tileCenter = null;
  map3d.needsDraw = true;
  if (map3d.ready) map3dUpdateTiles();
  map3dCoords();
}

function map3dCoords() {
  const el = $("#map-coords");
  if (!el || !map3d.ready) return;
  const x = Math.round(map3d.camera[0]);
  const z = Math.round(map3d.camera[2]);
  const y = Math.round(map3d.camera[1]);
  const speed = Math.round(map3d.speed);
  el.textContent = `X ${x} · Y ${y} · Z ${z} · ${speed} b/s`;
}

function map3dBindKeys() {
  if (map3d.keysBound) return;
  map3d.keysBound = true;
  window.addEventListener("keydown", (event) => {
    if (!map3d.ready) return;
    const key = String(event.key || "").toLowerCase();
    if (["w", "a", "s", "d", " ", "shift", "control",
      "arrowup", "arrowdown", "arrowleft", "arrowright",
      "ц", "ф", "ы", "в"].includes(key)) {
      map3d.keys.add(key);
      if (key === " ") event.preventDefault();
      map3d.needsDraw = true;
    }
  });
  window.addEventListener("keyup", (event) => {
    map3d.keys.delete(String(event.key || "").toLowerCase());
  });
  window.addEventListener("blur", () => map3d.keys.clear());
}

function map3dBind() {
  const canvas = map3d.canvas;
  if (!canvas) return;

  canvas.addEventListener("wheel", (event) => {
    if (!map3d.ready) return;
    event.preventDefault();
    map3d.speed = Math.min(2000,
      Math.max(2, map3d.speed * Math.exp(-event.deltaY * 0.0012)));
    map3dCoords();
  }, { passive: false });

  canvas.addEventListener("contextmenu", (event) => event.preventDefault());

  const look = (dx, dy) => {
    map3d.yaw -= dx * 0.0026;
    map3d.pitch = Math.max(-1.54, Math.min(1.54, map3d.pitch - dy * 0.0026));
    map3d.needsDraw = true;
  };

  canvas.addEventListener("pointerdown", (event) => {
    if (!map3d.ready) return;
    event.preventDefault();
    if (canvas.requestPointerLock) {
      try {
        const pending = canvas.requestPointerLock();
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch (err) { /* optional */ }
    }
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch (err) {
      // The pointer can be gone already (a quick click after pointer lock);
      // capture is a convenience, not a requirement for looking around.
    }
    map3d.dragging = true;
    map3d.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });

  document.addEventListener("pointerlockchange", () => {
    map3d.locked = document.pointerLockElement === canvas;
    canvas.classList.toggle("is-locked", !!map3d.locked);
  });

  canvas.addEventListener("pointermove", (event) => {
    if (!map3d.ready) return;
    if (map3d.locked) {
      look(event.movementX || 0, event.movementY || 0);
      return;
    }
    const pointer = map3d.pointer;
    if (!pointer || pointer.id !== event.pointerId) return;
    look(event.clientX - pointer.x, event.clientY - pointer.y);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  });

  const release = (event) => {
    map3d.dragging = false;
    if (!map3d.pointer || map3d.pointer.id !== event.pointerId) return;
    map3d.pointer = null;
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);

  if (!map3d.resizeBound) {
    map3d.resizeBound = true;
    window.addEventListener("resize", () => {
      if (map3d.ready) map3d.needsDraw = true;
    });
  }
}
