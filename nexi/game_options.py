"""Per-profile Minecraft options.txt defaults.

The launcher keeps a small set of presentation/gameplay values per profile
and can write them into the profile's ``minecraft/options.txt`` before launch.
Only the keys listed below are touched — anything else the player changed
inside the game (controls, sound, packs, …) is left exactly as it is.
"""

from pathlib import Path
try:  # Rust ports live in nexi_native.pyd; the Python code below is the fallback.
    import json as _json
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



# Launcher-facing value -> options.txt key. Values are in the units the UI
# shows (degrees, percent, chunks, …), not raw options.txt numbers.
DEFAULTS = {
    "gui_scale": 0,        # 0 = auto, 1–4 = fixed scale
    "fov": 70,             # degrees, vanilla default
    "render_distance": 12,  # chunks
    "brightness": 50,      # percent 0–100
    "particles": 0,        # 0 = all, 1 = decreased, 2 = minimal
    "fps_limit": 260,      # 260 = unlimited
    "mouse_sensitivity": 100,  # percent; Minecraft stores 0.0–1.0
    "language": "en_us",    # Minecraft's default English locale
    "apply_on_launch": True, # preserve existing launch behaviour by default
}

LANGUAGES = ("en_us", "ru_ru")

LIMITS = {
    "gui_scale": (0, 4),
    "fov": (30, 110),
    "render_distance": (2, 32),
    "brightness": (0, 100),
    "particles": (0, 2),
    "fps_limit": (1, 260),
    "mouse_sensitivity": (0, 200),
}


def normalize_defaults(values) -> dict:
    """Known keys only, integers clamped to the UI ranges."""
    result = _native_call("extras_game_options_normalize",
                          _json.dumps(values if isinstance(values, dict) else {}))
    if result is not None:
        return _json.loads(result)
    data = dict(DEFAULTS)
    if isinstance(values, dict):
        data["apply_on_launch"] = values.get("apply_on_launch") is not False
        language = str(values.get("language", data["language"]) or "en_us").lower()
        data["language"] = language if language in LANGUAGES else "en_us"
        for key, (low, high) in LIMITS.items():
            try:
                number = int(float(values.get(key, data[key])))
            except (TypeError, ValueError):
                continue
            data[key] = max(low, min(high, number))
    return data


def options_for(values) -> dict:
    """options.txt entries that represent the launcher defaults."""
    result = _native_call("extras_game_options_for",
                          _json.dumps(values if isinstance(values, dict) else {}))
    if result is not None:
        return _json.loads(result)
    data = normalize_defaults(values)
    options = {
        "guiScale": str(data["gui_scale"]),
        # options.txt stores FOV as (degrees - 70) / 40.
        "fov": f"{(data['fov'] - 70) / 40:.2f}",
        "renderDistance": str(data["render_distance"]),
        "gamma": f"{data['brightness'] / 100:.2f}",
        "particles": str(data["particles"]),
        "maxFps": str(data["fps_limit"]),
        # Minecraft maps the 0–200% slider to its stored 0.0–1.0 range.
        "mouseSensitivity": f"{data['mouse_sensitivity'] / 200:.3f}",
    }
    options["lang"] = data["language"]
    return options


def read_game_options(game_dir) -> dict:
    """Current UI-facing values from options.txt (only the known keys).

    Missing or malformed lines are simply left out, so callers can fall back
    to the stored launcher defaults.
    """
    path = Path(game_dir) / "options.txt"
    try:
        raw = path.read_text(encoding="utf-8-sig",
                             errors="replace").splitlines()
    except OSError:
        return {}
    result = _native_call("extras_game_options_read_text", "\n".join(raw))
    if result is not None:
        return _json.loads(result)
    stored = {}
    for line in raw:
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        stored[key.strip()] = value.strip()
    data = {}

    def number(key):
        try:
            return int(float(stored[key]))
        except (KeyError, TypeError, ValueError):
            return None

    render = number("renderDistance")
    if render is not None:
        data["render_distance"] = max(2, min(32, render))
    particles = number("particles")
    if particles is not None:
        data["particles"] = max(0, min(2, particles))
    fps = number("maxFps")
    if fps is None:
        fps = number("fpsLimit")
    if fps is not None:
        data["fps_limit"] = max(1, min(260, fps))
    return data


def write_game_options(game_dir, values) -> dict:
    """Merge the defaults into options.txt, preserving every other key."""
    path = Path(game_dir) / "options.txt"
    data = normalize_defaults(values)
    updates = options_for(data)
    try:
        raw = path.read_text(encoding="utf-8-sig",
                             errors="replace").splitlines()
    except OSError:
        raw = []
    result = _native_call("extras_game_options_merge_text", "\n".join(raw),
                          _json.dumps(data))
    if result is not None:
        text, updates_json = result
        path.parent.mkdir(parents=True, exist_ok=True)
        part = path.with_name(path.name + ".tmp")
        part.write_text(text, encoding="utf-8")
        part.replace(path)
        return _json.loads(updates_json)

    keys = {line.split(":", 1)[0] for line in raw if ":" in line}
    # Versions before 1.16 call the frame cap fpsLimit instead of maxFps.
    if "fpsLimit" in keys:
        updates["fpsLimit"] = str(data["fps_limit"])

    lines = []
    seen = set()
    for line in raw:
        key = line.split(":", 1)[0] if ":" in line else ""
        if key in updates and key not in seen:
            lines.append(f"{key}:{updates[key]}")
            seen.add(key)
        else:
            lines.append(line)
    for key, value in updates.items():
        if key not in seen:
            lines.append(f"{key}:{value}")

    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(path.name + ".tmp")
    part.write_text("\n".join(lines) + ("\n" if lines else ""),
                    encoding="utf-8")
    part.replace(path)
    return updates
