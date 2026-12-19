"""Paths, directories and constants shared by every module."""

import os
import platform
import shutil
import sys
from pathlib import Path


APP_NAME = "NEXI Launcher"
LEGACY_DATA_DIR_NAME = "NexiLauncher"
DATA_DIR_NAME = "nexi-launcher"


def app_dir() -> Path:
    """Folder that holds the exe (frozen) or this script."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def portable_mode() -> bool:
    """Portable mode keeps data next to the exe (``portable.txt`` or env)."""
    if os.environ.get("NEXI_PORTABLE", "").lower() in ("1", "true", "yes", "on"):
        return True
    try:
        return (app_dir() / "portable.txt").is_file()
    except OSError:
        return False


def data_dir() -> Path:
    """Folder for everything the launcher itself writes.

    ``%APPDATA%\\nexi-launcher`` keeps the folder with the exe clean and still
    works when the exe is stored in a read-only location. Portable builds
    (a ``portable.txt`` next to the exe, or ``NEXI_PORTABLE=1``) keep their
    data in a ``data`` folder beside the executable instead.
    """
    if portable_mode():
        return app_dir() / "data"
    base = os.environ.get("APPDATA")
    if base:
        return Path(base) / DATA_DIR_NAME
    return Path.home() / f".{DATA_DIR_NAME}"


DATA_DIR = data_dir()


LOG_DIR = DATA_DIR / "logs"


LOG_FILE = LOG_DIR / "launcher.log"


SKINS_DIR = DATA_DIR / "skins"


BACKGROUNDS_DIR = DATA_DIR / "backgrounds"


# Artwork of Minecraft versions, downloaded when a profile is created and
# reused by later profiles of the same version.
BANNERS_DIR = DATA_DIR / "banners"


INSTANCES_DIR = DATA_DIR / "instances"


UI_CACHE_FILE = DATA_DIR / "ui_cache.json"

# The UI cache is a convenience, never the source of truth. Cap it so a long
# session cannot turn it into a multi-megabyte file that is slow to parse and
# easy to corrupt on shutdown.
UI_CACHE_MAX_BYTES = 6 * 1024 * 1024


def migrate_legacy_files():
    """Move data older versions kept next to the exe into ``DATA_DIR``."""
    # The roaming data folder used to be called ``NexiLauncher``; rename it
    # once so existing accounts, settings and builds are kept.
    if not portable_mode():
        base = os.environ.get("APPDATA")
        if base:
            old_data = Path(base) / LEGACY_DATA_DIR_NAME
            try:
                if old_data.is_dir() and not DATA_DIR.exists():
                    old_data.rename(DATA_DIR)
            except OSError:
                pass
    legacy = app_dir()
    try:
        if legacy.resolve() == DATA_DIR.resolve():
            return
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        names = ["settings.json", "skins"]
    except OSError:
        return
    for name in names:
        source = legacy / name
        target = DATA_DIR / name
        if not source.exists() or target.exists():
            continue
        try:
            shutil.move(str(source), str(target))
        except OSError:
            try:
                shutil.copy2(source, target)
            except OSError:
                pass
    old_logs = legacy / "logs"
    if old_logs.is_dir():
        try:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            for path in list(old_logs.iterdir()):
                if not path.is_file():
                    continue
                target = LOG_DIR / path.name
                if target.exists():
                    target = LOG_DIR / f"{path.name}.old"
                    counter = 1
                    while target.exists():
                        target = LOG_DIR / f"{path.name}.old{counter}"
                        counter += 1
                try:
                    shutil.move(str(path), str(target))
                except OSError:
                    pass
            old_logs.rmdir()
        except OSError:
            pass


def migrate_legacy_instances():
    """Move profiles that used to live inside the shared Minecraft folder."""
    legacy = MC / "instances"
    if not legacy.is_dir() or INSTANCES_DIR.exists():
        return
    try:
        INSTANCES_DIR.parent.mkdir(parents=True, exist_ok=True)
        legacy.rename(INSTANCES_DIR)
        return
    except OSError:
        pass
    # Same-volume rename can fail while the game still holds a file open; fall
    # back to a copy into a temporary folder so a partial copy is never used.
    tmp = INSTANCES_DIR.with_name(INSTANCES_DIR.name + ".tmp")
    try:
        if tmp.exists():
            shutil.rmtree(tmp)
        shutil.copytree(legacy, tmp)
        tmp.rename(INSTANCES_DIR)
    except OSError:
        try:
            shutil.rmtree(tmp)
        except OSError:
            pass


JAVA_OVERRIDE = ""


OS_NAME = {"Windows": "windows", "Linux": "linux", "Darwin": "osx"}.get(
    platform.system(), "linux"
)


ARCH = "x86" if platform.architecture()[0] == "32bit" else "x64"


def minecraft_dir() -> Path:
    if platform.system() == "Windows":
        base = os.environ.get("APPDATA")
        if base:
            return Path(base) / ".minecraft"
    if platform.system() == "Darwin":
        return Path.home() / "Library" / "Application Support" / "minecraft"
    return Path.home() / ".minecraft"


MC = minecraft_dir()


MODRINTH_API = "https://api.modrinth.com/v2"


USER_AGENT = "NexiLauncher/1.1 (local launcher, no account)"


LOADERS = ("any", "fabric", "forge", "neoforge", "quilt")


LOADER_LABELS = {"fabric": "Fabric", "quilt": "Quilt", "forge": "Forge",
                 "neoforge": "NeoForge"}


UI_LOADER_KEYS = {"Fabric": "fabric", "Quilt": "quilt", "Forge": "forge",
                  "NeoForge": "neoforge"}


MAX_LOG_BACKLOG = 200_000


# Nexi site used for account sign-in. The default is the LAN address of the
# site, so every launcher in the local network can sign in, not only the
# machine that hosts it. Kept editable in Settings → Accounts for a public
# domain.
NEXI_BASE_URL_DEFAULT = "http://192.168.0.32:5000"


# Addresses older builds saved as the default. They only work on the machine
# hosting the site, so they are treated as "not chosen" and replaced with
# ``NEXI_BASE_URL_DEFAULT``.
NEXI_BASE_URL_LEGACY = ("http://127.0.0.1:5000", "http://localhost:5000")
