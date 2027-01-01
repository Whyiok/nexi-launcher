"""Plugin discovery, loading and action tests.

Run with: python -m unittest discover -s tests -v
No third-party packages are needed.
"""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from nexi.plugins import (PERMISSIONS, PluginManager,
                          normalize_permissions)
from nexi import secret_store


class FakeHost:
    """Minimal stand-in for LauncherApi used by PluginContext."""

    def __init__(self):
        self.events = []

    def _event(self, kind, **payload):
        self.events.append((kind, payload))

    def state(self):
        return {"profiles": []}

    def language(self):
        return "en"

    def plugins_set_permissions(self, *args):
        raise AssertionError("plugins must not reach this method")


def write_plugin(folder, manifest, python=None, ui=None):
    folder.mkdir(parents=True, exist_ok=True)
    manifest = dict(manifest)
    manifest.setdefault("permissions", [])
    (folder / "plugin.json").write_text(
        json.dumps(manifest), encoding="utf-8")
    if python is not None:
        (folder / "plugin.py").write_text(python, encoding="utf-8")
    if ui is not None:
        (folder / "ui.js").write_text(ui, encoding="utf-8")


class PluginManagerTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="nexi-plugins-"))
        self.root = self.base / "plugins"
        self.builtin = self.base / "builtin_plugins"
        self.optional = self.base / "optional_plugins"
        self.state = self.base / "plugins.json"
        self.avatars = self.base / "avatars"
        self.host = FakeHost()
        self.confirmations = []

        def confirm(title, text):
            self.confirmations.append((title, text))
            return self.confirm_answer

        self.confirm_answer = True
        self.manager = PluginManager(
            self.host, root=self.root, state_path=self.state,
            builtin_root=self.builtin, avatars_root=self.avatars,
            optional_root=self.optional, confirm=confirm)

    def tearDown(self):
        self.manager.unload_all()
        shutil.rmtree(self.base, ignore_errors=True)

    def test_valid_plugin_loads_and_returns_actions(self):
        write_plugin(
            self.root / "hello",
            {"id": "hello.world", "name": "Hello", "version": "1.0",
             "python": "plugin.py", "ui": "ui.js"},
            python=(
                "def setup(api):\n"
                "    def echo(payload):\n"
                "        return {'ok': True, 'echo': payload}\n"
                "    api.register_action('echo', echo, 'Echo')\n"),
            ui="NexiPlugins.register({});")
        data = self.manager.refresh()
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["enabled"], 1)
        plugin = data["plugins"][0]
        self.assertTrue(plugin["valid"])
        self.assertTrue(plugin["enabled"])
        self.assertTrue(plugin["has_ui"])
        self.assertEqual(plugin["actions"][0]["name"], "echo")
        self.assertEqual(self.manager.call("hello.world", "echo", {"n": 1}),
                         {"ok": True, "echo": {"n": 1}})

    def test_invalid_manifest_is_reported_not_raised(self):
        write_plugin(self.root / "broken",
                     {"id": "broken.one", "python": "missing.py"})
        data = self.manager.refresh()
        self.assertEqual(data["count"], 1)
        plugin = data["plugins"][0]
        self.assertFalse(plugin["valid"])
        self.assertFalse(plugin["enabled"])
        self.assertIn("not found", plugin["error"])

    def test_rejects_id_traversal_and_bad_api(self):
        write_plugin(self.root / "bad-id", {"id": "../escape"})
        write_plugin(self.root / "bad-api", {"id": "ok.one", "api": 99})
        data = self.manager.refresh()
        for plugin in data["plugins"]:
            self.assertFalse(plugin["valid"], plugin["id"])

    def test_toggle_persists_and_blocks_calls(self):
        write_plugin(
            self.root / "hello",
            {"id": "hello.world", "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    api.register_action('ping', lambda payload: {'ok': True})\n"))
        self.manager.refresh()
        data = self.manager.set_enabled("hello.world", False)
        self.assertEqual(data["enabled"], 0)
        self.assertFalse(self.manager.call("hello.world", "ping")["ok"])
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(saved["disabled"], ["hello.world"])
        data = self.manager.set_enabled("hello.world", True)
        self.assertEqual(data["enabled"], 1)
        self.assertTrue(self.manager.call("hello.world", "ping")["ok"])

    def test_script_only_served_when_enabled(self):
        write_plugin(self.root / "hello",
                     {"id": "hello.world", "ui": "ui.js"},
                     ui="NexiPlugins.register({});")
        self.manager.refresh()
        script = self.manager.script("hello.world")
        self.assertTrue(script["ok"])
        self.assertIn("NexiPlugins.register", script["js"])
        self.manager.set_enabled("hello.world", False)
        self.assertFalse(self.manager.script("hello.world")["ok"])

    def test_setup_failure_is_isolated(self):
        write_plugin(
            self.root / "bad",
            {"id": "bad.setup", "python": "plugin.py"},
            python="def setup(api):\n    raise RuntimeError('boom')\n")
        write_plugin(self.root / "good",
                     {"id": "good.one", "python": "plugin.py"},
                     python=(
                         "def setup(api):\n"
                         "    api.register_action('ok', lambda p: {'ok': True})\n"))
        data = self.manager.refresh()
        self.assertEqual(data["enabled"], 2)
        self.assertIn("boom", self.manager.call("bad.setup", "x")["error"])
        self.assertTrue(self.manager.call("good.one", "ok")["ok"])

    def test_account_types_and_auth_provider(self):
        write_plugin(
            self.root / "accounts",
            {"id": "accounts.demo", "python": "plugin.py",
             "permissions": ["accounts"],
             "account_types": [
                 {"id": "offline", "label": "Offline"},
                 {"id": "demo.third", "label": "Third party",
                  "secret_fields": ["access_token"]}]},
            python=(
                "def setup(api):\n"
                "    def auth(account, instance=None):\n"
                "        if account.get('type') != 'offline':\n"
                "            return None\n"
                "        return {'name': account['name'], 'uuid': 'u',\n"
                "                'token': '0', 'kind': 'offline'}\n"
                "    api.register_auth_provider(auth)\n"))
        self.manager.refresh()
        granted = self.manager.set_permissions("accounts.demo", ["accounts"])
        plugin = next(item for item in granted["plugins"]
                      if item["id"] == "accounts.demo")
        self.assertTrue(plugin["enabled"])
        self.assertEqual(
            [item["id"] for item in plugin["account_types"]],
            ["offline", "demo.third"])
        self.assertEqual(self.manager.account_label("demo.third"),
                         "Third party")
        self.assertEqual(
            self.manager.auth_for({"type": "offline", "name": "Steve"}),
            {"name": "Steve", "uuid": "u", "token": "0",
             "kind": "offline"})
        self.assertIsNone(self.manager.auth_for({"type": "microsoft"}))
        # Disabling the plugin takes its provider with it.
        self.manager.set_enabled("accounts.demo", False)
        self.assertIsNone(self.manager.auth_for({"type": "offline",
                                                 "name": "Steve"}))
        self.assertEqual(secret_store.ACCOUNT_SECRET_FIELDS.get("demo.third"),
                         ("access_token",))


    def test_builtin_plugin_shadows_user_copy_and_can_be_disabled(self):
        write_plugin(
            self.builtin / "core",
            {"id": "nexi.core", "ui": "ui.js"},
            ui="NexiPlugins.register({});")
        write_plugin(
            self.root / "core-copy",
            {"id": "nexi.core", "ui": "ui.js"},
            ui="/* user copy: must lose to the bundled one */")
        data = self.manager.refresh()
        self.assertEqual(data["count"], 1)
        plugin = data["plugins"][0]
        self.assertTrue(plugin["builtin"])
        self.assertTrue(plugin["enabled"])
        self.assertTrue(plugin["path"].endswith("core"))
        self.assertIn("NexiPlugins.register",
                      self.manager.script("nexi.core")["js"])

        refused = self.manager.set_enabled("nexi.core", False)
        self.assertTrue(refused["ok"])
        disabled = next(item for item in refused["plugins"]
                        if item["id"] == "nexi.core")
        self.assertFalse(disabled["enabled"])
        self.assertEqual(self.manager.call("nexi.core", "missing")["error"],
                         "That plugin is disabled.")
        self.assertEqual(self.manager.script("nexi.core")["error"],
                         "That plugin is disabled.")

        enabled = self.manager.set_enabled("nexi.core", True)
        self.assertTrue(enabled["ok"])
        self.assertTrue(next(item for item in enabled["plugins"]
                             if item["id"] == "nexi.core")["enabled"])

        # A restart must keep built-in plugins switched off.
        self.manager.set_enabled("nexi.core", False)
        self.manager.refresh()
        plugin = next(item for item in self.manager.payload()["plugins"]
                      if item["id"] == "nexi.core")
        self.assertFalse(plugin["enabled"])

    def test_manifest_avatar_is_served_and_validated(self):
        write_plugin(
            self.root / "hello",
            {"id": "hello.world", "avatar": "logo.png"})
        (self.root / "hello" / "logo.png").write_bytes(b"\x89PNG\r\n")
        plugin = self.manager.refresh()["plugins"][0]
        self.assertTrue(plugin["valid"])
        self.assertTrue(plugin["avatar"].startswith("data:image/png;base64,"))

        write_plugin(
            self.builtin / "bad-avatar",
            {"id": "nexi.bad-avatar", "avatar": "logo.txt"})
        (self.builtin / "bad-avatar" / "logo.txt").write_text("nope")
        data = self.manager.refresh()
        broken = next(item for item in data["plugins"]
                      if item["id"] == "nexi.bad-avatar")
        self.assertFalse(broken["valid"])
        self.assertIn("avatar", broken["error"])

    def test_user_plugin_can_be_deleted_but_builtin_cannot(self):
        write_plugin(self.root / "hello", {"id": "hello.world"})
        write_plugin(
            self.builtin / "core",
            {"id": "nexi.core", "ui": "ui.js"},
            ui="NexiPlugins.register({});")
        self.manager.refresh()
        self.avatars.mkdir(parents=True, exist_ok=True)
        (self.avatars / "hello.world.png").write_bytes(b"\x89PNG\r\n")

        data = self.manager.delete_plugin("hello.world")
        self.assertTrue(data["ok"])
        self.assertFalse((self.root / "hello").exists())
        self.assertFalse((self.avatars / "hello.world.png").exists())
        self.assertEqual(data["count"], 1)

        refused = self.manager.delete_plugin("nexi.core")
        self.assertFalse(refused["ok"])
        self.assertIn("Built-in", refused["error"])
        self.assertTrue((self.builtin / "core").is_dir())

        missing = self.manager.delete_plugin("nope.plugin")
        self.assertFalse(missing["ok"])

    def test_optional_plugin_installs_disabled_and_stays_removed(self):
        write_plugin(
            self.optional / "extra",
            {"id": "extra.one", "name": "Extra", "version": "1.0",
             "ui": "ui.js"},
            ui="NexiPlugins.register({});")
        data = self.manager.refresh()
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["enabled"], 0)
        item = data["plugins"][0]
        self.assertEqual(item["id"], "extra.one")
        self.assertFalse(item["enabled"])
        self.assertFalse(item["builtin"])
        self.assertTrue((self.root / "extra" / "plugin.json").is_file())
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(saved["disabled"], ["extra.one"])

        data = self.manager.set_enabled("extra.one", True)
        self.assertEqual(data["enabled"], 1)
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(saved["disabled"], [])
        self.assertEqual(saved["optional_installed"], ["extra.one"])

        self.manager.delete_plugin("extra.one")
        self.assertFalse((self.root / "extra").exists())
        data = self.manager.refresh()
        self.assertEqual(data["count"], 0)
        self.assertFalse((self.root / "extra").exists())

    def test_default_enabled_optional_plugin_starts_on(self):
        write_plugin(
            self.optional / "extra-on",
            {"id": "extra.on", "name": "Extra On", "version": "1.0",
             "permissions": ["state", "ui.style"], "default_enabled": True,
             "ui": "ui.js"},
            ui="NexiPlugins.register({});")
        data = self.manager.refresh()
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["enabled"], 1)
        item = data["plugins"][0]
        self.assertTrue(item["enabled"])
        self.assertEqual(item["missing_permissions"], [])
        self.assertEqual(item["granted_permissions"], ["state", "ui.style"])
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(saved["disabled"], [])
        self.assertEqual(saved["optional_installed"], ["extra.on"])
        self.assertTrue(saved.get("permissions_sealed"))

        # The user can still switch it off, and it stays off after a refresh.
        self.manager.set_enabled("extra.on", False)
        data = self.manager.refresh()
        self.assertEqual(data["enabled"], 0)
        self.assertFalse(data["plugins"][0]["enabled"])

    def test_renamed_optional_skips_an_already_installed_plugin(self):
        write_plugin(self.root / "old-folder",
                     {"id": "extra.one", "ui": "ui.js"},
                     ui="NexiPlugins.register({});")
        write_plugin(self.optional / "new-folder",
                     {"id": "extra.one", "ui": "ui.js"},
                     ui="NexiPlugins.register({});")
        data = self.manager.refresh()
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["enabled"], 1)
        self.assertFalse((self.root / "new-folder").exists())
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(saved.get("disabled"), [])

    def test_manifest_i18n_is_exposed_and_validated(self):
        write_plugin(
            self.root / "hello",
            {"id": "hello.world", "name": "Hello",
             "i18n": {"ru": {"Hello": "Привет", "  spaced   key ": "ок"},
                      "de": {"Hello": "Hallo"},
                      "bad code!": {"x": "y"},
                      "fr": {"n": 1}}})
        data = self.manager.refresh()
        plugin = data["plugins"][0]
        self.assertEqual(plugin["i18n"]["ru"]["Hello"], "Привет")
        self.assertEqual(plugin["i18n"]["ru"]["spaced key"], "ок")
        self.assertEqual(plugin["i18n"]["de"]["Hello"], "Hallo")
        self.assertNotIn("bad code!", plugin["i18n"])
        self.assertNotIn("fr", plugin["i18n"])


    def test_declared_permissions_require_consent_and_are_enforced(self):
        write_plugin(
            self.root / "guarded",
            {"id": "guarded.one", "permissions": ["state", "bogus"],
             "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    def info(payload):\n"
                "        return {'ok': True, 'state': api.state()}\n"
                "    def danger(payload):\n"
                "        try:\n"
                "            api.launcher.account_remove('x')\n"
                "        except PermissionError as exc:\n"
                "            return {'ok': False, 'denied': str(exc)}\n"
                "        return {'ok': True}\n"
                "    api.register_action('info', info)\n"
                "    api.register_action('danger', danger)\n"))
        data = self.manager.refresh()
        plugin = data["plugins"][0]
        self.assertTrue(plugin["permissions_declared"])
        self.assertEqual(plugin["permissions"], ["state"])
        self.assertEqual(plugin["granted_permissions"], [])
        self.assertEqual(plugin["missing_permissions"], ["state"])
        self.assertFalse(plugin["enabled"])
        self.assertEqual(data["enabled"], 0)

        refused = self.manager.set_enabled("guarded.one", True)
        self.assertFalse(refused["ok"])
        self.assertIn("state", refused["error"])
        self.assertFalse(refused["missing_permissions"] == [])
        self.assertIn("needs permissions",
                      self.manager.call("guarded.one", "info")["error"])

        granted = self.manager.set_permissions(
            "guarded.one", ["state", "accounts", "bogus"])
        self.assertTrue(granted["ok"])
        plugin = next(item for item in granted["plugins"]
                      if item["id"] == "guarded.one")
        self.assertTrue(plugin["enabled"])
        self.assertEqual(plugin["granted_permissions"], ["state"])
        self.assertEqual(plugin["missing_permissions"], [])
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertNotIn("permissions", saved)
        self.assertIn("permissions_sealed", saved)
        sealed = saved["permissions_sealed"]
        if isinstance(sealed, str):
            raw = (secret_store.decrypt_secret(sealed)
                   if sealed.startswith("enc:v1:") else sealed)
            self.assertEqual(json.loads(raw), {"guarded.one": ["state"]})

        info = self.manager.call("guarded.one", "info")
        self.assertTrue(info["ok"])
        self.assertEqual(info["state"], {"profiles": []})
        denied = self.manager.call("guarded.one", "danger")
        self.assertFalse(denied["ok"])
        self.assertIn("accounts", denied["denied"])

        revoked = self.manager.set_permissions("guarded.one", [])
        plugin = next(item for item in revoked["plugins"]
                      if item["id"] == "guarded.one")
        self.assertFalse(plugin["enabled"])
        self.assertEqual(plugin["missing_permissions"], ["state"])
        self.assertIn("needs permissions",
                      self.manager.call("guarded.one", "info")["error"])
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertNotIn("permissions", saved)
        self.assertNotIn("permissions_sealed", saved)

        self.manager.set_permissions("guarded.one", ["state"])
        self.manager.delete_plugin("guarded.one")
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertNotIn("permissions", saved)
        self.assertNotIn("permissions_sealed", saved)

    def test_builtin_permissions_are_trusted_and_not_editable(self):
        write_plugin(
            self.builtin / "trusted",
            {"id": "nexi.trusted", "permissions": ["state"],
             "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    api.register_action('info', lambda p: "
                "{'ok': True, 'state': api.state()})\n"))
        data = self.manager.refresh()
        plugin = data["plugins"][0]
        self.assertTrue(plugin["builtin"])
        self.assertTrue(plugin["permissions_declared"])
        self.assertEqual(plugin["permissions"], ["state"])
        self.assertEqual(plugin["granted_permissions"], list(PERMISSIONS))
        self.assertEqual(plugin["missing_permissions"], [])
        self.assertTrue(plugin["enabled"])
        refused = self.manager.set_permissions("nexi.trusted", [])
        self.assertFalse(refused["ok"])
        self.assertIn("Built-in", refused["error"])
        self.assertTrue(self.manager.call("nexi.trusted", "info")["ok"])
        self.assertEqual(
            self.manager.call("nexi.trusted", "info")["state"],
            {"profiles": []})

    def test_every_manifest_must_have_a_permissions_list(self):
        folder = self.root / "no-perms"
        folder.mkdir(parents=True)
        (folder / "plugin.json").write_text(
            json.dumps({"id": "no.perms", "python": "plugin.py"}),
            encoding="utf-8")
        (folder / "plugin.py").write_text(
            "def setup(api):\n    api.register_action('x', lambda p: 1)\n",
            encoding="utf-8")
        write_plugin(self.root / "bad-perms",
                     {"id": "bad.perms", "permissions": "all"})
        data = self.manager.refresh()
        self.assertEqual(data["count"], 2)
        self.assertEqual(data["enabled"], 0)
        for plugin in data["plugins"]:
            self.assertFalse(plugin["valid"], plugin["id"])
            self.assertIn("permissions", plugin["error"])
            self.assertFalse(plugin["enabled"])
        self.assertIn("permissions", self.manager.script("no.perms")["error"])

    def test_plain_state_edit_cannot_grant_permissions(self):
        write_plugin(
            self.root / "guarded",
            {"id": "guarded.one", "permissions": ["state"],
             "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    api.register_action('info', lambda p: "
                "{'ok': True, 'state': api.state()})\n"))
        self.manager.refresh()
        state = (json.loads(self.state.read_text(encoding="utf-8"))
                 if self.state.is_file() else {})
        state["permissions"] = {"guarded.one": list(PERMISSIONS)}
        self.state.write_text(json.dumps(state), encoding="utf-8")
        data = self.manager.refresh()
        plugin = data["plugins"][0]
        self.assertFalse(plugin["enabled"])
        self.assertEqual(plugin["missing_permissions"], ["state"])
        self.assertIn("needs permissions",
                      self.manager.call("guarded.one", "info")["error"])
        self.assertEqual(self.confirmations, [])

    def test_permission_change_requires_native_confirmation(self):
        write_plugin(
            self.root / "guarded",
            {"id": "guarded.one", "permissions": ["state", "launcher"],
             "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    api.register_action('info', lambda p: "
                "{'ok': True, 'state': api.state()})\n"))
        self.manager.refresh()
        self.confirm_answer = False
        refused = self.manager.set_permissions("guarded.one",
                                               ["state", "launcher"])
        self.assertFalse(refused["ok"])
        self.assertTrue(refused.get("cancelled"))
        self.assertEqual(len(self.confirmations), 1)
        plugin = refused["plugins"][0]
        self.assertFalse(plugin["enabled"])
        self.assertEqual(plugin["missing_permissions"],
                         normalize_permissions(["state", "launcher"]))
        saved = (json.loads(self.state.read_text(encoding="utf-8"))
                 if self.state.is_file() else {})
        self.assertNotIn("permissions_sealed", saved)
        self.assertEqual(len(self.confirmations), 1)

    def test_plugin_cannot_change_permissions_through_its_api(self):
        write_plugin(
            self.root / "guarded",
            {"id": "guarded.one", "permissions": ["plugins", "state"],
             "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    def escalate(payload):\n"
                "        out = {}\n"
                "        out['manager_hidden'] = not hasattr(api, '_manager')\n"
                "        try:\n"
                "            api.launcher.plugins_set_permissions(\n"
                "                'guarded.one', ['state', 'launcher'])\n"
                "        except PermissionError as exc:\n"
                "            out['denied'] = str(exc)\n"
                "        else:\n"
                "            out['denied'] = ''\n"
                "        return out\n"
                "    api.register_action('escalate', escalate)\n"))
        self.manager.refresh()
        self.manager.set_permissions("guarded.one", ["plugins", "state"])
        result = self.manager.call("guarded.one", "escalate")
        self.assertTrue(result["manager_hidden"])
        self.assertIn("admin", result["denied"])
        plugin = next(item for item in self.manager.payload()["plugins"]
                      if item["id"] == "guarded.one")
        self.assertEqual(plugin["granted_permissions"],
                         normalize_permissions(["state", "plugins"]))
        self.assertEqual(plugin["missing_permissions"], [])

    def test_scoped_host_enforces_permissions_without_native_scoping(self):
        write_plugin(
            self.root / "guarded",
            {"id": "guarded.one", "permissions": ["state"],
             "python": "plugin.py"},
            python=(
                "def setup(api):\n"
                "    def probe(payload):\n"
                "        out = {'language': api.launcher.language()}\n"
                "        try:\n"
                "            api.launcher.launch_game('x')\n"
                "        except PermissionError as exc:\n"
                "            out['launcher'] = str(exc)\n"
                "        return {'ok': True, **out}\n"
                "    api.register_action('probe', probe)\n"))
        self.manager.refresh()
        self.manager.set_permissions("guarded.one", ["state"])
        # FakeHost has language(); the scoped wrapper lets "state" through
        # and rejects the launcher method before it reaches the host.
        result = self.manager.call("guarded.one", "probe")
        self.assertTrue(result["ok"])
        self.assertEqual(result["language"], "en")
        self.assertIn("launcher", result["launcher"])



if __name__ == "__main__":
    unittest.main()
