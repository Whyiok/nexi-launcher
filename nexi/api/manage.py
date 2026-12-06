"""Server bookmarks, world management, pack order and modpack updates."""

import json
import shutil
import tempfile
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

from .. import curseforge, serverlist
from ..instances import (
    instance_game_dir, read_instance, write_instance,
)
from ..logging_setup import log
from ..modpacks import _extract_zip, _zip_member_target
from ..modrinth import primary_file
from ..net import download_file
from ..util import open_in_system, pick_file, pick_save, safe_filename


def _unique_folder(folder: Path, name: str) -> Path:
    """Return ``folder/name`` or the first free ``name (2)`` variant."""
    target = folder / name
    if not target.exists():
        return target
    for index in range(2, 1000):
        target = folder / f"{name} ({index})"
        if not target.exists():
            return target
    raise RuntimeError("Too many copies of this name already exist.")


def _valid_world_name(name: str) -> bool:
    name = str(name or "")
    return bool(name) and name not in (".", "..") \
        and Path(name).name == name and "\x00" not in name


def _options_path(game_dir: Path) -> Path:
    return Path(game_dir) / "options.txt"


def _read_options_lines(path: Path):
    try:
        return path.read_text(encoding="utf-8-sig",
                              errors="replace").splitlines()
    except OSError:
        return []


def _write_options_lines(path: Path, lines):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text("\n".join(lines) + ("\n" if lines else ""),
                    encoding="utf-8")
    temp.replace(path)


def _option_value(lines, key):
    prefix = key + ":"
    for line in lines:
        if line.startswith(prefix):
            return line[len(prefix):]
    return ""


def _set_option(lines, key, value):
    """Replace one ``key:value`` line in place, or append it."""
    prefix = key + ":"
    for index, line in enumerate(lines):
        if line.startswith(prefix):
            lines[index] = prefix + value
            return lines
    lines.append(prefix + value)
    return lines


def _parse_pack_list(raw):
    text = str(raw or "").strip()
    if not text:
        return []
    try:
        value = json.loads(text)
        if isinstance(value, list):
            return [str(item) for item in value if isinstance(item, str)]
    except ValueError:
        pass
    return [item.strip().strip('"') for item in text.strip("[]").split(",")
            if item.strip().strip('"')]


def _pack_id(filename: str) -> str:
    return f"file/{filename}"


def _pack_file(identifier: str) -> str:
    text = str(identifier or "")
    return text[len("file/"):] if text.startswith("file/") else ""


