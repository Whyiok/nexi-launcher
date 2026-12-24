"""Python plugin host for the Rust launcher backend.

The Rust backend starts this file as a child process and talks to it over
JSON lines on stdin/stdout.  Plugins still live in ``plugins/<name>/plugin.py``
and are loaded through ``nexi.plugins.PluginManager``; the host proxy below
forwards everything a plugin asks of the launcher (``api.state()``,
``api.launcher.<method>(...)``, ``api.event()``, accounts, ...) to the Rust
core as RPC requests, and the Rust core sends plugin commands (load, call,
enable, ...) back here.

Protocol (same shape as the Tauri sidecar bridge, one JSON object per line):

    Rust -> host  {"type": "request", "id": N, "method": name, "args": [...]}
    host -> Rust  {"type": "response", "id": N, "ok": true, "result": ...}
    host -> Rust  {"type": "response", "id": N, "ok": false, "error": "..."}
    host -> Rust  {"type": "request", "id": N, "method": name, "args": [...]}
    Rust -> host  {"type": "response", "id": N, "ok": true, "result": ...}

Every request runs on its own thread, so a long plugin action never blocks
events, state calls or other plugin actions.
"""

from __future__ import annotations

import argparse
import itertools
import json
import os
import sys
import threading
from pathlib import Path


def _open_protocol_writer():
    """Duplicate stdout for the protocol and send stray prints to nul."""
    out_fd = os.dup(1)
    writer = os.fdopen(out_fd, "w", encoding="utf-8", newline="\n",
                       buffering=1)
    devnull = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(devnull, 1)
    finally:
        os.close(devnull)
    return writer


class _Pending:
    __slots__ = ("event", "box")

    def __init__(self):
        self.event = threading.Event()
        self.box = {}


class Bridge:
    """The host side of the JSON-lines protocol."""

    def __init__(self, reader, writer):
        self._reader = reader
        self._writer = writer
        self._write_lock = threading.Lock()
        self._pending = {}
        self._pending_lock = threading.Lock()
        self._ids = itertools.count(1)
        self._closed = threading.Event()
        self._manager = None
        self._served = False

    # -- outgoing ---------------------------------------------------------

    def write(self, message):
        try:
            line = json.dumps(message, ensure_ascii=True, separators=(",", ":"),
                              default=str)
        except (TypeError, ValueError):
            return
        with self._write_lock:
            try:
                self._writer.write(line + "\n")
                self._writer.flush()
            except (OSError, ValueError):
                pass

    def request(self, method, args=None, timeout=None, plugin=None):
        if self._closed.is_set():
            raise RuntimeError("The launcher backend is not connected.")
        ident = next(self._ids)
        pending = _Pending()
        with self._pending_lock:
            self._pending[ident] = pending
        try:
            message = {"type": "request", "id": ident, "method": method,
                       "args": list(args or [])}
            if plugin:
                message["plugin"] = str(plugin)
            self.write(message)
            if not pending.event.wait(timeout):
                raise TimeoutError(f"The launcher did not answer {method}.")
            if "error" in pending.box:
                raise RuntimeError(pending.box["error"])
            return pending.box.get("result")
        finally:
            with self._pending_lock:
                self._pending.pop(ident, None)

    # -- incoming ---------------------------------------------------------

    def serve(self, manager):
        self._manager = manager
        if self._served:
            return
        self._served = True
        threading.Thread(target=self._read_loop, name="plugin-host-bridge",
                         daemon=True).start()

    def _read_loop(self):
        try:
            for line in self._reader:
                line = line.strip()
                if not line:
                    continue
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                kind = message.get("type")
                if kind == "response":
                    self._resolve(message)
                elif kind == "request":
                    threading.Thread(target=self._run_request,
                                     args=(message,),
                                     name="plugin-host-rpc",
                                     daemon=True).start()
        except (OSError, ValueError):
            pass
        finally:
            self._closed.set()
            with self._pending_lock:
                pending = list(self._pending.values())
                self._pending.clear()
            for item in pending:
                item.box["error"] = "The launcher backend disconnected."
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
                                       or "Launcher request failed.")
        pending.event.set()

    def _run_request(self, message):
        ident = message.get("id")
        method = str(message.get("method") or "")
        args = message.get("args")
        if not isinstance(args, list):
            args = []
        try:
            result = self._invoke(method, args)
            self.write({"type": "response", "id": ident, "ok": True,
                        "result": result})
        except Exception as exc:  # noqa: BLE001 - report any host failure
            try:
                from nexi.logging_setup import log
                log.exception("plugin host: %s failed", method)
            except Exception:
                pass
            self.write({"type": "response", "id": ident, "ok": False,
                        "error": f"{type(exc).__name__}: {exc}"})

    def _invoke(self, method, args):
        manager = self._manager
        if method == "ping":
            return {"ok": True}
        if method == "snapshot":
            return _snapshot(manager)
        if method == "load_enabled":
            manager.load_enabled()
            return _snapshot(manager)
        if method == "refresh":
            manager.refresh()
            return _snapshot(manager)
        if method == "unload_all":
            manager.unload_all()
            return _snapshot(manager)
        if method == "set_enabled":
            result = manager.set_enabled(_text(args, 0), bool(_arg(args, 1)))
            return _command_snapshot(manager, result)
        if method == "set_permissions":
            # The Rust backend already asked the user in a native dialog and
            # passes confirmed=True; direct Python calls still prompt inside
            # PluginManager.set_permissions.
            result = manager.set_permissions(
                _text(args, 0), _arg(args, 1),
                confirmed=_arg(args, 2) is True)
            return _command_snapshot(manager, result)
        if method == "reload_one":
            result = manager.reload_plugin(_text(args, 0))
            return _command_snapshot(manager, result)
        if method == "delete":
            result = manager.delete_plugin(_text(args, 0))
            return _command_snapshot(manager, result)
        if method == "call":
            payload = args[2] if len(args) > 2 else None
            return manager.call(_text(args, 0), _text(args, 1), payload)
        if method == "auth_for":
            account = _arg(args, 0)
            instance = _arg(args, 1)
            return manager.auth_for(account, instance)
        raise AttributeError(f"Unknown plugin-host method: {method}")


