"""Performance setup for a build: mod catalogue, compatibility and RAM.

The launcher does not bundle binaries, so "optimize" means: pick the usual
performance mods that have a file for this Minecraft version and loader, tune
a few presentation options, and apply Aikar's flags with a sensible heap.

``resolve_mods`` asks Modrinth once per (version, loader) and caches the
answer, so opening the review card again does not hammer the catalogue.
"""

import time
import urllib.error
from concurrent.futures import ThreadPoolExecutor

from .modrinth import mod_versions, primary_file

try:  # Rust ports live in nexi_native.pyd; the Python code below is the fallback.
    from . import nexi_native as _native
except ImportError:  # pragma: no cover - extension not built
    _native = None


def _native_call(name, *args):
    """Call a Rust helper, returning None when it is unavailable or fails."""
    if _native is None:
        return None
    func = getattr(_native, name, None)
    if func is None:
        return None
    try:
        return func(*args)
    except Exception:  # noqa: BLE001 - fall back to the Python implementation
        return None

# A mod is offered only when its real Modrinth page has a file for the
# profile's version and loader; everything else is reported as skipped.
CATALOG = (
    {
        "slug": "sodium",
        "title": "Sodium",
        "loaders": ("fabric", "neoforge"),
        "group": "renderer",
        "why": "Modern renderer with far higher FPS and fewer stutters.",
    },
    {
        "slug": "lithium",
        "title": "Lithium",
        "loaders": ("fabric", "neoforge"),
        "why": "Optimizes the game and server tick loop.",
    },
    {
        "slug": "ferrite-core",
        "title": "FerriteCore",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Cuts the memory used by block and item models.",
    },
    {
        "slug": "krypton",
        "title": "Krypton",
        "loaders": ("fabric",),
        "why": "Improves the network stack for smoother multiplayer.",
    },
    {
        "slug": "c2me-fabric",
        "title": "C2ME",
        "loaders": ("fabric",),
        "why": "Speeds up chunk loading and generation on multiple threads.",
    },
    {
        "slug": "dynamic-fps",
        "title": "Dynamic FPS",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Lowers FPS while the window is in the background.",
    },
    {
        "slug": "entityculling",
        "title": "Entity Culling",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Skips rendering entities hidden behind blocks.",
    },
    {
        "slug": "immediatelyfast",
        "title": "ImmediatelyFast",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Batches HUD and text rendering.",
    },
    {
        "slug": "badoptimizations",
        "title": "BadOptimizations",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Small fixes across rendering and game logic.",
    },
    {
        "slug": "modernfix",
        "title": "ModernFix",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Faster startup and lower memory use, especially on Forge.",
    },
    {
        "slug": "memoryleakfix",
        "title": "MemoryLeakFix",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Patches known memory leaks in the game.",
    },
    {
        "slug": "saturn",
        "title": "Saturn",
        "loaders": ("fabric", "forge", "neoforge"),
        "why": "Reduces memory use and tick overhead.",
    },
    {
        "slug": "canary",
        "title": "Canary",
        "loaders": ("forge", "neoforge"),
        "why": "Performance patches for Forge and NeoForge.",
    },
    {
        "slug": "embeddium",
        "title": "Embeddium",
        "loaders": ("forge", "neoforge"),
        "group": "renderer",
        "why": "Sodium-style renderer for Forge and NeoForge.",
    },
)

# Modrinth knows each loader separately; Quilt runs the Fabric catalogue.
LOOKUP_LOADER = {"fabric": "fabric", "quilt": "fabric",
                 "forge": "forge", "neoforge": "neoforge"}

CACHE_TTL = 600.0
_CACHE = {}


