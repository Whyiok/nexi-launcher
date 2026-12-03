"use strict";

/* ------------------------------------------------------------- 3D world map */

/* A real-time 3D terrain viewer.

   The server renders two small PNGs of the world surface: a height map (two
   channels per column) and a block map (the atlas tile of the top and of the
   sides of that column). This file reads both, builds a triangle mesh with top
   faces and cliff walls, and draws it through WebGL with the Minecraft texture
   atlas. Left-drag orbits, right-drag (or shift-drag) pans, the wheel zooms. */

const map3d = {
  ready: false,
  canvas: null,
  gl: null,
  program: null,
  location: {},
  buffers: null,
  vertexCount: 0,
  gl2: false,
  hasUint: false,
  model: null,
  yaw: Math.PI * 0.25,
  pitch: 0.95,
  dist: 700,
  target: [0, 0, 0],
  pointer: null,
  needsDraw: true,
  frame: 0,
  disposed: true,
};

function map3dDispose() {
  map3d.disposed = true;
  map3d.ready = false;
  if (map3d.frame) {
    cancelAnimationFrame(map3d.frame);
    map3d.frame = 0;
  }
  if (map3d.canvas && map3d.canvas.parentNode) {
    map3d.canvas.parentNode.removeChild(map3d.canvas);
  }
  const gl = map3d.gl;
  if (gl) {
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
  }
  map3d.canvas = null;
  map3d.gl = null;
  map3d.program = null;
  map3d.buffers = null;
  map3d.vertexCount = 0;
  map3d.model = null;
  map3d.blockSource = null;
  map3d.blockMeta = null;
  map3d.blockKeys = null;
  map3d.localCenter = null;
}

/* --------------------------------------------------------------- decoding */

function map3dImageData(blob) {
  return createImageBitmap(blob).then((bitmap) => {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  });
}

function map3dFetchImage(url) {
  return fetch(url, { cache: "force-cache" }).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  }).then(map3dImageData);
}

/* ------------------------------------------------------------- geometry */

const MAP3D_CELL_BUDGET = 2048;

/* Vertical exaggeration: a 900-block-wide world with 60 blocks of relief would
   look like a flat plate, so heights are stretched around sea level. */
const MAP3D_RELIEF = 1.3;

