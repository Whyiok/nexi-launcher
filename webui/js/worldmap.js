"use strict";

/* --------------------------------------------------------------- world map */

/* The panel prefers BlueMap: its CLI renders the save with real LOD and its
   own free-flight web app is embedded in an iframe. When the renderer cannot
   be installed (no Java, no network) the launcher's small voxel view below is
   used instead. */

const MAP_HINT = "Click to look · WASD to fly · Space/Shift up-down · Wheel — speed";
const MAP_HINT_BLUEMAP = "BlueMap · WASD to fly · Space/Shift up/down · Wheel to change speed · H for help";

function mapSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapOpenBlueMap(seq, slug, world, name) {
  const frame = $("#map-frame");
  const hint = $("#map-hint");
  if (!frame || typeof call !== "function") return false;
  let state = null;
  try {
    state = await call("bluemap_open", slug, world);
  } catch (err) {
    console.warn("worldmap: bluemap_open failed", err);
    return false;
  }
  const deadline = Date.now() + 20 * 60 * 1000;
  while (mapView.open && seq === mapView.request && Date.now() < deadline) {
    if (state && state.ok === false) return false;
    if (state && state.state === "ready" && state.url) {
      if (frame.getAttribute("src") !== state.url) frame.src = state.url;
      frame.hidden = false;
      mapView.mode = "bluemap";
      mapSetState("");
      /* Tiles appear as BlueMap renders them; the footer follows the progress
         so the first minutes do not look like a broken map. */
      const watch = async () => {
        while (mapView.open && seq === mapView.request) {
          const message = state && state.message;
          if (hint) {
            hint.textContent = message
              ? `${message} · you can already fly around`
              : MAP_HINT_BLUEMAP;
          }
          if (!message) return;
          await mapSleep(5000);
          try {
            state = await call("bluemap_status");
          } catch (err) {
            /* A busy renderer can drop one poll; keep the hint truthful. */
            await mapSleep(5000);
          }
        }
      };
      watch();
      return true;
    }
    if (state && state.state === "error") return false;
    mapSetState((state && state.message) || "Preparing BlueMap…");
    await mapSleep(1200);
    try {
      state = await call("bluemap_status");
    } catch (err) {
      return false;
    }
  }
  return false;
}

/* A save is rendered as a top-down relief PNG by nexi/worldmap.py; this panel
   is the interactive part: drag to move, wheel (or the buttons) to zoom, with
   the block coordinates of the cursor shown in the footer. */

const mapView = {
  open: false,
  slug: "",
  world: "",
  name: "",
  request: 0,
  url: "",
  step: 1,
  origin: [0, 0],
  pixels: [0, 0],
  scale: 1,
  min: 0.2,
  max: 24,
  x: 0,
  y: 0,
  fit: 1,
  drag: null,
};

function mapEls() {
  return {
    viewer: $("#world-map"),
    stage: $("#map-stage"),
    image: $("#map-image"),
    state: $("#map-state"),
    stateText: $("#map-state-text"),
    title: $("#world-map-title"),
    meta: $("#world-map-meta"),
    coords: $("#map-coords"),
  };
}

function mapApply() {
  const { image } = mapEls();
  if (!image) return;
  image.style.transform =
    `translate3d(${mapView.x}px, ${mapView.y}px, 0) scale(${mapView.scale})`;
}

function mapClampScale(value) {
  return Math.min(mapView.max, Math.max(mapView.min, value));
}

/* Zoom so the point under (px, py) — in stage CSS pixels — stays put. */
function mapZoomAt(px, py, factor) {
  const next = mapClampScale(mapView.scale * factor);
  if (next === mapView.scale) return;
  const ratio = next / mapView.scale;
  mapView.x = px - (px - mapView.x) * ratio;
  mapView.y = py - (py - mapView.y) * ratio;
  mapView.scale = next;
  mapApply();
}

function mapFit() {
  const { stage } = mapEls();
  const width = mapView.pixels[0];
  const height = mapView.pixels[1];
  if (!stage || !width || !height) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const fit = Math.min(rect.width / width, rect.height / height) * 0.96;
  mapView.fit = Math.max(0.02, fit);
  mapView.min = mapView.fit * 0.55;
  mapView.max = mapView.fit * 18;
  mapView.scale = mapView.fit;
  mapView.x = (rect.width - width * mapView.scale) / 2;
  mapView.y = (rect.height - height * mapView.scale) / 2;
  mapApply();
  mapUpdateCoords(rect.width / 2, rect.height / 2);
}

