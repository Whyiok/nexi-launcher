"""Bridge methods for the plugin system."""

import os
from pathlib import Path

from ..logging_setup import log
from ..util import open_in_system, pick_file


class PluginsApi:
    """Plugin management and calls exposed to the page."""

    def plugins_list(self):
        return self._plugins.payload()

    def plugins_set_enabled(self, plugin_id, enabled):
        return self._plugins.set_enabled(plugin_id, bool(enabled))

    def plugins_reload(self):
        log.info("plugins: reload requested")
        return self._plugins.refresh()

    def plugins_reload_one(self, plugin_id):
        log.info("plugins: reload requested for %s", plugin_id)
        return self._plugins.reload_plugin(plugin_id)

    def plugins_delete(self, plugin_id):
        log.info("plugins: delete requested for %s", plugin_id)
        return self._plugins.delete_plugin(plugin_id)

    def plugins_script(self, plugin_id):
        return self._plugins.script(plugin_id)

    def plugins_call(self, plugin_id, action, payload=None):
        return self._plugins.call(plugin_id, action, payload)

    def plugins_set_avatar(self, plugin_id):
        """Pick an image and use it as the plugin's avatar."""
        ident = str(plugin_id or "").strip()
        if not ident:
            return {"ok": False, "error": "Choose a plugin first."}
        if os.name != "nt":
            return {"ok": False, "error": "The image picker needs Windows."}
        try:
            picked = pick_file(
                "Select a plugin avatar",
                (("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
                 ("All files", "*.*")))
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        if not picked:
            return {"ok": False, "cancelled": True}
        return self._plugins.set_avatar(ident, Path(picked))

    def plugins_clear_avatar(self, plugin_id):
        return self._plugins.clear_avatar(plugin_id)

    def plugins_open_folder(self, plugin_id=""):
        ident = str(plugin_id or "").strip()
        if ident:
            target = self._plugins.folder_for(ident)
            if target is None:
                return {"ok": False, "error": "That plugin is not installed."}
        else:
            target = self._plugins.ensure_dir()
        if not target.is_dir():
            return {"ok": False, "error": "The plugin folder is missing."}
        open_in_system(target)
        return {"ok": True, "path": str(target)}