function map3dBuildGeometry(heights, blocks, meta) {
  const cols = heights.width;
  const rows = heights.height;
  const hData = heights.data;
  const bData = blocks.data;
  const offset = meta.heightOffset || 0;

  // As fine as the map data allows: one mesh cell per map pixel, throttled only
  // when the grid would get too large.
  let gs = 1;
  while (Math.ceil(Math.max(cols, rows) / gs) > MAP3D_CELL_BUDGET) gs += 1;
  const gridCols = Math.ceil(cols / gs);
  const gridRows = Math.ceil(rows / gs);
  const cell = meta.step * gs;

  const count = gridCols * gridRows;
  const height = new Float32Array(count).fill(-99999);
  const topTile = new Uint8Array(count);
  const sideTile = new Uint8Array(count);

  for (let gz = 0; gz < gridRows; gz += 1) {
    const sz = Math.min(rows - 1, gz * gs + (gs >> 1));
    for (let gx = 0; gx < gridCols; gx += 1) {
      const sx = Math.min(cols - 1, gx * gs + (gs >> 1));
      const p = (sz * cols + sx) * 4;
      const index = gz * gridCols + gx;
      if (hData[p + 3] < 128) continue;
      height[index] = (hData[p] | (hData[p + 1] << 8)) - offset;
      topTile[index] = bData[p];
      sideTile[index] = bData[p + 1] || bData[p];
    }
  }

  const lowest = meta.minHeight || -64;
  const sea = meta.seaLevel || 63;

  // Smooth the sampled heights a little: the heightmap includes tree tops, so
  // neighbouring columns can differ by a dozen blocks and every cell becomes a
  // spike. One averaging pass keeps the shape while calming those spikes.
  const smoothed = new Float32Array(count);
  for (let gz = 0; gz < gridRows; gz += 1) {
    for (let gx = 0; gx < gridCols; gx += 1) {
      const index = gz * gridCols + gx;
      if (height[index] < -9999) {
        smoothed[index] = -99999;
        continue;
      }
      let sum = height[index] * 2;
      let weight = 2;
      for (let dz = -1; dz <= 1; dz += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dz) continue;
          const nx = gx + dx;
          const nz = gz + dz;
          if (nx < 0 || nz < 0 || nx >= gridCols || nz >= gridRows) continue;
          const value = height[nz * gridCols + nx];
          if (value < -9999) continue;
          sum += value;
          weight += 1;
        }
      }
      smoothed[index] = sum / weight;
    }
  }

  // Close single-cell gaps: chunks that were never generated leave one-column
  // pits that read as holes in the terrain once it is drawn in 3D.
  for (let gz = 0; gz < gridRows; gz += 1) {
    for (let gx = 0; gx < gridCols; gx += 1) {
      const index = gz * gridCols + gx;
      if (smoothed[index] > -9999) continue;
      let sum = 0;
      let weight = 0;
      let tileSource = -1;
      for (let dz = -1; dz <= 1; dz += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dz) continue;
          const nx = gx + dx;
          const nz = gz + dz;
          if (nx < 0 || nz < 0 || nx >= gridCols || nz >= gridRows) continue;
          const neighbour = height[nz * gridCols + nx];
          if (neighbour < -9999) continue;
          sum += neighbour;
          weight += 1;
          if (tileSource < 0 && topTile[nz * gridCols + nx]) {
            tileSource = nz * gridCols + nx;
          }
        }
      }
      if (weight >= 5) {
        smoothed[index] = sum / weight;
        if (tileSource >= 0) {
          topTile[index] = topTile[tileSource];
          sideTile[index] = sideTile[tileSource];
        }
      }
    }
  }
  // Holes in the terrain read as emptiness between floating blocks. Everything
  // enclosed by real land is filled in, so the surface stays continuous.
  const outside = new Uint8Array(count);
  const queue = new Int32Array(count);
  let head = 0;
  let tail = 0;
  const enqueue = (index) => {
    if (index < 0 || index >= count || outside[index] || smoothed[index] > -9999) {
      return;
    }
    outside[index] = 1;
    queue[tail] = index;
    tail += 1;
  };
  for (let gx = 0; gx < gridCols; gx += 1) {
    enqueue(gx);
    enqueue((gridRows - 1) * gridCols + gx);
  }
  for (let gz = 0; gz < gridRows; gz += 1) {
    enqueue(gz * gridCols);
    enqueue(gz * gridCols + gridCols - 1);
  }
  while (head < tail) {
    const index = queue[head];
    head += 1;
    const gx = index % gridCols;
    const gz = (index - gx) / gridCols;
    enqueue(index - 1);
    enqueue(index + 1);
    enqueue(index - gridCols);
    enqueue(index + gridCols);
  }

  for (let pass = 0; pass < 16; pass += 1) {
    let changed = 0;
    for (let gz = 0; gz < gridRows; gz += 1) {
      for (let gx = 0; gx < gridCols; gx += 1) {
        const index = gz * gridCols + gx;
        if (outside[index] || smoothed[index] > -9999) continue;
        let sum = 0;
        let weight = 0;
        let tileSource = -1;
        for (let dz = -1; dz <= 1; dz += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (!dx && !dz) continue;
            const nx = gx + dx;
            const nz = gz + dz;
            if (nx < 0 || nz < 0 || nx >= gridCols || nz >= gridRows) continue;
            const neighbour = nz * gridCols + nx;
            if (smoothed[neighbour] < -9999) continue;
            sum += smoothed[neighbour];
            weight += 1;
            if (tileSource < 0 && topTile[neighbour]) tileSource = neighbour;
          }
        }
        if (!weight) continue;
        smoothed[index] = sum / weight;
        if (tileSource >= 0) {
          topTile[index] = topTile[tileSource];
          sideTile[index] = sideTile[tileSource];
        }
        changed += 1;
      }
    }
    if (!changed) break;
  }

  for (let i = 0; i < count; i += 1) {
    if (smoothed[i] > -9999) {
      smoothed[i] = sea + (smoothed[i] - sea) * MAP3D_RELIEF;
    }
  }
  height.set(smoothed);

  // Crop to the columns that actually have terrain: a save can claim chunks in
  // far-away regions, and framing those would shrink the real world to a dot.
  let minGx = gridCols;
  let minGz = gridRows;
  let maxGx = -1;
  let maxGz = -1;
  for (let gz = 0; gz < gridRows; gz += 1) {
    for (let gx = 0; gx < gridCols; gx += 1) {
      if (height[gz * gridCols + gx] < -9999) continue;
      if (gx < minGx) minGx = gx;
      if (gx > maxGx) maxGx = gx;
      if (gz < minGz) minGz = gz;
      if (gz > maxGz) maxGz = gz;
    }
  }
  if (maxGx < 0) {
    return { data: new Float32Array(0), vertexCount: 0, width: 0, depth: 0 };
  }
  const spanCols = maxGx - minGx + 1;
  const spanRows = maxGz - minGz + 1;

  const heightAt = (gx, gz) => {
    if (gx < 0 || gz < 0 || gx >= gridCols || gz >= gridRows) return null;
    const value = height[gz * gridCols + gx];
    return value < -9999 ? null : value;
  };

  // Count the quads first so the buffers can be allocated exactly once.
  let quads = 0;
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const h = heightAt(gx, gz);
      if (h === null) continue;
      quads += 1;
      const around = [heightAt(gx + 1, gz), heightAt(gx - 1, gz),
        heightAt(gx, gz + 1), heightAt(gx, gz - 1)];
      for (const other of around) {
        const wall = other === null
          ? Math.max(lowest, h - MAP3D_EDGE_DROP) : other;
        if (wall < h - 0.01) quads += 1;
      }
    }
  }

  const stride = 7;
  const data = new Float32Array(quads * 6 * stride);
  let at = 0;
  const push = (x, y, z, u, v, tile, shade) => {
    data[at] = x; data[at + 1] = y; data[at + 2] = z;
    data[at + 3] = u; data[at + 4] = v;
    data[at + 5] = tile; data[at + 6] = shade;
    at += stride;
  };
  const triangle = (a, b, c) => {
    push(a[0], a[1], a[2], a[3], a[4], a[5], a[6]);
    push(b[0], b[1], b[2], b[3], b[4], b[5], b[6]);
    push(c[0], c[1], c[2], c[3], c[4], c[5], c[6]);
  };

  for (let gz = minGz; gz <= maxGz; gz += 1) {
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const h = heightAt(gx, gz);
      if (h === null) continue;
      const x0 = (gx - minGx) * cell;
      const x1 = x0 + cell;
      const z0 = (gz - minGz) * cell;
      const z1 = z0 + cell;
      const tile = topTile[gz * gridCols + gx];

      // Relief light: columns that sit above their surroundings catch more sun.
      const east = heightAt(gx + 1, gz);
      const west = heightAt(gx - 1, gz);
      const south = heightAt(gx, gz + 1);
      const north = heightAt(gx, gz - 1);
      const slope = ((east === null ? h : east) - (west === null ? h : west))
        + ((south === null ? h : south) - (north === null ? h : north));
      const shade = Math.min(1.1, Math.max(0.86, 1 - slope * 0.006));

      const a = [x0, h, z0, x0, z0, tile, shade];
      const b = [x0, h, z1, x0, z1, tile, shade];
      const c = [x1, h, z1, x1, z1, tile, shade];
      const d = [x1, h, z0, x1, z0, tile, shade];
      triangle(a, b, c);
      triangle(a, c, d);

      const walls = [
        [gx + 1, gz, 0.88], [gx - 1, gz, 0.84],
        [gx, gz + 1, 0.74], [gx, gz - 1, 0.7],
      ];
      for (let k = 0; k < walls.length; k += 1) {
        const [nx, nz, light] = walls[k];
        const other = heightAt(nx, nz);
        const bottom = other === null
          ? Math.max(lowest, h - MAP3D_EDGE_DROP) : other;
        if (bottom >= h - 0.01) continue;
        const side = sideTile[gz * gridCols + gx] || tile;
        const wallHeight = h - bottom;
        const width = cell;
        let p1; let p2; let p3; let p4;
        if (nx > gx) {
          p1 = [x1, bottom, z0, 0, wallHeight];
          p2 = [x1, bottom, z1, width, wallHeight];
          p3 = [x1, h, z1, width, 0];
          p4 = [x1, h, z0, 0, 0];
        } else if (nx < gx) {
          p1 = [x0, bottom, z1, 0, wallHeight];
          p2 = [x0, bottom, z0, width, wallHeight];
          p3 = [x0, h, z0, width, 0];
          p4 = [x0, h, z1, 0, 0];
        } else if (nz > gz) {
          p1 = [x0, bottom, z1, 0, wallHeight];
          p2 = [x1, bottom, z1, width, wallHeight];
          p3 = [x1, h, z1, width, 0];
          p4 = [x0, h, z1, 0, 0];
        } else {
          p1 = [x1, bottom, z0, 0, wallHeight];
          p2 = [x0, bottom, z0, width, wallHeight];
          p3 = [x0, h, z0, width, 0];
          p4 = [x1, h, z0, 0, 0];
        }
        triangle(
          [p1[0], p1[1], p1[2], p1[3], p1[4], side, light],
          [p2[0], p2[1], p2[2], p2[3], p2[4], side, light],
          [p3[0], p3[1], p3[2], p3[3], p3[4], side, light],
        );
        triangle(
          [p1[0], p1[1], p1[2], p1[3], p1[4], side, light],
          [p3[0], p3[1], p3[2], p3[3], p3[4], side, light],
          [p4[0], p4[1], p4[2], p4[3], p4[4], side, light],
        );
      }
    }
  }

  const baseOrigin = meta.origin || [0, 0];
  return {
    data: data.subarray(0, at),
    vertexCount: at / stride,
    // World size in blocks, used for the camera framing.
    width: spanCols * cell,
    depth: spanRows * cell,
    cell,
    gridCols,
    gridRows,
    minHeight: lowest,
    maxHeight: sea + ((meta.maxHeight || 320) - sea) * MAP3D_RELIEF,
    seaLevel: sea,
    origin: [
      baseOrigin[0] + minGx * gs * meta.step,
      baseOrigin[1] + minGz * gs * meta.step,
    ],
    step: meta.step || 1,
  };
}

