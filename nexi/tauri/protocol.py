"""JSON-lines bridge between the Tauri shell and the Python backend.

The protocol runs over the child process' stdin/stdout so that both sides can
start requests, which pywebview's ``js_api`` could not do:

Rust -> Python  ``{"type": "call", "id": N, "method": name, "args": [...]}``
Python -> Rust  ``{"type": "reply", "id": N, "result": ...}``
Python -> Rust  ``{"type": "error", "id": N, "message": ...}``
Python -> Rust  ``{"type": "request", "id": "pN", "cmd": name, "args": {...}}``
Rust -> Python  ``{"type": "response", "id": "pN", "ok": true, "result": ...}``
Python -> Rust  ``{"type": "ready", "url": "http://127.0.0.1:PORT/"}``

Every request is answered on its own thread, so a slow backend call never
blocks window commands or other calls. Python's own ``sys.stdout`` is pointed
at the log (see ``logging_setup``); the protocol writes to a duplicate of the
original file descriptor, so stray prints cannot corrupt it.
"""

from __future__ import annotations

import itertools
import json
import math
import os
import threading

from ..logging_setup import log


def open_protocol_streams():
    """Return ``(reader, writer)`` for the protocol and silence fd 1.

    Must run before :func:`nexi.logging_setup.setup_logging`, which replaces
    ``sys.stdout``. The writer owns a duplicate of the original stdout; the
    real stdout is redirected to the null device so nothing else can write
    protocol-looking bytes to it.
    """
    out_fd = os.dup(1)
    writer = os.fdopen(out_fd, "w", encoding="utf-8", newline="\n",
                       buffering=1)
    devnull = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(devnull, 1)
    finally:
        os.close(devnull)
    in_fd = os.dup(0)
    reader = os.fdopen(in_fd, "r", encoding="utf-8", errors="replace",
                       newline="\n")
    return reader, writer


def clean(value):
    """Turn a backend result into something strict JSON can carry."""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {str(key): clean(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(item) for item in value]
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace")
    return str(value)


class _Pending:
    __slots__ = ("event", "box")

    def __init__(self):
        self.event = threading.Event()
        self.box = {}


class SidecarBridge:
    """The Python end of the Tauri sidecar protocol."""

    def __init__(self, reader, writer):
        self._reader = reader
        self._writer = writer
        self._write_lock = threading.Lock()
        self._pending = {}
        self._pending_lock = threading.Lock()
        self._ids = itertools.count(1)
        self._closed = threading.Event()
        self._served = False
        self._api = None
        self._closing = None
        self._ports = {}

    # -- outgoing ---------------------------------------------------------

    def _write(self, message):
        line = json.dumps(clean(message), ensure_ascii=True,
                          separators=(",", ":"))
        with self._write_lock:
            try:
                self._writer.write(line + "\n")
                self._writer.flush()
            except (OSError, ValueError):
                log.debug("tauri bridge: cannot write to the shell")

    def send_ready(self, url):
        self._write({"type": "ready", "url": url})

    def request(self, cmd, args=None, timeout=30.0):
        """Ask the shell to do something (window controls, etc.)."""
        if self._closed.is_set():
            raise RuntimeError("The launcher shell is not connected.")
        ident = f"p{next(self._ids)}"
        pending = _Pending()
        with self._pending_lock:
            self._pending[ident] = pending
        try:
            self._write({"type": "request", "id": ident, "cmd": cmd,
                         "args": args or {}})
            if not pending.event.wait(timeout):
                raise TimeoutError(f"The shell did not answer {cmd}.")
            if "error" in pending.box:
                raise RuntimeError(pending.box["error"])
            return pending.box.get("result")
        finally:
            with self._pending_lock:
                self._pending.pop(ident, None)

    # -- incoming ---------------------------------------------------------

    def serve(self, api, closing=None):
        """Start dispatching ``call`` messages to *api*."""
        self._api = api
        self._closing = closing
        if self._served:
            return
        self._served = True
        thread = threading.Thread(target=self._read_loop,
                                  name="tauri-bridge", daemon=True)
        thread.start()

    def wait_closed(self, timeout=None):
        """Block until the shell closes stdin (the app is shutting down)."""
        return self._closed.wait(timeout)

    def _read_loop(self):
        try:
            for line in self._reader:
                line = line.strip()
                if not line:
                    continue
                try:
                    message = json.loads(line)
                except ValueError:
                    log.warning("tauri bridge: ignoring non-JSON input")
                    continue
                if not isinstance(message, dict):
                    continue
                kind = message.get("type")
                if kind == "response":
                    self._resolve(message)
                elif kind == "call":
                    threading.Thread(target=self._run_call,
                                     args=(message,),
                                     name="tauri-call", daemon=True).start()
        except (OSError, ValueError):
            pass
        finally:
            self._closed.set()
            with self._pending_lock:
                pending = list(self._pending.values())
                self._pending.clear()
            for item in pending:
                item.box["error"] = "The launcher shell disconnected."
                item.event.set()

    def _resolve(self, message):
        ident = message.get("id")
        with self._pending_lock:
            pending = self._pending.pop(ident, None)
        if pending is None:
            return
        if message.get("ok"):
            pending.box["result"] = message.get("result")
        else:
            pending.box["error"] = str(message.get("error")
                                       or "Shell request failed.")
        pending.event.set()

    def _run_call(self, message):
        ident = message.get("id")
        method = str(message.get("method") or "")
        args = message.get("args")
        if not isinstance(args, list):
            args = []
        try:
            if method == "@closing":
                result = self._run_closing()
            else:
                result = self._invoke(method, args)
            self._write({"type": "reply", "id": ident, "result": result})
        except Exception as exc:  # noqa: BLE001 - report any backend failure
            log.exception("tauri bridge: %s failed", method)
            self._write({"type": "error", "id": ident,
                         "message": f"{type(exc).__name__}: {exc}"})

    def _run_closing(self):
        callback = self._closing
        if callback is not None:
            try:
                callback()
            except Exception:
                log.exception("tauri bridge: closing hook failed")
        return {"ok": True}

    def _invoke(self, method, args):
        if not method or method.startswith("_"):
            raise AttributeError(f"Unknown bridge method: {method}")
        function = getattr(self._api, method, None)
        if function is None or not callable(function):
            raise AttributeError(f"Unknown bridge method: {method}")
        return function(*args)