function mapUpdateCoords(px, py) {
  const { coords } = mapEls();
  if (!coords) return;
  const width = mapView.pixels[0];
  const height = mapView.pixels[1];
  if (!width || !height || !mapView.scale) {
    coords.textContent = "";
    return;
  }
  const imageX = (px - mapView.x) / mapView.scale;
  const imageY = (py - mapView.y) / mapView.scale;
  if (imageX < 0 || imageY < 0 || imageX > width || imageY > height) {
    coords.textContent = "";
    return;
  }
  const blockX = Math.round(mapView.origin[0] + imageX * mapView.step);
  const blockZ = Math.round(mapView.origin[1] + imageY * mapView.step);
  coords.textContent = `X ${blockX} · Z ${blockZ}`;
}

function mapSetState(text, error) {
  const { state, stateText } = mapEls();
  if (!state || !stateText) return;
  if (!text) {
    state.hidden = true;
    return;
  }
  state.hidden = false;
  state.classList.toggle("is-error", !!error);
  stateText.textContent = text;
}

async function openWorldMap(slug, world, name, profileName) {
  if (!slug || !world) return;
  const els = mapEls();
  if (!els.viewer) return;
  mapView.open = true;
  mapView.slug = slug;
  mapView.world = world;
  mapView.name = name || world;
  mapView.url = "";
  mapView.mode = "";
  mapView.pixels = [0, 0];
  mapView.step = 1;
  mapView.origin = [0, 0];
  els.title.textContent = mapView.name;
  els.meta.textContent = profileName ? `in ${profileName}` : "";
  els.coords.textContent = "";
  els.image.hidden = true;
  els.image.removeAttribute("src");
  const frame = $("#map-frame");
  if (frame) {
    frame.hidden = true;
    frame.removeAttribute("src");
  }
  const hint = $("#map-hint");
  if (hint) hint.textContent = MAP_HINT;
  if (typeof map3dDispose === "function") map3dDispose();
  mapSetState("Preparing the 3D map…");
  els.viewer.classList.remove("hidden");

  const seq = ++mapView.request;

  // BlueMap first: real renders, real LOD, its own free-flight camera.
  const blue = await mapOpenBlueMap(seq, slug, world, mapView.name);
  if (!mapView.open || seq !== mapView.request) return;
  if (blue) {
    mapSetState("");
    return;
  }
  mapSetState("Reading the world…");

  let result = null;
  try {
    result = await call("world_map", slug, world);
    console.log("worldmap: API result:", result);
  } catch (err) {
    console.error("worldmap: API error:", err);
    result = { ok: false, error: "Could not read this world." };
  }
  if (!mapView.open || seq !== mapView.request) return;
  if (!result || !result.ok) {
    mapSetState((result && result.error) || "Could not read this world.", true);
    return;
  }
  
  // Real-time 3D: WebGL mesh built from the height and block maps.
  mapView.mode = "3d";
  mapView.origin = Array.isArray(result.origin) ? result.origin : [0, 0];
  mapView.pixels = Array.isArray(result.pixels) ? result.pixels : [0, 0];
  mapView.step = Number(result.step) || 1;
  const chunks = Number(result.chunks);
  const size = Array.isArray(result.blocks)
    ? `${result.blocks[0]}×${result.blocks[1]} blocks` : "";
  els.meta.textContent = [profileName ? `in ${profileName}` : "", size,
    chunks > 0 ? `${chunks} chunks` : ""].filter(Boolean).join(" · ");
  mapUpdateCoords(0, 0);

  mapSetState("Building the 3D view…");
  let shown = false;
  if (typeof map3dLoad === "function") {
    try {
      console.log("worldmap: calling map3dLoad with mode:", result.mode);
      shown = await map3dLoad(result);
      console.log("worldmap: map3dLoad returned:", shown);
    } catch (err) {
      console.error("worldmap: map3dLoad error:", err);
      shown = false;
    }
  }
  if (!mapView.open || seq !== mapView.request) return;
  if (shown) {
    mapSetState("");
    return;
  }

  // No WebGL: fall back to the isometric picture of the same world.
  mapView.mode = "isometric";
  mapView.url = result.isoUrl || "";
  if (!mapView.url) {
    mapSetState("3D view needs WebGL, which is turned off here.", true);
    return;
  }
  els.image.src = mapView.url;
}