/* -------------------------------------------------------------- rendering */

const MAP3D_VERTEX_SHADER = `
  attribute vec3 aPos;
  attribute vec2 aUV;
  attribute float aTile;
  attribute float aShade;
  uniform mat4 uViewProj;
  varying vec2 vUV;
  varying float vTile;
  varying float vShade;

  void main() {
    vUV = aUV;
    vTile = aTile;
    vShade = aShade;
    gl_Position = uViewProj * vec4(aPos, 1.0);
  }
`;

const MAP3D_FRAGMENT_SHADER = `
  precision highp float;
  uniform sampler2D uAtlas;
  uniform float uTiles;
  varying vec2 vUV;
  varying float vTile;
  varying float vShade;

  void main() {
    if (vTile < 0.5) discard;
    vec2 tile = vec2(mod(vTile, uTiles), floor(vTile / uTiles));
    vec2 local = clamp(fract(vUV), 0.02, 0.98);
    vec4 texel = texture2D(uAtlas, (tile + local) / uTiles);
    if (texel.a < 0.15) discard;
    gl_FragColor = vec4(texel.rgb * vShade, 1.0);
  }
`;

// WebGL2 draws the textures as an array: every block texture is its own layer,
// so it repeats seamlessly per block without atlas seams or bleeding.
const MAP3D_VERTEX_SHADER_GL2 = `#version 300 es
in vec3 aPos;
in vec2 aUV;
in float aTile;
in float aShade;
uniform mat4 uViewProj;
out vec2 vUV;
out float vTile;
out float vShade;

void main() {
  vUV = aUV;
  vTile = aTile;
  vShade = aShade;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}
`;

