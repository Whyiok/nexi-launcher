"""Home screen data: recently played worlds across every profile."""

from .. import media
from ..instances import instance_game_dir
from ..logging_setup import log


class HomeApi:
    def home_state(self):
        """Recent worlds of all profiles, most recently played first.

        A world counts as played when Minecraft has written its level.dat, so
        the save file's mtime is the best available "last played" signal.
        """
        with self._lock:
            instances = list(self.instances)
        worlds = []
        for instance in instances:
            saves = instance_game_dir(instance["_root"]) / "saves"
            if not saves.is_dir():
                continue
            try:
                children = list(saves.iterdir())
            except OSError:
                continue
            for path in children:
                level = path / "level.dat"
                if not path.is_dir() or not level.is_file():
                    continue
                try:
                    modified = level.stat().st_mtime
                except OSError:
                    continue
                entry = {
                    "world": path.name,
                    "profile_slug": instance.get("_slug", ""),
                    "profile_name": instance.get("name", ""),
                    "modified": modified,
                }
                # Minecraft writes a 64x64 preview PNG into the save folder.
                icon = path / "icon.png"
                if icon.is_file():
                    entry["icon"] = media.url_for(icon)
                worlds.append(entry)
        worlds.sort(key=lambda item: item["modified"], reverse=True)

        servers = []
        seen = set()
        for instance in instances:
            game_dir = instance_game_dir(instance["_root"])
            # Imported lazily: launch.py is heavy and only Home needs this.
            from .launch import _read_servers_dat
            for entry in _read_servers_dat(game_dir):
                key = entry["ip"].lower()
                if key in seen:
                    continue
                seen.add(key)
                servers.append({
                    "name": entry["name"] or entry["ip"],
                    "ip": entry["ip"],
                    "icon": entry["icon"],
                    "profile_slug": instance.get("_slug", ""),
                    "profile_name": instance.get("name", ""),
                })
                if len(servers) >= 8:
                    break
            if len(servers) >= 8:
                break

        return {"ok": True, "worlds": worlds[:8], "servers": servers}

    def _save_path(self, slug, world):
        """Resolve a save folder inside one profile, or ``None``."""
        if not slug or not world or "/" in world or "\\" in world \
                or world in (".", ".."):
            return None, None
        with self._lock:
            instance = next(
                (item for item in self.instances
                 if item.get("_slug") == slug), None)
        if not instance:
            return None, None
        saves = instance_game_dir(instance["_root"]) / "saves"
        path = saves / world
        try:
            path.resolve().relative_to(saves.resolve())
        except (OSError, ValueError):
            return None, None
        if not (path / "level.dat").is_file():
            return None, None
        return path, instance

    def world_map(self, slug, world, mode="voxel"):
        """Render (or fetch from the cache) the map of one save.
        
        mode: "voxel" (real blocks with LOD, default), "3d" (heightmap), or "2d".
        """
        path, instance = self._save_path(slug, world)
        if not path:
            return {"ok": False, "error": "This world no longer exists."}
        from .. import worldmap

        version = instance.get("base", "")
        try:
            if mode == "voxel":
                result = worldmap.build_voxel(path, version)
                return worldmap.public_voxel(result)
            else:
                result = worldmap.build_3d(path, version)
                return worldmap.public_3d(result)
        except Exception:
            log.exception("home: could not map world %s", path)
            return {"ok": False,
                    "error": "Could not read this world's region files."}

    def bluemap_open(self, slug, world):
        """Start the BlueMap renderer for one save and report its state."""
        path, _instance = self._save_path(slug, world)
        if not path:
            return {"ok": False, "error": "This world no longer exists."}
        from .. import bluemap
        return bluemap.open_map(path, name=world)

    def bluemap_status(self):
        """Current BlueMap state, polled by the map panel."""
        from .. import bluemap
        return bluemap.status()
