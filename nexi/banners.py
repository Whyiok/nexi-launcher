"""Default banner artwork for a freshly created profile.

Mojang publishes the artwork of every Java Edition release and snapshot in the
patch notes of the official launcher (``launchercontent.mojang.com``). The
first screenshot of a patch note is a wide 1280x720 view of the version, which
is the best fit for the profile header; the square header art is used when a
note has no screenshots. The Minecraft Wiki's version page image is the
fallback for versions the patch notes do not cover (very old builds, some
snapshots), and it is also preferred over the square art because it is wide.

Downloads are cached in the launcher's data folder (``banners`` next to the
settings) so creating a second profile of the same version does not hit the
network again. The public function never raises: a missing network or an
unknown version simply leaves the profile without a banner.
"""

from __future__ import annotations

import html
import json
import re
import threading
import time
from pathlib import Path
from urllib.parse import urlencode, urljoin, urlparse

from .config import BANNERS_DIR
from .net import http_get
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



    func = getattr(_native, name, None)
    if func is None:
        return None
    try:
        return func(*args)
    except Exception:  # noqa: BLE001 - fall back to the Python implementation
        return None

PATCH_NOTES_URL = "https://launchercontent.mojang.com/v2/javaPatchNotes.json"

CONTENT_BASE = "https://launchercontent.mojang.com/v2/"

WIKI_API = "https://minecraft.wiki/api.php"

TIMEOUT = 12

MAX_BYTES = 12 * 1024 * 1024

IMAGE_SUFFIXES = (".jpg", ".png", ".webp", ".gif")

_IMAGE_SRC = re.compile(r"<img[^>]+src=[\"']?([^\"'\s>]+)", re.I)

_PRE_RELEASE = re.compile(r"^(.*)-pre(\d+)$", re.I)

_RELEASE_CANDIDATE = re.compile(r"^(.*)-rc(\d+)$", re.I)

_UNSAFE = re.compile(r"[^0-9A-Za-z._-]+")

_notes = None

_notes_lock = threading.Lock()

_NOTES_RETRY_SECONDS = 300.0

_notes_failed_at = 0.0

# Artwork is a nice-to-have. When the lookups fail (offline machine, blocked
# host) profile creation must not wait for the timeouts again and again.
_RETRY_SECONDS = 120.0

_retry_after = 0.0


def _get_json(url):
    return json.loads(http_get(url, timeout=TIMEOUT).decode("utf-8", "replace"))


def _note_entries():
    """Mojang's patch-note list, or an empty list when it is unavailable."""
    global _notes, _notes_failed_at
    with _notes_lock:
        if _notes is None:
            if time.monotonic() < _notes_failed_at:
                return []
            try:
                data = _get_json(PATCH_NOTES_URL)
            except Exception:  # noqa: BLE001 - artwork is optional
                _notes_failed_at = time.monotonic() + _NOTES_RETRY_SECONDS
                return []
            entries = data.get("entries") if isinstance(data, dict) else None
            _notes = ([item for item in entries if isinstance(item, dict)]
                      if isinstance(entries, list) else [])
        return _notes


def _suffix(url):
    result = _native_call("misc_banners_suffix", str(url))
    if result is not None:
        return result
    suffix = Path(urlparse(str(url)).path).suffix.lower()
    if suffix == ".jpeg":
        return ".jpg"
    return suffix if suffix in IMAGE_SUFFIXES else ""


def _safe_name(version):
    result = _native_call("misc_banners_safe_name", str(version or ""))
    if result is not None:
        return result
    name = _UNSAFE.sub("_", str(version or "")).strip("._")
    return name[:64] or "minecraft"


def cached_banner(version):
    """The downloaded banner for *version*, if a previous run saved one."""
    base = _safe_name(version)
    for suffix in IMAGE_SUFFIXES:
        path = Path(BANNERS_DIR) / f"{base}{suffix}"
        try:
            if path.is_file() and path.stat().st_size > 0:
                return path
        except OSError:
            continue
    return None


