"""Bridge methods for the plugin system."""

from ..logging_setup import log
from ..util import open_in_system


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
