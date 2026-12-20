"""Upload a log to mclo.gs and get a public share link.

mclo.gs exposes a small JSON API: POST https://api.mclo.gs/1/log with a
form-encoded ``content`` field (plus an optional ``source`` label) answers
``{"success": true, "url": "https://mclo.gs/abc123", ...}``. The upload goes
through :func:`nexi.net.open_url` so the user's proxy and DNS settings apply.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request

from .config import USER_AGENT
from .logging_setup import log
from .net import network_event, open_url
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

MCLOGS_API = "https://api.mclo.gs/1/log"
# mclo.gs accepts logs up to 10 MB; keep a little headroom for the form body.
MAX_UPLOAD_BYTES = 9_500_000


def _trim_to_limit(text: str) -> str:
    result = _native_call("misc_mclogs_trim_to_limit", str(text))
    if result is not None:
        return result
    raw = text.encode("utf-8", "replace")
    if len(raw) <= MAX_UPLOAD_BYTES:
        return text
    raw = raw[-MAX_UPLOAD_BYTES:]
    # Drop the partial first line so the shared log starts cleanly.
    cut = raw.find(b"\n")
    if cut != -1:
        raw = raw[cut + 1:]
    return raw.decode("utf-8", "ignore")


def upload_log(text: str, source: str = "Nexi Launcher") -> dict:
    """Upload ``text`` to mclo.gs and return ``{ok, url, raw}`` or ``{ok, error}``.

    Never raises: network and API failures come back as a readable error.
    """
    text = str(text or "")
    if not text.strip():
        return {"ok": False, "error": "The log is empty."}
    text = _trim_to_limit(text)
    fields = {"content": text}
    if source:
        fields["source"] = source
    body = urllib.parse.urlencode(fields).encode("utf-8")
    request = urllib.request.Request(MCLOGS_API, data=body, headers={
        "User-Agent": USER_AGENT,
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
    })
    try:
        with open_url(request, timeout=40) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        try:
            payload = json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:
            payload = {"success": False, "error": f"HTTP {exc.code}"}
        if exc.code == 429:
            network_event("warn", "mclo.gs: upload limit reached (HTTP 429)")
            return {"ok": False, "error": "mclo.gs refused the log: "
                    + str(payload.get("error") or "upload limit reached")}
    except Exception as exc:
        log.warning("mclo.gs upload failed: %s", exc)
        network_event("error", f"mclo.gs: upload failed ({type(exc).__name__})")
        return {"ok": False,
                "error": "Could not reach mclo.gs. Check the connection and "
                         "try again."}
    if not isinstance(payload, dict) or not payload.get("success"):
        error = str((payload or {}).get("error") or "unknown error")
        network_event("warn", f"mclo.gs refused the log: {error}")
        return {"ok": False, "error": f"mclo.gs refused the log: {error}"}
    url = str(payload.get("url") or "")
    if not url:
        return {"ok": False, "error": "mclo.gs did not return a link."}
    return {"ok": True, "url": url, "raw": str(payload.get("raw") or "")}
