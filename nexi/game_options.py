"""Per-profile Minecraft options.txt defaults.

The launcher keeps a small set of presentation/gameplay values per profile
and can write them into the profile's ``minecraft/options.txt`` before launch.
Only the keys listed below are touched — anything else the player changed
inside the game (controls, sound, packs, …) is left exactly as it is.
"""

from pathlib import Path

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
