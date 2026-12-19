"""Content browser actions (mods, packs, shaders, worlds)."""

import logging
import tempfile
from pathlib import Path

from ..curseforge import (
    CurseForgeError, curseforge_icon, curseforge_project,
    curseforge_versions, search_curseforge,
)
from ..instances import (
    PACK_DIRS, PACK_LABELS, installed_mod_entry, installed_pack_entry,
    instance_pack_dir, mod_state_entry, read_packs_state,
    sync_datapacks_to_worlds, write_packs_state,
)
from ..modrinth import (
    mod_versions, modrinth_get, primary_file, search_modrinth,
)
from ..net import download_file
from ..util import open_in_system, safe_filename


class ContentApi:
    @staticmethod
    def _content_kind(kind):
        kind = str(kind or "mod")
        return kind if kind in ("mod", "resourcepack", "shader", "datapack",
                                "modpack") else "mod"

    @staticmethod
    def _content_source(source):
        return ("curseforge"
                if str(source or "").strip().lower() == "curseforge"
                else "modrinth")

    @staticmethod
    def _versions(source, project, game, loader, kind):
        if source == "curseforge":
            return curseforge_versions(project, game, loader, kind)
        return mod_versions(project, game, loader, kind)

    def content_search(self, kind, query="", loader="any", offset=0,
                       game_version=None, source="modrinth"):
        kind = self._content_kind(kind)
        source = self._content_source(source)
        try:
            offset = max(0, int(offset or 0))
        except (TypeError, ValueError):
            offset = 0
        game = ""
        if game_version is None:
            # Legacy callers: derive the filters from the selected profile.
            if kind != "modpack":
                instance, game, detected = self._instance_game()
                if instance is None:
                    return {"hits": [], "game": "", "loader": str(loader or "any"),
                            "total": 0, "offset": offset,
                            "error": "No profile selected."}
                if kind == "mod" and detected == "any":
                    return {"hits": [], "game": game,
                            "loader": str(loader or "any"), "kind": kind,
                            "total": 0, "offset": offset,
                            "error": ("This profile has no mod loader — install "
                                      "Fabric, Forge or NeoForge first.")}
        else:
            # The browser passes explicit filters; "" means no version filter.
            game = str(game_version or "")
            if kind != "modpack" and self.active_instance() is None:
                return {"hits": [], "game": game, "loader": str(loader or "any"),
                        "total": 0, "offset": offset,
                        "error": "No profile selected."}
        loader = str(loader or "any")
        try:
            if source == "curseforge":
                hits, total = search_curseforge(
                    str(query or ""), game, loader, kind, offset=offset)
            else:
                hits, total = search_modrinth(
                    str(query or ""), game, loader, kind, offset=offset)
        except CurseForgeError as exc:
            return {"hits": [], "game": game, "loader": loader, "kind": kind,
                    "source": source, "total": 0, "offset": offset,
                    "error": str(exc)}
        except Exception as exc:
            return {"hits": [], "game": game, "loader": loader,
                    "kind": kind, "source": source, "total": 0,
                    "offset": offset, "error": f"Search failed: {exc}"}
        return {
            "hits": [self._search_hit(hit, kind, source) for hit in hits],
            "game": game, "loader": loader, "kind": kind, "source": source,
            "total": total, "offset": offset, "error": "",
        }

    @staticmethod
    def _search_hit(hit, kind, source):
        categories = hit.get("categories")
        if not isinstance(categories, list):
            categories = []
        versions = hit.get("versions")
        if not isinstance(versions, list):
            versions = []
        license_value = hit.get("license")
        if isinstance(license_value, dict):
            license_value = license_value.get("name") or license_value.get("id") or ""
        if source == "modrinth":
            updated = hit.get("date_modified") or ""
            published = hit.get("date_created") or ""
            followers = hit.get("follows") or 0
        else:
            updated = hit.get("updated") or ""
            published = hit.get("published") or ""
            followers = 0
        try:
            downloads = int(hit.get("downloads") or 0)
        except (TypeError, ValueError):
            downloads = 0
        try:
            followers = int(followers or 0)
        except (TypeError, ValueError):
            followers = 0
        return {
            "project_id": str(hit.get("project_id") or ""),
            "slug": str(hit.get("slug") or ""),
            "title": str(hit.get("title") or kind),
            "downloads": downloads,
            "followers": followers,
            "author": str(hit.get("author") or ""),
            "description": str(hit.get("description") or ""),
            "icon_url": str(hit.get("icon_url") or ""),
            "source": str(hit.get("source") or source),
            "categories": [str(item) for item in categories if item],
            "versions": [str(item) for item in versions if item],
            "updated": str(updated or ""),
            "published": str(published or ""),
            "license": str(license_value or ""),
        }

    @staticmethod
    def _safe_int(value):
        try:
            return int(value or 0)
        except (TypeError, ValueError):
            return 0

    def content_status(self, kind, project_id, loader="any", slug=None,
                       instance_slug=None):
        kind = self._content_kind(kind)
        instance, _game, _loader = self._instance_game(instance_slug)
        if instance is None:
            return {"installed": False}
        root = instance["_root"]
        project = str(project_id or "")
        if kind == "mod":
            entry = installed_mod_entry(root, project, str(slug or ""))
        elif kind in PACK_DIRS:
            entry = installed_pack_entry(root, kind, project, str(slug or ""))
        else:
            entry = {}
        return {
            "installed": bool(entry),
            "filename": str(entry.get("filename") or ""),
            "version_id": str(entry.get("version_id") or ""),
            "version_number": str(entry.get("version_number") or ""),
        }

    def content_details(self, kind, project_id, loader="any", slug=None,
                        game_version=None, source="modrinth",
                        instance_slug=None):
        """Project page record for the details pane and the full-page view."""
        kind = self._content_kind(kind)
        source = self._content_source(source)
        project = str(project_id or "")
        result = {
            "ok": True,
            "project_id": project,
            "source": source,
            "title": "",
            "slug": str(slug or ""),
            "author": "",
            "description": "",
            "body": "",
            "icon_url": "",
            "categories": [],
            "loaders": [],
            "game_versions": [],
            "downloads": 0,
            "followers": 0,
            "license": "",
            "license_url": "",
            "updated": "",
            "published": "",
            "links": {},
            "gallery": [],
            "version": "",
            "error": "",
        }
        if not project:
            result["ok"] = False
            result["error"] = "No project selected."
            return result
        _instance, profile_game, _detected = self._instance_game(instance_slug)
        game = str(game_version or "") or profile_game or ""
        loader = str(loader or "any")
        if source == "curseforge":
            self._curseforge_details(result, kind, project, game, loader)
        else:
            self._modrinth_details(result, project)
        try:
            if kind == "mod" and hasattr(self, "_versions_for_profile"):
                versions = self._versions_for_profile(source, project, game,
                                                      loader)
            else:
                versions = self._versions(source, project, game, loader, kind)
            if versions:
                result["version"] = str(
                    versions[0].get("version_number")
                    or versions[0].get("name") or "")
        except Exception as exc:
            logging.debug("Content version lookup failed: %s", exc)
        return result

    @classmethod
    def _modrinth_details(cls, result, project):
        try:
            record = modrinth_get(f"/project/{project}", timeout=30)
        except Exception as exc:
            result["error"] = str(exc)
            return
        if not isinstance(record, dict):
            return
        license_info = (record.get("license")
                        if isinstance(record.get("license"), dict) else {})
        loader_names = {
            "fabric", "forge", "quilt", "neoforge", "fabric-loader",
            "forge-loader", "neoforge-loader", "quilt-loader", "liteloader",
            "rift", "modloader", "minecraft", "paper", "purpur", "spigot",
            "bukkit", "folia", "velocity", "bungeecord", "waterfall",
        }
        raw_categories = record.get("categories")
        if not isinstance(raw_categories, list):
            raw_categories = []
        extra_categories = record.get("additional_categories")
        if isinstance(extra_categories, list):
            raw_categories = raw_categories + extra_categories
        categories = []
        for item in raw_categories:
            name = str(item or "").strip()
            if (not name or name.lower() in loader_names
                    or name in categories):
                continue
            categories.append(name)
        versions = []
        for item in record.get("game_versions") or []:
            name = str(item or "").strip()
            if name and name not in versions:
                versions.append(name)
        slug = str(record.get("slug") or result.get("slug") or "")
        project_type = str(record.get("project_type") or "mod")
        links = {}
        if slug:
            links["site"] = f"https://modrinth.com/{project_type}/{slug}"
        for key, field in (
                ("source", "source_url"), ("issues", "issues_url"),
                ("wiki", "wiki_url"), ("discord", "discord_url")):
            value = str(record.get(field) or "").strip()
            if value:
                links[key] = value
        gallery = []
        for item in record.get("gallery") or []:
            if not isinstance(item, dict):
                continue
            url = str(item.get("url") or item.get("raw_url") or "").strip()
            if not url:
                continue
            gallery.append({
                "url": url,
                "title": str(item.get("title") or ""),
                "description": str(item.get("description") or ""),
            })
        raw_loaders = record.get("loaders")
        if not isinstance(raw_loaders, list):
            raw_loaders = []
        result.update({
            "title": str(record.get("title") or ""),
            "slug": slug,
            "description": str(record.get("description") or ""),
            "body": str(record.get("body") or ""),
            "icon_url": str(record.get("icon_url") or ""),
            "categories": categories,
            "loaders": [str(item) for item in raw_loaders if item],
            "game_versions": versions,
            "downloads": cls._safe_int(record.get("downloads")),
            "followers": cls._safe_int(record.get("followers")),
            "license": str(license_info.get("name")
                           or license_info.get("id") or ""),
            "license_url": str(license_info.get("url") or ""),
            "updated": str(record.get("updated") or ""),
            "published": str(record.get("published") or ""),
            "links": links,
            "gallery": gallery,
        })

    @classmethod
    def _curseforge_details(cls, result, kind, project, game, loader):
        record = {}
        try:
            record = curseforge_project(project, timeout=30)
        except Exception:
            record = {}
        if not isinstance(record, dict) or not record:
            # No API key: the keyless mirror still knows the summary, icon,
            # downloads and supported versions of the project.
            try:
                hits, _total = search_curseforge(project, game, loader, kind)
            except Exception as exc:
                result["error"] = str(exc)
                return
            if hits:
                hit = hits[0]
                result.update({
                    "title": str(hit.get("title") or ""),
                    "slug": str(hit.get("slug") or ""),
                    "description": str(hit.get("description") or ""),
                    "icon_url": str(hit.get("icon_url") or ""),
                    "categories": list(hit.get("categories") or []),
                    "game_versions": list(hit.get("versions") or []),
                    "downloads": cls._safe_int(hit.get("downloads")),
                    "updated": str(hit.get("updated") or ""),
                    "published": str(hit.get("published") or ""),
                    "license": str(hit.get("license") or ""),
                })
            return
        authors = record.get("authors") or []
        author = ""
        if authors and isinstance(authors[0], dict):
            author = str(authors[0].get("name") or "")
        logo = record.get("logo") if isinstance(record.get("logo"), dict) else {}
        categories = []
        for raw in record.get("categories") or []:
            if not isinstance(raw, dict):
                continue
            name = str(raw.get("name") or "").strip()
            if name and name not in categories:
                categories.append(name)
        loaders = []
        game_versions = []
        loader_labels = {"forge", "fabric", "quilt", "neoforge"}
        for raw in record.get("gameVersions") or []:
            name = str(raw or "").strip()
            if not name:
                continue
            low = name.lower()
            if low in loader_labels or low.endswith("-loader") or "loader" in low:
                if low not in loaders:
                    loaders.append(low)
            elif name not in game_versions:
                game_versions.append(name)
        license_info = record.get("license")
        license_name = ""
        license_url = ""
        if isinstance(license_info, dict):
            license_name = str(license_info.get("name") or "")
            license_url = str(license_info.get("url") or "")
        elif isinstance(license_info, str):
            license_name = license_info
        links_raw = (record.get("links")
                     if isinstance(record.get("links"), dict) else {})
        links = {}
        for key, field in (
                ("site", "websiteUrl"), ("source", "sourceUrl"),
                ("issues", "issuesUrl"), ("wiki", "wikiUrl")):
            value = str(links_raw.get(field) or "").strip()
            if value:
                links[key] = value
        gallery = []
        for item in record.get("screenshots") or []:
            if not isinstance(item, dict):
                continue
            url = str(item.get("url") or item.get("thumbnailUrl")
                      or "").strip()
            if url:
                gallery.append({
                    "url": url,
                    "title": str(item.get("title") or ""),
                    "description": str(item.get("description") or ""),
                })
        result.update({
            "title": str(record.get("name") or ""),
            "slug": str(record.get("slug") or result.get("slug") or ""),
            "author": author,
            "description": str(record.get("summary") or ""),
            "icon_url": str(logo.get("thumbnailUrl") or logo.get("url")
                            or ""),
            "categories": categories,
            "loaders": loaders,
            "game_versions": game_versions,
            "downloads": cls._safe_int(record.get("downloadCount")),
            "license": license_name,
            "license_url": license_url,
            "updated": str(record.get("dateModified") or ""),
            "published": str(record.get("dateReleased") or ""),
            "links": links,
            "gallery": gallery,
        })

    def content_open_url(self, url=""):
        value = str(url or "").strip()
        if not value.lower().startswith(("http://", "https://")):
            return {"ok": False, "error": "Only web links can be opened."}
        try:
            open_in_system(value)
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True}

    def content_install(self, kind, project_id, loader="any", slug=None,
                        game_version=None, source="modrinth",
                        instance_slug=None, title="", icon_url=""):
        kind = self._content_kind(kind)
        source = self._content_source(source)
        if kind == "mod":
            return self.mods_install(project_id, loader, slug, game_version,
                                     source, instance_slug)
        if kind == "modpack":
            return self.modpack_install(project_id, slug, source)
        return self.pack_install(kind, project_id, loader, slug, game_version,
                                 source, instance_slug, title, icon_url)

    def content_uninstall(self, kind, project_id, filename=None,
                          instance_slug=None):
        kind = self._content_kind(kind)
        if kind == "mod":
            return self.mods_uninstall(project_id, filename, instance_slug)
        if kind in PACK_DIRS:
            return self.pack_uninstall(kind, project_id, filename,
                                       instance_slug)
        return {"ok": False,
                "error": "Modpacks are profiles — remove the profile instead."}

    def content_update(self, kind, project_id, loader="any", slug=None,
                       game_version=None, source="modrinth",
                       instance_slug=None):
        kind = self._content_kind(kind)
        source = self._content_source(source)
        if kind == "mod":
            return self.mods_update(project_id, loader, slug, game_version,
                                    source, instance_slug)
        if kind in PACK_DIRS:
            return self.pack_update(kind, project_id, loader, slug,
                                    game_version, source, instance_slug)
        return {"ok": False, "error": "Modpacks are installed as profiles."}

    def pack_install(self, kind, project_id, loader="any", slug=None,
                     game_version=None, source="modrinth", instance_slug=None,
                     title="", icon_url=""):
        source = self._content_source(source)
        instance, profile_game, _detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if kind not in PACK_DIRS:
            return {"ok": False, "error": "Unknown pack type."}
        loader = str(loader or "any")
        game = str(game_version or "") or profile_game
        root = instance["_root"]
        reservation = self._content_task_start("packs", root, kind)
        folder = instance_pack_dir(root, kind)
        project = str(project_id or "")
        label = PACK_LABELS.get(kind, "pack")
        where = f"Minecraft {game}" if game else "this version"
        try:
            versions = self._versions(source, project, game, loader, kind)
            if not versions:
                return {"ok": False,
                        "error": f"No {label} files for {where}."}
            version = versions[0]
            file = primary_file(version)
            if file is None:
                return {"ok": False,
                        "error": f"This {label} has no downloadable file."}
            target = folder / safe_filename(
                file.get("filename") or "pack.zip")
            if target.is_file():
                message = f"{target.name} is already installed."
            else:
                self._status("mods", f"Downloading {target.name}…")
                self._event("busy", task="packs", on=True,
                            label=f"Downloading {target.name}")
                folder.mkdir(parents=True, exist_ok=True)
                download_file(file["url"], target)
                message = f"Installed {target.name}."
            with self._lock:
                state = read_packs_state(root)
                bucket = state.get(kind)
                if not isinstance(bucket, dict):
                    bucket = {}
                bucket[project] = mod_state_entry(
                    version, file, project, slug=str(slug or ""),
                    title=str(title or version.get("name") or ""),
                    source=source, icon_url=icon_url)
                state[kind] = bucket
                write_packs_state(root, state)
            if kind == "datapack":
                sync_datapacks_to_worlds(root)
            self._status("mods", message)
            return {"ok": True, "message": message}
        except Exception as exc:
            message = f"Install failed: {exc}"
            self._status("mods", message, error=True)
            return {"ok": False, "error": message}
        finally:
            self._content_task_finish(reservation)

    def pack_uninstall(self, kind, project_id, filename=None,
                       instance_slug=None):
        instance, _game, _loader = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if kind not in PACK_DIRS:
            return {"ok": False, "error": "Unknown pack type."}
        root = instance["_root"]
        reservation = self._content_task_start("packs", root, kind)
        try:
            folder = instance_pack_dir(root, kind)
            project = str(project_id or "")
            with self._lock:
                state = read_packs_state(root)
                bucket = state.get(kind)
                bucket = bucket if isinstance(bucket, dict) else {}
                entry = bucket.get(project)
                entry = entry if isinstance(entry, dict) else {}
                target_name = str(entry.get("filename") or filename or "")
            target = folder / safe_filename(target_name) if target_name else None
            if target is None:
                return {"ok": False,
                        "error": "This pack is not installed in this profile."}
            try:
                if target.is_file():
                    target.unlink()
            except OSError as exc:
                message = f"Could not delete {target.name}: {exc}"
                self._status("mods", message, error=True)
                return {"ok": False, "error": message}
            with self._lock:
                state = read_packs_state(root)
                bucket = state.get(kind)
                bucket = bucket if isinstance(bucket, dict) else {}
                for pid, value in list(bucket.items()):
                    if (pid == project or (isinstance(value, dict)
                                           and value.get("filename")
                                           == target.name)):
                        bucket.pop(pid, None)
                state[kind] = bucket
                write_packs_state(root, state)
            if kind == "datapack":
                sync_datapacks_to_worlds(root)
            message = f"Removed {target.name}."
            self._status("mods", message)
            return {"ok": True, "message": message}
        finally:
            self._content_task_finish(reservation)

    def pack_update(self, kind, project_id, loader="any", slug=None,
                    game_version=None, source="modrinth", instance_slug=None):
        source = self._content_source(source)
        instance, profile_game, _detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if kind not in PACK_DIRS:
            return {"ok": False, "error": "Unknown pack type."}
        loader = str(loader or "any")
        game = str(game_version or "") or profile_game
        root = instance["_root"]
        reservation = self._content_task_start("packs", root, kind)
        folder = instance_pack_dir(root, kind)
        project = str(project_id or "")
        label = PACK_LABELS.get(kind, "pack")
        where = f"Minecraft {game}" if game else "this version"
        try:
            with self._lock:
                entry = installed_pack_entry(root, kind, project,
                                             str(slug or ""))
            if not entry:
                return {"ok": False,
                        "error": f"This {label} is not installed in this profile."}
            source = self._content_source(entry.get("source") or source)
            versions = self._versions(source, project, game, loader, kind)
            if not versions:
                return {"ok": False,
                        "error": f"No {label} files for {where}."}
            latest = versions[0]
            file = primary_file(latest)
            if file is None:
                return {"ok": False,
                        "error": f"This {label} has no downloadable file."}
            old_name = safe_filename(entry.get("filename") or "")
            same = (str(entry.get("version_id") or "")
                    == str(latest.get("id") or ""))
            if same and old_name and (folder / old_name).is_file():
                message = f"{old_name} is already up to date."
                self._status("mods", message)
                return {"ok": True, "unchanged": True, "message": message}
            target = folder / safe_filename(
                file.get("filename") or "pack.zip")
            self._status("mods", f"Downloading {target.name}…")
            self._event("busy", task="packs", on=True,
                        label=f"Downloading {target.name}")
            folder.mkdir(parents=True, exist_ok=True)
            download_file(file["url"], target)
            if old_name and old_name != target.name:
                try:
                    (folder / old_name).unlink()
                except OSError:
                    pass
            with self._lock:
                state = read_packs_state(root)
                bucket = state.get(kind)
                if not isinstance(bucket, dict):
                    bucket = {}
                bucket[project] = mod_state_entry(
                    latest, file, project,
                    slug=str(slug or entry.get("slug") or ""),
                    title=str(entry.get("title") or ""), source=source,
                    icon_url=str(entry.get("icon_url") or ""))
                state[kind] = bucket
                write_packs_state(root, state)
            if kind == "datapack":
                sync_datapacks_to_worlds(root)
            version = (latest.get("version_number")
                       or latest.get("name") or target.name)
            message = f"Updated to {version}."
            self._status("mods", message)
            return {"ok": True, "message": message}
        except Exception as exc:
            message = f"Update failed: {exc}"
            self._status("mods", message, error=True)
            return {"ok": False, "error": message}
        finally:
            self._content_task_finish(reservation)

    def modpack_install(self, project_id, slug=None, source="modrinth"):
        source = self._content_source(source)
        project = str(project_id or "")
        try:
            versions = self._versions(source, project, "", "", "modpack")
            if not versions:
                return {"ok": False,
                        "error": "No downloadable modpack versions found."}
            version = versions[0]
            file = primary_file(version)
            if file is None:
                return {"ok": False,
                        "error": "This modpack has no downloadable file."}
            if (source != "curseforge"
                    and not str(file.get("filename", "")).lower()
                    .endswith(".mrpack")):
                candidates = [item for item in version.get("files") or []
                              if str(item.get("filename", "")).lower()
                              .endswith(".mrpack")]
                if candidates:
                    file = candidates[0]
            name = safe_filename(file.get("filename") or (
                "modpack.zip" if source == "curseforge"
                else "modpack.mrpack"))
            icon_url = ""
            if source == "curseforge":
                icon_url = curseforge_icon(project)
            else:
                # The .mrpack has no artwork; Modrinth serves the icon.
                try:
                    project_info = modrinth_get(f"/project/{project}",
                                                timeout=30)
                    if isinstance(project_info, dict):
                        icon_url = str(project_info.get("icon_url") or "")
                except Exception as exc:
                    logging.debug("Modpack icon lookup failed: %s", exc)
            self._status("mods", f"Downloading {name}…")
            self._event("busy", task="modpack", on=True,
                        label=f"Downloading {name}")
            with tempfile.TemporaryDirectory(prefix="launcher-pack-") as tmp:
                target = Path(tmp) / name
                download_file(file["url"], target)
                meta = {
                    "source": source,
                    "project_id": project,
                    "version_id": str(version.get("id") or ""),
                    "version_number": str(version.get("version_number") or ""),
                    "name": str(version.get("name") or project),
                    "icon_url": icon_url,
                }
                return self.import_modpack(str(target), icon_url=icon_url,
                                           modpack=meta)
        except Exception as exc:
            message = f"Could not install the modpack: {exc}"
            self._status("mods", message, error=True)
            return {"ok": False, "error": message}