def _arg(args, index):
    return args[index] if isinstance(args, list) and index < len(args) else None


def _text(args, index):
    value = _arg(args, index)
    return "" if value is None else str(value)


def _snapshot(manager) -> dict:
    """Actions, load errors and account labels the Rust side needs."""
    with manager._lock:
        actions = {}
        for ident, table in manager._actions.items():
            actions[str(ident)] = {
                str(name): str((details or {}).get("description") or "")
                for name, details in (table or {}).items()
            }
        errors = {str(ident): str(text)
                  for ident, text in manager._errors.items() if text}
        account_types = {}
        for kind, details in manager._account_types.items():
            label = str((details or {}).get("label") or "")
            if label:
                account_types[str(kind)] = label
    return {"ok": True, "actions": actions, "errors": errors,
            "account_types": account_types}


def _command_snapshot(manager, result) -> dict:
    data = _snapshot(manager)
    if isinstance(result, dict) and result.get("ok") is False:
        data["error"] = str(result.get("error") or "Plugin action failed.")
    return data


class _AccountRef(dict):
    """Account dict whose edits are sent back to the Rust account store.

    ``accounts-extra`` refreshes tokens in place with
    ``stored = host._account_by_id(...); stored.update(fields); host._save()``.
    A plain JSON copy would lose those edits, so mutations notify the core.
    """

    def __init__(self, rpc, value, plugin_id=""):
        super().__init__(value)
        self._rpc = rpc
        self._plugin_id = plugin_id or ""

    def _sync(self):
        try:
            self._rpc.request("_update_account", [dict(self)],
                              plugin=self._plugin_id or None)
        except Exception:
            pass

    def update(self, *args, **kwargs):
        super().update(*args, **kwargs)
        self._sync()

    def __setitem__(self, key, value):
        super().__setitem__(key, value)
        self._sync()

    def setdefault(self, key, default=None):
        if key not in self:
            super().__setitem__(key, default)
            self._sync()
        return self[key]

    def pop(self, *args):
        value = super().pop(*args)
        self._sync()
        return value


