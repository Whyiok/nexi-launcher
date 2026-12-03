"use strict";

/* -------------------------------------------------- persistent UI cache */

/* Only cheap, small state is written to disk. Profile contents (mod lists,
   icons as data URLs) used to be persisted too and could grow the file into
   tens of megabytes, which is slow to parse and easy to corrupt on shutdown.
   Those are rebuilt from disk on demand and stay in memory for the session. */
const UI_CACHE_MAX_BYTES = 512 * 1024;

const uiCache = {
  skinState: null,
  profileContents: {},  // { slug: contents } — memory only
  homeState: null,
  loaded: false,
};

function trimSkinState(state) {
  if (!state || typeof state !== "object") return null;
  const copy = { ...state };
  // Skin textures are large data URLs; the account name is enough to reload.
  for (const key of ["texture", "skin", "cape", "dataUrl", "data_url"]) {
    if (typeof copy[key] === "string" && copy[key].length > 4096) {
      delete copy[key];
    }
  }
  return copy;
}

async function loadUICache() {
  const result = await call("load_ui_cache");
  if (!result || !result.ok || !result.cache) {
    uiCache.loaded = true;
    return false;
  }

  const cache = result.cache;
  if (cache.skinState) uiCache.skinState = cache.skinState;
  if (cache.homeState) uiCache.homeState = cache.homeState;
  uiCache.loaded = true;

  console.log(`[Cache] Loaded (age: ${result.age || 0}s)`);
  return true;
}

async function saveUICache() {
  const cache = {
    skinState: trimSkinState(uiCache.skinState),
    homeState: uiCache.homeState,
    timestamp: Date.now(),
  };
  let payload = "";
  try {
    payload = JSON.stringify(cache);
  } catch {
    return;
  }
  if (payload.length > UI_CACHE_MAX_BYTES) {
    // Drop the optional parts rather than writing a huge file.
    await call("save_ui_cache", { timestamp: cache.timestamp });
    return;
  }
  await call("save_ui_cache", cache);
}

/* Save cache when the window is about to close. */
window.addEventListener("beforeunload", () => {
  if (uiCache.loaded) saveUICache();
});

/* Auto-save cache every 60 seconds while running. */
setInterval(() => {
  if (uiCache.loaded) saveUICache();
}, 60000);