class ManageApi:
    # ------------------------------------------------------------- helpers

    def _profile(self, slug=None):
        wanted = str(slug or "")
        with self._lock:
            for instance in self.instances:
                if wanted and instance.get("_slug") == wanted:
                    return instance
            if not wanted:
                return self.active_instance()
        return None

    @staticmethod
    def _game(instance):
        return instance_game_dir(instance["_root"])

    # ------------------------------------------------------------ servers

    def servers_list(self, slug=None):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        game = self._game(instance)
        entries = serverlist.read_servers(game / "servers.dat")
        return {"ok": True, "servers": entries,
                "path": str(game / "servers.dat")}

    def servers_ping(self, entries):
        """Ping a list of addresses (saved or not) in parallel."""
        addresses = []
        for item in entries or []:
            address = str(item.get("ip") if isinstance(item, dict)
                          else item or "").strip()
            if address:
                addresses.append(address)
        if not addresses:
            return {"ok": True, "results": []}
        results = [None] * len(addresses)

        def query(index, address):
            host, port = serverlist.split_address(address)
            results[index] = (serverlist.ping(host, port)
                              if host else
                              {"online": False, "motd": "", "latency": 0,
                               "players_online": 0, "players_max": 0,
                               "version": ""})

        with ThreadPoolExecutor(max_workers=min(8, len(addresses))) as pool:
            for index, address in enumerate(addresses):
                pool.submit(query, index, address)
        return {"ok": True, "results": results}

    def servers_save(self, slug, entries):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        clean = []
        seen = set()
        for item in entries or []:
            if not isinstance(item, dict):
                continue
            ip = str(item.get("ip") or "").strip()[:200]
            host, port = serverlist.split_address(ip)
            if not host:
                return {"ok": False,
                        "error": f"'{ip}' is not a valid server address."}
            key = ip.lower()
            if key in seen:
                continue
            seen.add(key)
            name = " ".join(str(item.get("name") or "").split())[:120]
            icon = str(item.get("icon") or "")
            clean.append({"name": name or ip, "ip": ip, "icon": icon,
                          "acceptTextures": bool(item.get("acceptTextures"))})
        path = self._game(instance) / "servers.dat"
        try:
            serverlist.write_servers(path, clean)
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not write servers.dat: {exc}"}
        log.info("Saved %s server(s) to %s", len(clean), path)
        return {"ok": True, "servers": clean, "path": str(path),
                "message": f"Saved {len(clean)} server(s)."}

    # ------------------------------------------------------------- worlds

    def world_action(self, slug, action, world="", name=""):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        saves = self._game(instance) / "saves"
        world = str(world or "")
        if not _valid_world_name(world) or not (saves / world).is_dir():
            return {"ok": False, "error": "That world no longer exists."}
        source = saves / world
        action = str(action or "").lower()
        try:
            if action == "delete":
                trash = Path(instance["_root"]) / "backups" / "deleted-worlds"
                trash.mkdir(parents=True, exist_ok=True)
                stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
                target = _unique_folder(trash, f"{world}-{stamp}")
                shutil.move(str(source), str(target))
                return {"ok": True,
                        "message": (f'Deleted "{world}" — a copy is in '
                                    "backups/deleted-worlds.")}
            if action == "rename":
                new_name = " ".join(str(name or "").split()).strip()
                if not _valid_world_name(new_name):
                    return {"ok": False, "error": "Enter a valid world name."}
                if new_name == world:
                    return {"ok": True, "message": "The name is unchanged."}
                target = saves / new_name
                if target.exists():
                    return {"ok": False,
                            "error": "A world with that name already exists."}
                source.rename(target)
                return {"ok": True, "world": new_name,
                        "message": f'Renamed "{world}" to "{new_name}".'}
            if action == "duplicate":
                new_name = " ".join(str(name or "").split()).strip()
                if not _valid_world_name(new_name):
                    new_name = f"{world} (copy)"
                target = _unique_folder(saves, new_name)
                shutil.copytree(source, target)
                return {"ok": True, "world": target.name,
                        "message": f'Duplicated "{world}" as '
                                   f'"{target.name}".'}
            if action == "backup":
                return self._world_backup(instance, world)
            if action == "open":
                open_in_system(source)
                return {"ok": True, "path": str(source)}
        except OSError as exc:
            log.warning("world_action %s failed: %s", action, exc)
            return {"ok": False, "error": str(exc)}
        return {"ok": False, "error": "Unknown world action."}

    def _world_backup(self, instance, world):
        game = self._game(instance)
        source = game / "saves" / world
        backups = Path(instance["_root"]) / "backups"
        backups.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        target = backups / f"world-{safe_filename(world)}-{stamp}.zip"
        files = 0
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in source.rglob("*"):
                if path.is_file():
                    archive.write(path, Path("saves") / world
                                  / path.relative_to(source))
                    files += 1
        return {"ok": True,
                "message": f'Backed up "{world}" ({files} file(s)).',
                "archive": target.name}

    def world_backups(self, slug=None):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        folder = Path(instance["_root"]) / "backups"
        entries = []
        if folder.is_dir():
            for path in sorted(folder.glob("*.zip"), reverse=True):
                try:
                    stat = path.stat()
                    with zipfile.ZipFile(path) as archive:
                        worlds = set()
                        for name in archive.namelist():
                            parts = name.replace("\\", "/").split("/")
                            if len(parts) >= 3 and parts[0] == "saves" \
                                    and parts[1]:
                                worlds.add(parts[1])
                except (OSError, zipfile.BadZipFile):
                    continue
                if not worlds:
                    continue
                entries.append({
                    "archive": path.name,
                    "size": stat.st_size,
                    "modified": datetime.fromtimestamp(
                        stat.st_mtime).isoformat(timespec="minutes"),
                    "worlds": sorted(worlds),
                })
        return {"ok": True, "backups": entries[:60]}

    def world_restore(self, slug, archive, world=""):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        backups = (Path(instance["_root"]) / "backups").resolve()
        source = (backups / Path(str(archive or "")).name)
        try:
            source.resolve().relative_to(backups)
        except (OSError, ValueError):
            return {"ok": False, "error": "That backup is not valid."}
        if not source.is_file():
            return {"ok": False, "error": "That backup no longer exists."}
        saves = self._game(instance) / "saves"
        saves.mkdir(parents=True, exist_ok=True)
        wanted = str(world or "")
        restored = []
        try:
            with zipfile.ZipFile(source) as archive_file:
                found = set()
                for name in archive_file.namelist():
                    parts = name.replace("\\", "/").split("/")
                    if len(parts) >= 3 and parts[0] == "saves" and parts[1]:
                        found.add(parts[1])
                if wanted:
                    found &= {wanted}
                if not found:
                    return {"ok": False,
                            "error": "This backup has no worlds to restore."}
                for name in sorted(found):
                    target = _unique_folder(saves, name)
                    _extract_zip(archive_file, target, f"saves/{name}",
                                 lambda text: None)
                    restored.append(target.name)
        except (OSError, zipfile.BadZipFile, RuntimeError) as exc:
            return {"ok": False, "error": str(exc) or "Restore failed."}
        return {"ok": True, "worlds": restored,
                "message": "Restored: " + ", ".join(restored)}

    def world_export(self, slug, world):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        source = self._game(instance) / "saves" / str(world or "")
        if not _valid_world_name(world) or not source.is_dir():
            return {"ok": False, "error": "That world no longer exists."}
        try:
            target = pick_save("Export world", (("Zip archive", "*.zip"),),
                               default_ext="zip",
                               initial_name=f"{world}.zip")
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        if not target:
            return {"ok": False, "cancelled": True}
        target = Path(target)
        if target.suffix.lower() != ".zip":
            target = target.with_suffix(".zip")
        try:
            with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
                for path in source.rglob("*"):
                    if path.is_file():
                        archive.write(path, Path("saves") / world
                                      / path.relative_to(source))
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True, "message": f'Exported "{world}" to {target}.'}

    def world_import(self, slug):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        try:
            picked = pick_file("Import a world",
                               (("World archives", "*.zip"), ("All files",
                                                             "*.*")))
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        if not picked:
            return {"ok": False, "cancelled": True}
        source = Path(picked)
        saves = self._game(instance) / "saves"
        saves.mkdir(parents=True, exist_ok=True)
        restored = []
        try:
            with zipfile.ZipFile(source) as archive:
                names = [name.replace("\\", "/")
                         for name in archive.namelist()]
                worlds = sorted({
                    parts[1] for parts in (name.split("/") for name in names)
                    if len(parts) >= 3 and parts[0] == "saves" and parts[1]
                })
                if worlds:
                    for name in worlds:
                        target = _unique_folder(saves, name)
                        _extract_zip(archive, target, f"saves/{name}",
                                     lambda text: None)
                        restored.append(target.name)
                elif "level.dat" in names:
                    target = _unique_folder(saves, source.stem or "World")
                    _extract_zip(archive, target, "", lambda text: None)
                    restored.append(target.name)
                else:
                    tops = {name.split("/")[0] for name in names
                            if "/" in name}
                    if len(tops) == 1:
                        top = next(iter(tops))
                        if f"{top}/level.dat" in names:
                            target = _unique_folder(saves, top)
                            _extract_zip(archive, target, f"{top}/",
                                         lambda text: None)
                            restored.append(target.name)
            if not restored:
                return {"ok": False,
                        "error": "This archive does not contain a world."}
        except (OSError, zipfile.BadZipFile, RuntimeError) as exc:
            return {"ok": False, "error": str(exc) or "Import failed."}
        return {"ok": True, "worlds": restored,
                "message": "Imported: " + ", ".join(restored)}

    # -------------------------------------------------------------- packs

    def packs_state(self, slug=None):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        game = self._game(instance)
        lines = _read_options_lines(_options_path(game))
        enabled = _parse_pack_list(_option_value(lines, "resourcePacks"))
        incompatible = set(_parse_pack_list(
            _option_value(lines, "incompatibleResourcePacks")))
        installed = []
        folder = game / "resourcepacks"
        if folder.is_dir():
            try:
                installed = sorted(
                    (path.name for path in folder.iterdir()
                     if (path.is_file() and path.suffix.lower() in
                         (".zip", ".jar")) or path.is_dir()),
                    key=str.lower)
            except OSError:
                installed = []
        order = []
        for identifier in enabled:
            filename = _pack_file(identifier)
            if filename:
                order.append({"file": filename,
                              "incompatible": identifier in incompatible})
        shaders = []
        shader_dir = game / "shaderpacks"
        if shader_dir.is_dir():
            try:
                shaders = sorted(
                    (path.name for path in shader_dir.iterdir()
                     if path.is_file() and path.suffix.lower() in
                     (".zip", ".jar")),
                    key=str.lower)
            except OSError:
                shaders = []
        return {
            "ok": True,
            "order": order,
            "installed": installed,
            "shaders": shaders,
            "shader": self._active_shader(game),
        }

    @staticmethod
    def _shader_properties(game: Path):
        config = Path(game) / "config"
        for name in ("iris.properties", "oculus.properties"):
            path = config / name
            if path.is_file():
                return path
        return config / "iris.properties"

    def _active_shader(self, game):
        path = self._shader_properties(game)
        try:
            for line in path.read_text(encoding="utf-8",
                                       errors="replace").splitlines():
                if line.startswith("shaderPack="):
                    return line.split("=", 1)[1].strip()
        except OSError:
            pass
        return ""

    def packs_save(self, slug, kind, entries):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        game = self._game(instance)
        kind = str(kind or "resourcepack")
        entries = [entry for entry in entries or [] if isinstance(entry, dict)]
        try:
            if kind == "shader":
                active = ""
                for entry in entries:
                    if entry.get("enabled"):
                        active = str(entry.get("file") or "")
                path = self._shader_properties(game)
                lines = _read_options_lines(path)
                lines = _set_option(lines, "shaderPack", active)
                if entries and not active:
                    # Iris uses an empty value for "shaders disabled".
                    lines = _set_option(lines, "shaderPackEnabled", "false")
                elif active:
                    lines = _set_option(lines, "shaderPackEnabled", "true")
                _write_options_lines(path, lines)
                return {"ok": True,
                        "message": (f"Shader set to {active}." if active
                                    else "Shaders disabled.")}

            path = _options_path(game)
            lines = _read_options_lines(path)
            current = _parse_pack_list(_option_value(lines, "resourcePacks"))
            builtins = [item for item in current
                        if not item.startswith("file/")]
            enabled = [item for item in current if item.startswith("file/")]
            enabled_set = set(enabled)
            picked = []
            for entry in entries:
                filename = str(entry.get("file") or "")
                if filename and entry.get("enabled"):
                    identifier = _pack_id(filename)
                    if identifier not in picked:
                        picked.append(identifier)
            new_list = builtins + picked
            incompatible = [item for item in _parse_pack_list(
                _option_value(lines, "incompatibleResourcePacks"))
                if item in set(picked)]
            lines = _set_option(
                lines, "resourcePacks",
                json.dumps(new_list, ensure_ascii=False, separators=(",", ":")))
            if incompatible or _option_value(lines,
                                             "incompatibleResourcePacks"):
                lines = _set_option(
                    lines, "incompatibleResourcePacks",
                    json.dumps(incompatible, ensure_ascii=False,
                               separators=(",", ":")))
            _write_options_lines(path, lines)
            enabled_set = set(picked)
            return {"ok": True, "enabled": len(enabled_set),
                    "message": (f"{len(enabled_set)} resource pack(s) enabled.")}
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not save the pack list: {exc}"}

    # ----------------------------------------------------------- modpacks

    def modpack_status(self, slug=None):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        meta = instance.get("modpack")
        if not isinstance(meta, dict) or not meta.get("project_id"):
            return {"ok": True, "tracked": False}
        source = str(meta.get("source") or "modrinth")
        project = str(meta.get("project_id") or "")
        installed_id = str(meta.get("version_id") or "")
        try:
            versions = self._versions(source, project, "", "", "modpack")
        except Exception as exc:
            return {"ok": False, "tracked": True,
                    "error": f"Could not check for updates: {exc}"}
        latest = versions[0] if versions else None
        update = bool(latest and str(latest.get("id") or "") != installed_id)
        return {
            "ok": True,
            "tracked": True,
            "name": str(meta.get("name") or instance.get("name") or ""),
            "source": source,
            "installed": {
                "version_id": installed_id,
                "version_number": str(meta.get("version_number") or ""),
            },
            "latest": {
                "version_id": str(latest.get("id") or "") if latest else "",
                "version_number": str(latest.get("version_number") or "")
                if latest else "",
                "date": str(latest.get("date_published") or "")[:10]
                if latest else "",
                "changelog": str(latest.get("changelog") or "")[:4000]
                if latest else "",
            },
            "update_available": update,
        }

    def modpack_update(self, slug=None):
        instance = self._profile(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        meta = instance.get("modpack")
        if not isinstance(meta, dict) or not meta.get("project_id"):
            return {"ok": False,
                    "error": "This profile was not installed from a modpack."}
        source = str(meta.get("source") or "modrinth")
        project = str(meta.get("project_id") or "")
        installed_id = str(meta.get("version_id") or "")
        try:
            versions = self._versions(source, project, "", "", "modpack")
        except Exception as exc:
            return {"ok": False, "error": f"Could not check for updates: {exc}"}
        version = next((item for item in versions
                        if str(item.get("id") or "") != installed_id), None)
        if version is None:
            return {"ok": True, "up_to_date": True,
                    "message": "This modpack is up to date."}
        file = primary_file(version)
        if file is None:
            return {"ok": False, "error": "This version has no download."}
        name = safe_filename(file.get("filename") or "modpack.mrpack")
        icon_url = meta.get("icon_url") or ""
        if not icon_url and source == "curseforge":
            icon_url = curseforge.curseforge_icon(project)
        self._status("modpack", f"Downloading {name}…")
        with tempfile.TemporaryDirectory(prefix="nexi-pack-update-") as tmp:
            target = Path(tmp) / name
            try:
                download_file(file["url"], target)
            except Exception as exc:
                return {"ok": False,
                        "error": f"Could not download the update: {exc}"}
            self._status("modpack", "Installing the new modpack version…")
            payload = {
                "source": source,
                "project_id": project,
                "version_id": str(version.get("id") or ""),
                "version_number": str(version.get("version_number") or ""),
                "name": str(meta.get("name") or instance.get("name") or ""),
                "icon_url": icon_url,
                "updated_from": instance.get("_slug", ""),
            }
            result = self.import_modpack(str(target), icon_url=icon_url,
                                         modpack=payload)
        if not result or not result.get("ok"):
            return result or {"ok": False, "error": "Update failed."}
        new_slug = str((result.get("state") or {}).get("selected") or "")
        copied = self._copy_worlds(instance["_root"], new_slug)
        message = str(result.get("message") or "Modpack updated.")
        if copied:
            message += (" Worlds, options and server bookmarks were copied "
                        f"into the new profile ({copied} world(s)).")
        return {"ok": True, "message": message, "state": result.get("state"),
                "slug": new_slug}

    def _copy_worlds(self, old_root, new_slug):
        new = self._profile(new_slug)
        if new is None:
            return 0
        old_game = instance_game_dir(Path(old_root))
        new_game = self._game(new)
        worlds = 0
        try:
            saves = old_game / "saves"
            if saves.is_dir():
                destination = new_game / "saves"
                destination.mkdir(parents=True, exist_ok=True)
                for world in saves.iterdir():
                    if not world.is_dir() or not (world / "level.dat").is_file():
                        continue
                    target = _unique_folder(destination, world.name)
                    shutil.copytree(world, target)
                    worlds += 1
            for name in ("options.txt", "servers.dat"):
                source = old_game / name
                if source.is_file():
                    shutil.copy2(source, new_game / name)
        except OSError as exc:
            log.warning("modpack update: could not copy profile data: %s", exc)
        return worlds