def _note_urls(version):
    """(wide screenshot, square header art) published for *version*."""
    entries = _note_entries() or []
    wanted = str(version).strip().lower()
    entry = next((item for item in entries
                  if str(item.get("version") or "").strip().lower() == wanted),
                 None)
    if entry is None:
        return "", ""
    wide = ""
    content = str(entry.get("contentPath") or "")
    if content:
        try:
            note = _get_json(urljoin(CONTENT_BASE, content))
        except Exception:  # noqa: BLE001 - fall back to the header art
            note = {}
        body = str((note or {}).get("body") or "")
        for match in _IMAGE_SRC.finditer(body):
            url = urljoin(CONTENT_BASE, html.unescape(match.group(1)))
            if _suffix(url):
                wide = url
                break
    header = ""
    image = entry.get("image")
    if isinstance(image, dict) and image.get("url"):
        header = urljoin(CONTENT_BASE, str(image["url"]))
    return wide, header


def _wiki_title(version):
    result = _native_call("misc_banners_wiki_title", str(version))
    if result is not None:
        return result
    text = str(version).strip()
    match = _PRE_RELEASE.match(text)
    if match:
        return f"Java Edition {match.group(1)} Pre-Release {match.group(2)}"
    match = _RELEASE_CANDIDATE.match(text)
    if match:
        return f"Java Edition {match.group(1)} Release Candidate {match.group(2)}"
    return f"Java Edition {text}"


def _wiki_url(version):
    """The Minecraft Wiki's version screenshot, or an empty string."""
    query = urlencode({
        "action": "query", "titles": _wiki_title(version),
        "prop": "pageimages", "pithumbsize": "1600",
        "format": "json", "formatversion": "2", "redirects": "1",
    })
    try:
        data = _get_json(f"{WIKI_API}?{query}")
    except Exception:  # noqa: BLE001 - the wiki is only a fallback
        return ""
    query_data = data.get("query") if isinstance(data, dict) else None
    pages = query_data.get("pages") if isinstance(query_data, dict) else None
    for page in pages if isinstance(pages, list) else []:
        thumb = page.get("thumbnail") if isinstance(page, dict) else None
        source = str((thumb or {}).get("source") or "")
        if source:
            return source
    return ""


def _candidates(version):
    """Artwork URLs, best first. The wiki wins over Mojang's square art."""
    wide, header = _note_urls(version)
    wiki = _wiki_url(version)
    return [url for url in (wide, wiki, header) if url]


def _sniff_suffix(data):
    """The file extension that matches the bytes, or an empty string."""
    result = _native_call("misc_banners_sniff_suffix", bytes(data))
    if result is not None:
        return result
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return ".webp"
    return ""


def _download(url, version):
    data = http_get(url, timeout=TIMEOUT)
    if len(data) > MAX_BYTES:
        return None
    suffix = _sniff_suffix(data)
    if not suffix:
        return None
    folder = Path(BANNERS_DIR)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{_safe_name(version)}{suffix}"
    temp = target.with_name(target.name + ".part")
    temp.write_bytes(data)
    temp.replace(target)
    return target


def default_banner(version, log=None):
    """Cached or freshly downloaded artwork for *version*, or None."""
    global _retry_after
    version = str(version or "").strip()
    if not version:
        return None
    cached = cached_banner(version)
    if cached is not None:
        return cached
    if time.monotonic() < _retry_after:
        return None
    urls = _candidates(version)
    for url in urls:
        try:
            path = _download(url, version)
        except Exception as exc:  # noqa: BLE001 - a banner is a nice-to-have
            if log:
                log(f"WARNING: version artwork could not be downloaded: {exc}")
            continue
        if path is not None:
            _retry_after = 0.0
            if log:
                log(f"Banner: {urlparse(url).netloc} artwork for {version}.")
            return path
    _retry_after = time.monotonic() + _RETRY_SECONDS
    if log:
        log(f"No artwork found for Minecraft {version}.")
    return None
