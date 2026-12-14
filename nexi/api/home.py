"""Home screen data: recently played worlds across every profile."""

from .. import blockassets, media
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

    @staticmethod
    def _world_version(instance):
        version = instance.get("base", "") if instance else ""
        if not version and instance:
            version = instance.get("version", "") or ""
        return version

    @staticmethod
    def _world_assets(instance):
        """Enabled resource packs and mod jars of the profile's game dir."""
        if not instance:
            return []
        try:
            packs, _signature = blockassets.profile_assets(
                instance_game_dir(instance["_root"]))
            return packs
        except OSError:
            log.exception("home: could not collect block assets")
            return []

    def world_info(self, slug, world):
        """Centre and settings of the streamed native 3D view of one save."""
        path, instance = self._save_path(slug, world)
        if not path:
            return {"ok": False, "error": "This world no longer exists."}
        from .. import worldview

        try:
            return worldview.public_info(
                worldview.world_info(path, self._world_version(instance),
                                     packs=self._world_assets(instance)))
        except Exception:
            log.exception("home: could not read world info %s", path)
            return {"ok": False,
                    "error": "Could not read this world's region files."}

    def world_tile(self, slug, world, tx, tz):
        """Build one 32x32 block tile of the native 3D view."""
        path, instance = self._save_path(slug, world)
        if not path:
            return {"ok": False, "error": "This world no longer exists."}
        from .. import worldview

        try:
            tx = int(tx)
            tz = int(tz)
        except (TypeError, ValueError):
            return {"ok": False, "error": "Bad tile coordinates."}
        version = self._world_version(instance)
        try:
            packs = self._world_assets(instance)
            info = worldview.world_info(path, version, packs=packs)
            if not info.get("ok"):
                return worldview.public_info(info)
            tile = worldview.build_tile(path, info, tx, tz, version,
                                        packs=packs)
            return worldview.public_tile(tile, tx, tz)
        except Exception:
            log.exception("home: could not build tile %s,%s of %s",
                          tx, tz, path)
            return {"ok": False, "tile": [tx, tz],
                    "error": "Could not read this part of the world."}
