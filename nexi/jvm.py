"""JVM presets and memory guidance for a game profile.

The launcher always passes ``-Xmx``/``-Xms`` itself, so the presets here only
contain the extra flags that shape the garbage collector and JIT.
"""

# Aikar's flags — the de-facto G1GC setup for modded Minecraft. ``-Xms`` and
# ``-Xmx`` are intentionally left out because the launcher already adds them.
AIKAR_FLAGS = [
    "-XX:+UseG1GC",
    "-XX:+ParallelRefProcEnabled",
    "-XX:MaxGCPauseMillis=200",
    "-XX:+UnlockExperimentalVMOptions",
    "-XX:+DisableExplicitGC",
    "-XX:+AlwaysPreTouch",
    "-XX:G1NewSizePercent=30",
    "-XX:G1MaxNewSizePercent=40",
    "-XX:G1HeapRegionSize=8M",
    "-XX:G1ReservePercent=20",
    "-XX:G1HeapWastePercent=5",
    "-XX:G1MixedGCCountTarget=4",
    "-XX:InitiatingHeapOccupancyPercent=15",
    "-XX:G1MixedGCLiveThresholdPercent=90",
    "-XX:G1RSetUpdatingPauseTimePercent=5",
    "-XX:SurvivorRatio=32",
    "-XX:+PerfDisableSharedMem",
    "-XX:MaxTenuringThreshold=1",
]

G1_FLAGS = [
    "-XX:+UseG1GC",
    "-XX:+ParallelRefProcEnabled",
    "-XX:MaxGCPauseMillis=50",
    "-XX:+DisableExplicitGC",
]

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


JVM_PRESETS = {
    "aikar": {
        "label": "Aikar's flags",
        "hint": "The usual G1GC tuning for modded Minecraft — good for most "
                "builds with 50 or more mods.",
        "args": AIKAR_FLAGS,
    },
    "g1": {
        "label": "G1GC (light)",
        "hint": "A short G1GC setup for vanilla and lightly modded builds.",
        "args": G1_FLAGS,
    },
    "none": {
        "label": "Launcher default",
        "hint": "No extra JVM flags; the launcher only passes the memory "
                "limits.",
        "args": [],
    },
}


def preset_args(name):
    """Extra JVM arguments for a preset id (``[]`` for the default)."""
    result = _native_call("misc_jvm_preset_args", str(name or ""))
    if result is not None:
        return list(result)
    preset = JVM_PRESETS.get(str(name or "").lower())
    return list(preset["args"]) if preset else []


def preset_label(name):
    result = _native_call("misc_jvm_preset_label", str(name or ""))
    if result is not None:
        return result
    preset = JVM_PRESETS.get(str(name or "").lower())
    return preset["label"] if preset else "Custom"


def preset_id_for(args):
    """The preset id whose flags match ``args``, or ``""`` for a custom list."""
    stored = [str(item) for item in (args or [])]
    result = _native_call("misc_jvm_preset_id_for", stored)
    if result is not None:
        return result
    for name, preset in JVM_PRESETS.items():
        if stored == preset["args"]:
            return name
    return ""


def recommended_ram(mod_count, total_gb, ram_min=1, ram_max=16):
    """A sensible heap size for a machine with ``total_gb`` and N mods.

    Vanilla runs in 2 GB, every 50 mods add one more (up to 8 GB), and the
    result never exceeds half of the physical memory.
    """
    result = _native_call("misc_jvm_recommended_ram", str(mod_count),
                          str(total_gb if total_gb is not None else "0"),
                          int(ram_min), int(ram_max))
    if result is not None:
        return int(result)
    try:
        mods = max(0, int(mod_count))
    except (TypeError, ValueError):
        mods = 0
    try:
        total = float(total_gb or 0)
    except (TypeError, ValueError):
        total = 0.0
    ram = 2 + min(6, mods // 50)
    if total:
        ram = min(ram, max(2, int(total // 2)))
    ram = max(int(ram_min), min(int(ram_max), int(ram)))
    return ram