const MAP3D_FRAGMENT_SHADER_GL2 = `#version 300 es
precision highp float;
uniform highp sampler2DArray uAtlas;
in vec2 vUV;
in float vTile;
in float vShade;
out vec4 outColor;

void main() {
  if (vTile < 0.5) discard;
  vec4 texel = texture(uAtlas, vec3(vUV, vTile));
  if (texel.a < 0.15) discard;
  outColor = vec4(texel.rgb * vShade, 1.0);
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

function map3dProgram(gl, gl2) {
  const vertex = map3dCompile(gl, gl.VERTEX_SHADER,
    gl2 ? MAP3D_VERTEX_SHADER_GL2 : MAP3D_VERTEX_SHADER);
  const fragment = map3dCompile(gl, gl.FRAGMENT_SHADER,
    gl2 ? MAP3D_FRAGMENT_SHADER_GL2 : MAP3D_FRAGMENT_SHADER);
  if (!vertex || !fragment) return null;
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error("map3d link:", gl.getProgramInfoLog(program));
    return null;
  }
  return program;
}

function map3dTexture(gl, image) {
  const texture = gl.createTexture();
  const powerOfTwo = (value) => value > 0 && (value & (value - 1)) === 0;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  // Mipmaps keep the block textures from turning into moire noise when the
  // whole world is in view. They are only allowed on power-of-two images.
  if (powerOfTwo(image.width) && powerOfTwo(image.height)) {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER,
                     gl.LINEAR_MIPMAP_LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
  } else {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }
  map3dAnisotropy(gl, gl.TEXTURE_2D);
  return texture;
}

const MAP3D_ATLAS_TILE = 32;
const MAP3D_ATLAS_COLS = 16;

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

/* Slice the atlas into one texture layer per block, so a block texture can
   repeat seamlessly on its own face without touching its neighbours. */
function map3dArrayTexture(gl, image) {
  const cols = MAP3D_ATLAS_COLS;
  // The atlas is a square grid; derive the tile size from the image so an
  // older atlas (16 px tiles) is handled exactly like a current one.
  const tile = Math.round(image.width / cols);
  const layers = cols * cols;
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  const src = ctx.getImageData(0, 0, image.width, image.height).data;
  const data = new Uint8Array(tile * tile * 4 * layers);
  for (let layer = 0; layer < layers; layer += 1) {
    const sx = (layer % cols) * tile;
    const sy = Math.floor(layer / cols) * tile;
    if (sy + tile > image.height) break;
    for (let y = 0; y < tile; y += 1) {
      const from = ((sy + y) * image.width + sx) * 4;
      data.set(src.subarray(from, from + tile * 4),
               (layer * tile + y) * tile * 4);
    }
  }
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, tile, tile, layers, 0,
                gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER,
                   gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  map3dAnisotropy(gl, gl.TEXTURE_2D_ARRAY);
  return texture;
}

function map3dCamera() {
  const model = map3d.model;
  const eye = map3d.pos;
  const cp = Math.cos(map3d.pitch);
  const forward = [
    cp * Math.sin(map3d.yaw),
    Math.sin(map3d.pitch),
    cp * Math.cos(map3d.yaw),
  ];
  const center = [eye[0] + forward[0], eye[1] + forward[1], eye[2] + forward[2]];
  const proj = new Float32Array(16);
  const view = new Float32Array(16);
  const viewProj = new Float32Array(16);
  const aspect = map3d.canvas.width / Math.max(1, map3d.canvas.height);
  // Far plane covers the whole map, so distant lowres terrain is not clipped.
  const span = Math.max(map3d.fullWidth || 0, map3d.fullDepth || 0,
                        model ? model.width : 0, model ? model.depth : 0);
  const far = Math.max(2000, span * 2.2);
  m4Perspective(proj, Math.PI / 3.0, aspect, 0.15, far);
  m4LookAt(view, eye, center, [0, 1, 0]);
  m4Multiply(viewProj, proj, view);
  return viewProj;
}

function map3dDraw() {
  const gl = map3d.gl;
  if (!map3d.ready || !gl || !map3d.program) return;

  const canvas = map3d.canvas;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  gl.viewport(0, 0, width, height);

  gl.clearColor(0.055, 0.086, 0.13, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.BLEND);

  const program = map3d.program;
  const loc = map3d.location;
  gl.useProgram(program);
  gl.uniformMatrix4fv(loc.viewProj, false, map3dCamera());
  gl.activeTexture(gl.TEXTURE0);
  if (map3d.gl2) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, map3d.buffers.atlas);
  } else {
    gl.uniform1f(loc.tiles, MAP3D_ATLAS_COLS);
    gl.bindTexture(gl.TEXTURE_2D, map3d.buffers.atlas);
  }
  gl.uniform1i(loc.atlas, 0);

  gl.bindBuffer(gl.ARRAY_BUFFER, map3d.buffers.vertices);
  const stride = 7 * 4;
  gl.enableVertexAttribArray(loc.pos);
  gl.vertexAttribPointer(loc.pos, 3, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(loc.uv);
  gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, stride, 3 * 4);
  gl.enableVertexAttribArray(loc.tile);
  gl.vertexAttribPointer(loc.tile, 1, gl.FLOAT, false, stride, 5 * 4);
  gl.enableVertexAttribArray(loc.shade);
  gl.vertexAttribPointer(loc.shade, 1, gl.FLOAT, false, stride, 6 * 4);

  gl.drawArrays(gl.TRIANGLES, 0, map3d.vertexCount);
  map3d.needsDraw = false;
}

function map3dLoop() {
  if (map3d.disposed) return;
  map3dUpdateMovement();
  if (map3d.needsDraw) map3dDraw();
  map3d.frame = requestAnimationFrame(map3dLoop);
}

/* ------------------------------------------------------------------ load */

async function map3dLoad(data) {
  map3dDispose();
  if (!data.heightUrl || !data.blockUrl || !data.atlasUrl) return false;

  const stage = $("#map-stage");
  if (!stage) return false;

  const canvas = document.createElement("canvas");
  canvas.className = "map-canvas-3d";
  stage.appendChild(canvas);
  map3d.canvas = canvas;

  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false })
    || canvas.getContext("webgl", { antialias: true, alpha: false });
  if (!gl) {
    canvas.remove();
    map3d.canvas = null;
    console.error("map3d: WebGL is not available");
    return false;
  }
  map3d.gl = gl;
  map3d.gl2 = typeof gl.createVertexArray === "function";

  const program = map3dProgram(gl, map3d.gl2);
  if (!program) {
    canvas.remove();
    return false;
  }
  map3d.program = program;
  map3d.location = {
    pos: gl.getAttribLocation(program, "aPos"),
    uv: gl.getAttribLocation(program, "aUV"),
    tile: gl.getAttribLocation(program, "aTile"),
    shade: gl.getAttribLocation(program, "aShade"),
    viewProj: gl.getUniformLocation(program, "uViewProj"),
    atlas: gl.getUniformLocation(program, "uAtlas"),
    tiles: gl.getUniformLocation(program, "uTiles"),
  };

  let heights;
  let blocks;
  let atlas;
  try {
    const [heightData, blockData, atlasBlob] = await Promise.all([
      map3dFetchImage(data.heightUrl),
      map3dFetchImage(data.blockUrl),
      fetch(data.atlasUrl, { cache: "force-cache" }).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      }),
    ]);
    heights = heightData;
    blocks = blockData;
    atlas = await createImageBitmap(atlasBlob);
  } catch (err) {
    console.error("map3d: could not read the map files", err);
    if (map3d.canvas === canvas) map3dDispose();
    return false;
  }

  const model = map3dBuildGeometry(heights, blocks, data);
  if (!model.vertexCount) {
    map3dDispose();
    return false;
  }
  model.atlasBitmap = atlas;

  const vertices = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  gl.bufferData(gl.ARRAY_BUFFER, model.data, gl.STATIC_DRAW);

  map3d.model = model;
  map3d.buffers = {
    vertices,
    atlas: map3d.gl2
      ? map3dArrayTexture(gl, atlas)
      : map3dTexture(gl, atlas),
  };
  map3d.vertexCount = model.vertexCount;
  if (isVoxel) {
    const span = Math.max(map3d.fullWidth || 0, map3d.fullDepth || 0, 256);
    map3d.pos = [
      map3d.localCenter[0],
      (map3d.startY || 70) + 30,
      map3d.localCenter[1] + Math.min(160, span * 0.18),
    ];
    map3d.target = map3d.pos.slice();
    map3d.speed = 48;
  } else {
    map3d.dist = Math.max(model.width, model.depth) * 1.35;
    map3d.target = [
      model.width / 2,
      model.seaLevel,
      model.depth / 2,
    ];
    map3d.pos = [
      map3d.target[0],
      map3d.target[1] + map3d.dist * 0.5,
      map3d.target[2] + map3d.dist,
    ];
  }
  map3d.pitch = -0.45;
  map3d.yaw = Math.PI;
  map3d.ready = true;
  map3d.disposed = false;
  map3d.needsDraw = true;
  map3dCoords();
  map3dBind();
  if (!map3d.frame) map3d.frame = requestAnimationFrame(map3dLoop);
  return true;
}

/* --------------------------------------------------------------- controls */

function map3dClampDistance(value) {
  const model = map3d.model;
  const span = Math.max(model.width, model.depth);
  return Math.min(span * 3.2, Math.max(model.cell * 2.5, value));
}

function map3dResetCamera() {
  const model = map3d.model;
  if (!model) return;
  const cx = map3d.localCenter ? map3d.localCenter[0] : model.width / 2;
  const cz = map3d.localCenter ? map3d.localCenter[1] : model.depth / 2;
  const span = Math.max(map3d.fullWidth || model.width, map3d.fullDepth || model.depth, 256);
  map3d.yaw = Math.PI;
  map3d.pitch = -0.45;
  map3d.pos = [cx, (map3d.startY || 70) + 30, cz + Math.min(160, span * 0.18)];
  map3d.target = map3d.pos.slice();
  map3d.speed = 48;
  map3d.needsDraw = true;
  map3dCoords();
}

function map3dCoords() {
  const el = $("#map-coords");
  if (!el || !map3d.model) return;
  const x = Math.round(map3d.model.origin[0] + map3d.pos[0]);
  const z = Math.round(map3d.model.origin[1] + map3d.pos[2]);
  const y = Math.round(map3d.pos[1]);
  el.textContent = `X ${x} · Y ${y} · Z ${z}`;
}

function map3dBind() {
  const canvas = map3d.canvas;
  if (!canvas) return;
  const stage = $("#map-stage");

  // Wheel adjusts fly speed instead of a camera distance.
  canvas.addEventListener("wheel", (event) => {
    if (!map3d.ready) return;
    event.preventDefault();
    map3d.speed = Math.min(1200, Math.max(4, map3d.speed * Math.exp(-event.deltaY * 0.0012)));
    map3d.needsDraw = true;
  }, { passive: false });

  canvas.addEventListener("contextmenu", (event) => event.preventDefault());

  // Click to capture the mouse: then moving the mouse looks around freely,
  // like spectator mode. Escape releases it.
  const look = (dx, dy) => {
    map3d.yaw -= dx * 0.0028;
    map3d.pitch = Math.max(-1.55, Math.min(1.55, map3d.pitch - dy * 0.0028));
    map3d.needsDraw = true;
  };

  canvas.addEventListener("pointerdown", (event) => {
    if (!map3d.ready) return;
    event.preventDefault();
    if (canvas.requestPointerLock && !map3d.locked) {
      canvas.requestPointerLock();
    }
    canvas.setPointerCapture(event.pointerId);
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
    // Fallback when pointer lock is unavailable: drag to look around.
    look(event.clientX - pointer.x, event.clientY - pointer.y);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  });

  const release = (event) => {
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

/* --------------------------------------------------------- small mat4 kit */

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