class HostProxy:
    """Stand-in for the Python ``LauncherApi`` handed to plugins.

    Requests made through a scoped proxy carry the plugin id, so the Rust
    side can check the plugin's permissions again.
    """

    def __init__(self, rpc, plugin_id=""):
        self._rpc = rpc
        self._lock = threading.RLock()
        self._plugin_id = str(plugin_id or "")
        self.player = ""

    def scoped(self, plugin_id):
        """A proxy that tags every request with *plugin_id*."""
        clone = HostProxy(self._rpc, plugin_id)
        clone._lock = self._lock
        clone.player = self.player
        return clone

    def _request(self, method, args=None):
        return self._rpc.request(method, args, plugin=self._plugin_id or None)

    @property
    def language(self):
        try:
            return str(self._request("language", []) or "en")
        except Exception:
            return "en"

    @property
    def _accounts(self):
        value = self._request("_accounts", [])
        return value if isinstance(value, list) else []

    def state(self):
        return self._request("state", [])

    def _event(self, kind, **payload):
        return self._request("_event", [str(kind), payload])

    def _running_slugs(self):
        value = self._request("_running_slugs", [])
        return value if isinstance(value, list) else []

    def _upsert_account(self, account):
        return self._request("_upsert_account", [dict(account)])

    def _update_account(self, account):
        return self._request("_update_account", [dict(account)])

    def _account_by_id(self, account_id):
        value = self._request("_account_by_id", [str(account_id or "")])
        if isinstance(value, dict):
            return _AccountRef(self._rpc, value, self._plugin_id)
        return value

    def _active_account(self):
        value = self._request("_active_account", [])
        if isinstance(value, dict):
            return _AccountRef(self._rpc, value, self._plugin_id)
        return value

    def _save(self):
        return self._request("_save", [])

    def account_remove(self, account_id):
        return self._request("account_remove", [str(account_id or "")])

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)

        def call(*args, **kwargs):
            if kwargs:
                raise TypeError(f"{name}() does not accept keyword arguments")
            return self._request(name, list(args))

        return call


def _configure(config, data_dir: Path):
    """Point nexi.config at the same folders the Rust backend uses."""
    config.DATA_DIR = data_dir
    config.LOG_DIR = data_dir / "logs"
    config.LOG_FILE = config.LOG_DIR / "launcher.log"
    config.SKINS_DIR = data_dir / "skins"
    config.BACKGROUNDS_DIR = data_dir / "backgrounds"
    config.BANNERS_DIR = data_dir / "banners"
    config.INSTANCES_DIR = data_dir / "instances"
    config.UI_CACHE_FILE = data_dir / "ui_cache.json"


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--root", default="")
    parser.add_argument("--data", default="")
    parser.add_argument("--plugins", default="")
    parser.add_argument("--builtin", default="")
    parser.add_argument("--optional", default="")
    parser.add_argument("--state", default="")
    parser.add_argument("--avatars", default="")
    args, _ = parser.parse_known_args()

    here = Path(__file__).resolve().parent
    root = Path(args.root) if args.root else here.parent
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))

    writer = _open_protocol_writer()
    reader = sys.stdin

    from nexi import config
    data_dir = Path(args.data) if args.data else config.DATA_DIR
    _configure(config, data_dir)

    from nexi.logging_setup import setup_logging
    setup_logging()

    from nexi import plugins as plugin_lib
    from nexi.logging_setup import log

    bridge = Bridge(reader, writer)
    host = HostProxy(bridge)
    manager = plugin_lib.PluginManager(
        host,
        root=Path(args.plugins) if args.plugins else None,
        state_path=Path(args.state) if args.state else None,
        builtin_root=Path(args.builtin) if args.builtin else None,
        avatars_root=Path(args.avatars) if args.avatars else None,
        optional_root=Path(args.optional) if args.optional else None,
    )
    bridge.serve(manager)
    log.info("plugin host ready (python %s)", sys.version.split()[0])

    # Keep running until the Rust backend closes our stdin.
    bridge._closed.wait()
    try:
        manager.unload_all()
    except Exception:
        log.exception("plugin host: unload failed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