function closeWorldMap() {
  const els = mapEls();
  if (!els.viewer) return;
  mapView.open = false;
  mapView.request += 1;
  if (typeof map3dDispose === "function") map3dDispose();
  const frame = $("#map-frame");
  if (frame) {
    frame.hidden = true;
    frame.removeAttribute("src");
  }
  els.viewer.classList.add("hidden");
  els.image.removeAttribute("src");
  els.image.hidden = true;
  mapSetState("");
}

function bindWorldMap() {
  const els = mapEls();
  if (!els.viewer) return;
  els.viewer.querySelectorAll("[data-map-close]").forEach((node) => {
    node.addEventListener("click", closeWorldMap);
  });
  $("#btn-map-close").addEventListener("click", closeWorldMap);
  const in3d = () => mapView.mode === "3d"
    && typeof map3d !== "undefined" && map3d.ready;
  $("#btn-map-zoom-in").addEventListener("click", () => {
    if (in3d()) {
      map3d.speed = Math.min(1200, map3d.speed * 1.35);
      map3d.needsDraw = true;
      return;
    }
    const rect = els.stage.getBoundingClientRect();
    mapZoomAt(rect.width / 2, rect.height / 2, 1.35);
  });
  $("#btn-map-zoom-out").addEventListener("click", () => {
    if (in3d()) {
      map3d.speed = Math.max(4, map3d.speed / 1.35);
      map3d.needsDraw = true;
      return;
    }
    const rect = els.stage.getBoundingClientRect();
    mapZoomAt(rect.width / 2, rect.height / 2, 1 / 1.35);
  });
  $("#btn-map-zoom-reset").addEventListener("click", () => {
    if (in3d()) {
      map3dResetCamera();
      return;
    }
    mapFit();
  });

  els.image.addEventListener("load", () => {
    if (!mapView.open) return;
    els.image.hidden = false;
    if (!mapView.pixels[0]) {
      mapView.pixels = [els.image.naturalWidth, els.image.naturalHeight];
    }
    mapSetState("");
    mapFit();
  });
  els.image.addEventListener("error", () => {
    mapSetState("The map image could not be loaded.", true);
  });

  els.stage.addEventListener("wheel", (event) => {
    if (!mapView.url) return;
    event.preventDefault();
    const rect = els.stage.getBoundingClientRect();
    const factor = Math.exp(-event.deltaY * 0.0016);
    mapZoomAt(event.clientX - rect.left, event.clientY - rect.top, factor);
    mapUpdateCoords(event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });

  els.stage.addEventListener("pointerdown", (event) => {
    if (!mapView.url || event.button !== 0) return;
    const rect = els.stage.getBoundingClientRect();
    mapView.drag = {
      id: event.pointerId,
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      startX: mapView.x,
      startY: mapView.y,
    };
    els.stage.classList.add("is-panning");
    els.stage.setPointerCapture(event.pointerId);
  });
  els.stage.addEventListener("pointermove", (event) => {
    const rect = els.stage.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    if (mapView.drag && mapView.drag.id === event.pointerId) {
      mapView.x = mapView.drag.startX + (px - mapView.drag.x);
      mapView.y = mapView.drag.startY + (py - mapView.drag.y);
      mapApply();
    }
    mapUpdateCoords(px, py);
  });
  const endDrag = (event) => {
    if (!mapView.drag || mapView.drag.id !== event.pointerId) return;
    mapView.drag = null;
    els.stage.classList.remove("is-panning");
  };
  els.stage.addEventListener("pointerup", endDrag);
  els.stage.addEventListener("pointercancel", endDrag);

  els.stage.addEventListener("dblclick", (event) => {
    if (!mapView.url) return;
    const rect = els.stage.getBoundingClientRect();
    mapZoomAt(event.clientX - rect.left, event.clientY - rect.top, 1.8);
  });

  document.addEventListener("keydown", (event) => {
    if (!mapView.open || event.key !== "Escape") return;
    event.preventDefault();
    closeWorldMap();
  });

  window.addEventListener("resize", () => {
    if (mapView.open && mapView.url) mapFit();
  });

  $("#home-worlds").addEventListener("click", (event) => {
    const button = event.target.closest(".home-world-map");
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    openWorldMap(button.dataset.slug, button.dataset.world,
      button.dataset.name, button.dataset.profile);
  });
}

bindWorldMap();