def optimized_ram(mod_count, total_gb, ram_min=1, ram_max=16):
    """A comfortable heap for an optimized build.

    Three gigabytes cover the game and the renderer, every 40 mods add one
    more (up to eight), and the result never exceeds half of the physical
    memory so Windows keeps room to breathe.
    """
    result = _native_call("misc_optimizer_optimized_ram", str(mod_count),
                          str(total_gb if total_gb is not None else "0"),
                          int(ram_min), int(ram_max))
    if result is not None:
        return int(result)
    try:
        mods = max(0, int(mod_count))
    except (TypeError, ValueError):
        mods = 0
    ram = 3 + min(5, mods // 40)
    try:
        total = float(total_gb or 0)
    except (TypeError, ValueError):
        total = 0.0
    if total:
        ram = min(ram, max(2, int(total // 2)))
    return max(int(ram_min), min(int(ram_max), int(ram)))


def _cached(key):
    entry = _CACHE.get(key)
    if not entry:
        return None
    stamp, resolved, skipped = entry
    if time.time() - stamp > CACHE_TTL:
        return None
    return resolved, skipped


def _resolve_entry(entry, game, loader):
    """(resolved, skipped, network_error) for one catalogue entry."""
    title = entry["title"]
    # The version endpoint accepts the slug, so one request per mod is enough
    # for the review card; the catalogue already has the display name.
    try:
        versions = mod_versions(entry["slug"], game, loader, timeout=8)
    except urllib.error.HTTPError as exc:
        reason = ("This mod is no longer on Modrinth."
                  if exc.code == 404 else f"Modrinth answered HTTP {exc.code}.")
        return None, {"slug": entry["slug"], "title": title,
                      "reason": reason}, False
    except Exception as exc:
        return None, {"slug": entry["slug"], "title": title,
                      "reason": f"Could not reach Modrinth ({exc})."}, True
    file = primary_file(versions[0]) if versions else None
    if not versions or not file:
        return None, {
            "slug": entry["slug"], "title": title,
            "reason": (f"No file for Minecraft {game} "
                       f"({loader}) on Modrinth."),
        }, False
    version = versions[0]
    project_id = str(version.get("project_id") or "")
    if not project_id:
        return None, {"slug": entry["slug"], "title": title,
                      "reason": "Modrinth returned no project id."}, False
    return {
        "project_id": project_id,
        "slug": entry["slug"],
        "title": title,
        "why": entry["why"],
        "version_id": str(version.get("id") or ""),
        "version": str(version.get("version_number")
                       or version.get("name") or ""),
        "filename": str(file.get("filename") or ""),
        "size": int(file.get("size") or 0),
    }, None, False


def resolve_mods(game, family):
    """(resolved, skipped) performance mods for a Minecraft version/loader.

    ``resolved`` items carry the project id, the newest compatible file and
    the reason it helps. ``skipped`` items explain why a catalogue entry is
    not offered (no file for this version, catalogue unreachable, …).
    """
    family = str(family or "any").lower()
    game = str(game or "")
    key = (game, family)
    cached = _cached(key)
    if cached is not None:
        return cached
    loader = LOOKUP_LOADER.get(family, family)
    entries = [entry for entry in CATALOG if family in entry["loaders"]]
    resolved = []
    skipped = []
    network_error = False
    # The catalogue allows a handful of quick lookups at a time, so opening
    # the review card does not take ten seconds on a slow connection.
    with ThreadPoolExecutor(max_workers=10) as pool:
        results = list(pool.map(
            lambda entry: _resolve_entry(entry, game, loader), entries))
    chosen_groups = set()
    for entry, (item, skip, failed) in zip(entries, results):
        if item is not None:
            group = entry.get("group")
            if group and group in chosen_groups:
                skipped.append({
                    "slug": entry["slug"], "title": entry["title"],
                    "reason": ("Another renderer from this list fits the "
                               "build better."),
                })
            else:
                if group:
                    chosen_groups.add(group)
                resolved.append(item)
        if skip is not None:
            skipped.append(skip)
        network_error = network_error or failed
    if not (network_error and not resolved):
        _CACHE[key] = (time.time(), resolved, skipped)
    return resolved, skipped
