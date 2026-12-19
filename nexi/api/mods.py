"""Modrinth mod install / update / uninstall actions."""

import re
import time

from ..curseforge import (
    curseforge_versions, resolve_curseforge_dependency, resolve_manifest_file,
)
from ..instances import (
    JAR_IMPLICIT_DEPENDS, installed_mod_entry, instance_base_version,
    instance_contents, instance_mods_dir, mod_state_entry,
    profile_loader_version, read_ignored_conflicts, read_modrinth_cache,
    read_mods_state, resolve_mod_file, write_ignored_conflicts,
    write_modrinth_cache, write_mods_state,
)
from ..modrinth import (
    mod_versions, modrinth_get, primary_file, required_dependencies,
    resolve_dependency, search_modrinth,
)
from ..net import download_file
from ..util import safe_filename
from ..version_range import (
    is_release_version, matches_any, version_variants,
)
from ..versions import detect_loader, load_version, version_meta


def _mod_version_key(mod):
    """Numeric part of a jar's declared version, for duplicate ranking."""
    return tuple(int(part) for part in
                 re.findall(r"\d+", str(mod.get("version") or "")))


def resolve_modrinth_project(mod_id, game, loader):
    """Best-effort Modrinth project for a mod id declared inside a jar.

    Modrinth slugs usually match the mod id (``fabric-api``), so a direct
    lookup is tried first; otherwise the search results are matched by slug or
    by title, never by a random first hit.
    """
    candidate = str(mod_id or "").strip()
    if not candidate:
        return None
    try:
        project = modrinth_get(f"/project/{candidate}")
    except Exception:
        project = None
    if isinstance(project, dict) and project.get("id"):
        return {"id": str(project.get("id")),
                "slug": str(project.get("slug") or candidate),
                "title": str(project.get("title") or candidate)}
    try:
        hits, _total = search_modrinth(candidate, game, loader)
    except Exception:
        return None
    wanted = re.sub(r"[^a-z0-9]+", "", candidate.lower())
    if not wanted:
        return None
    for hit in hits:
        slug = re.sub(r"[^a-z0-9]+", "", str(hit.get("slug") or "").lower())
        if slug == wanted:
            return {"id": str(hit.get("project_id") or ""),
                    "slug": str(hit.get("slug") or ""),
                    "title": str(hit.get("title") or candidate)}
    for hit in hits:
        title = re.sub(r"[^a-z0-9]+", "", str(hit.get("title") or "").lower())
        if wanted in title:
            return {"id": str(hit.get("project_id") or ""),
                    "slug": str(hit.get("slug") or ""),
                    "title": str(hit.get("title") or candidate)}
    return None


class ModsApi:
    def _instance_game(self, instance_slug=None):
        if instance_slug:
            instance = next((item for item in self.instances
                             if item.get("_slug") == str(instance_slug)), None)
        else:
            instance = self.active_instance()
        if instance is None:
            return None, "", "any"
        try:
            game = instance_base_version(instance)
        except Exception:
            game = str(instance.get("version", ""))
        try:
            detected = detect_loader(
                load_version(version_meta(str(instance.get("version", "")))))
        except Exception:
            detected = "any"
        return instance, game, detected

    def mods_search(self, query, loader):
        instance, game, _detected = self._instance_game()
        if instance is None:
            return {"hits": [], "error": "No profile selected."}
        loader = str(loader or "any")
        try:
            hits, total = search_modrinth(str(query or ""), game, loader)
        except Exception as exc:
            return {"hits": [], "game": game, "loader": loader, "total": 0,
                    "error": f"Search failed: {exc}"}
        return {
            "hits": [{
                "project_id": hit.get("project_id", ""),
                "slug": hit.get("slug", ""),
                "title": hit.get("title", "mod"),
                "downloads": hit.get("downloads", 0),
                "author": hit.get("author") or "",
                "description": hit.get("description", ""),
                "icon_url": hit.get("icon_url") or "",
            } for hit in hits],
            "game": game, "loader": loader, "total": total, "error": "",
        }

    @staticmethod
    def _mod_source(source):
        return ("curseforge"
                if str(source or "").strip().lower() == "curseforge"
                else "modrinth")

    @classmethod
    def _mod_versions(cls, source, project, game, loader):
        if source == "curseforge":
            return curseforge_versions(project, game, loader, "mod")
        return mod_versions(project, game, loader)

    @staticmethod
    def _catalogue_id(project):
        """True when ``project`` is a real catalogue id, not a local handle."""
        value = str(project or "").strip()
        return bool(value) and not value.lower().startswith("file:")

    @staticmethod
    def _base_mod_name(filename):
        name = str(filename or "")
        return name[:-len(".disabled")] if name.lower().endswith(
            ".disabled") else name

    def _profile_loader(self, loader, detected):
        """Installed-mod actions always use the profile's real loader.

        Callers may hand over a full profile id such as
        ``fabric-loader-0.20.1-26.3``; the catalogue only understands the
        loader family, so it is reduced to ``fabric``/``forge``/``neoforge``.
        """
        value = str(loader or "").strip().lower()
        detected = str(detected or "").strip().lower()
        if not value or value == "any":
            value = detected
        for family, words in (
                ("neoforge", ("neoforge",)),
                ("fabric", ("fabric",)),
                ("quilt", ("quilt",)),
                ("forge", ("forge",))):
            if any(word in value for word in words):
                return family
        # An unknown label is replaced by the profile's own loader rather than
        # being passed to the catalogue, which would answer with nothing.
        return detected or value or "any"

    def _versions_for_profile(self, source, project, game, loader):
        """Compatible versions, with a safe fallback for universal jars.

        Asking Modrinth for the exact loader can hide a mod that ships one
        universal jar for every loader. Only versions that list the profile's
        loader (or no loader at all) are accepted in the fallback, so a
        Forge-only build is never offered to a Fabric profile.
        """
        versions = self._mod_versions(source, project, game, loader)
        if versions or source != "modrinth":
            return versions
        family = self._loader_family(loader)
        if not family or family == "any":
            return versions
        try:
            broad = self._mod_versions(source, project, game, "any")
        except Exception:
            return versions
        return [version for version in broad
                if not version.get("loaders")
                or family in {self._loader_family(item)
                              for item in version.get("loaders") or []}]

    def _ensure_entry_project(self, root, project, entry, game, loader,
                              mods=None):
        """Give a hand-moved or shared-build jar a real catalogue identity.

        Shared builds record files as ``file:<sha1>`` and jars that were
        copied between profiles may carry no project at all. In both cases the
        project is looked up from the jar's own mod id, remembered in
        ``installed_mods.json`` and returned, so update and version actions
        keep working.
        """
        project = str(project or "")
        entry = dict(entry) if isinstance(entry, dict) else {}
        if self._catalogue_id(project):
            return project, entry
        filename = str(entry.get("filename") or "")
        base = self._base_mod_name(filename)
        if not base:
            return project, entry
        if mods is None:
            try:
                mods = instance_contents(root).get("mods") or []
            except OSError:
                mods = []
        mod = next((item for item in mods
                    if self._base_mod_name(item.get("filename")) == base),
                   None)
        if mod is None:
            return project, entry
        mod_id = str(mod.get("mod_id") or "").strip()
        if not mod_id:
            return project, entry
        found = resolve_modrinth_project(mod_id, game, loader)
        if not found or not found.get("id"):
            return project, entry
        pid = str(found["id"])
        if pid == project:
            return project, entry
        record = dict(entry)
        record.update({
            "filename": base,
            "project_id": pid,
            "slug": str(found.get("slug") or entry.get("slug") or ""),
            "title": str(found.get("title") or entry.get("title")
                         or mod.get("title") or ""),
            "source": "modrinth",
        })
        # The old version id belonged to another project (or to a shared
        # build file), so it cannot be compared with catalogue versions.
        record["version_id"] = ""
        record["version_number"] = (str(entry.get("version_number") or "")
                                    or str(mod.get("version") or ""))
        state = read_mods_state(root)
        if project:
            state.pop(project, None)
        state[pid] = record
        try:
            write_mods_state(root, state)
        except OSError:
            pass
        return pid, record

    def mods_install(self, project_id, loader, slug=None, game_version=None,
                     source="modrinth", instance_slug=None):
        source = self._mod_source(source)
        instance, profile_game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if detected == "any":
            return {"ok": False,
                    "error": ("This profile has no mod loader — install "
                              "Fabric, Forge or NeoForge first.")}
        loader = self._profile_loader(loader, detected)
        game = profile_game or str(game_version or "")
        root = instance["_root"]
        reservation = self._content_task_start("mods", root, "mods")
        mods_dir = instance_mods_dir(root)
        where = f"Minecraft {game}" if game else "this version"
        try:
            versions = self._versions_for_profile(source, str(project_id), game,
                                                 loader)
            if not versions:
                suffix = "" if loader == "any" else f" ({loader})"
                return {"ok": False, "error": f"No files for {where}{suffix}."}
            state = read_mods_state(root)
            pending = [versions[0]]
            handled = set()
            installed = []
            while pending and len(handled) < 25:
                version = pending.pop(0)
                project = version.get("project_id") or project_id
                if project in handled:
                    continue
                handled.add(project)
                file = primary_file(version)
                if file is None:
                    continue
                target = mods_dir / safe_filename(
                    file.get("filename", "mod.jar"))
                existing = resolve_mod_file(mods_dir, target.name)
                if existing is not None:
                    if existing.name != target.name:
                        # It was switched off by the user; installing the mod
                        # again means they want it on.
                        existing.rename(target)
                        installed.append(f"{target.name} (enabled)")
                    else:
                        installed.append(f"{target.name} (already in mods)")
                else:
                    self._status("mods", f"Downloading {target.name}…")
                    self._event("busy", task="mods", on=True,
                                label=f"Downloading {target.name}")
                    mods_dir.mkdir(parents=True, exist_ok=True)
                    download_file(file["url"], target)
                    installed.append(target.name)
                state[str(project)] = mod_state_entry(
                    version, file, project,
                    slug=slug if str(project) == str(project_id) else "",
                    source=source)
                for dep in required_dependencies(version):
                    dep_version = (
                        resolve_curseforge_dependency(dep, game, loader)
                        if source == "curseforge"
                        else resolve_dependency(dep, game, loader))
                    if dep_version is not None:
                        pending.append(dep_version)
            if state:
                write_mods_state(root, state)
            if installed:
                message = "Installed: " + ", ".join(installed)
                self._status("mods", message)
                return {"ok": True, "message": message}
            return {"ok": False,
                    "error": "No downloadable files found for this mod."}
        except Exception as exc:
            message = f"Install failed: {exc}"
            self._status("mods", message, error=True)
            return {"ok": False, "error": message}
        finally:
            self._content_task_finish(reservation)

    def mods_status(self, project_id, slug=None):
        instance = self.active_instance()
        if instance is None:
            return {"installed": False}
        entry = installed_mod_entry(instance["_root"], str(project_id or ""),
                                    str(slug or ""))
        return {
            "installed": bool(entry),
            "filename": str(entry.get("filename") or ""),
            "version_id": str(entry.get("version_id") or ""),
            "version_number": str(entry.get("version_number") or ""),
        }

    def mods_uninstall(self, project_id, filename=None, instance_slug=None):
        instance, _game, _loader = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        root = instance["_root"]
        reservation = self._content_task_start("mods", root, "mods")
        try:
            mods_dir = instance_mods_dir(root)
            state = read_mods_state(root)
            project = str(project_id or "")
            entry = state.get(project)
            entry = entry if isinstance(entry, dict) else {}
            target_name = str(entry.get("filename") or filename or "")
            target = (resolve_mod_file(mods_dir, target_name)
                      if target_name else None)
            if target is None:
                return {"ok": False,
                        "error": "This mod is not installed in this profile."}
            try:
                target.unlink()
            except OSError as exc:
                message = f"Could not delete {target.name}: {exc}"
                self._status("mods", message, error=True)
                return {"ok": False, "error": message}
            for pid, value in list(state.items()):
                if (pid == project or (isinstance(value, dict)
                                       and value.get("filename") in (
                                           target.name,
                                           target.name + ".disabled"))):
                    state.pop(pid, None)
            write_mods_state(root, state)
            message = f"Removed {target.name}."
            self._status("mods", message)
            return {"ok": True, "message": message}
        finally:
            self._content_task_finish(reservation)

    def mods_update(self, project_id, loader, slug=None, game_version=None,
                    source="modrinth", instance_slug=None):
        source = self._mod_source(source)
        instance, profile_game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if detected == "any":
            return {"ok": False,
                    "error": ("This profile has no mod loader — install "
                              "Fabric, Forge or NeoForge first.")}
        root = instance["_root"]
        reservation = self._content_task_start("mods", root, "mods")
        loader = self._profile_loader(loader, detected)
        # The profile is the source of truth: callers used to hand over a full
        # profile id ("fabric-loader-0.20.1-26.3"), which no catalogue knows,
        # so every update looked like "no compatible versions".
        game = profile_game or str(game_version or "")
        mods_dir = instance_mods_dir(root)
        project = str(project_id or "")
        where = f"Minecraft {game}" if game else "this version"
        try:
            entry = installed_mod_entry(root, project, str(slug or ""))
            if not entry:
                return {"ok": False,
                        "error": "This mod is not installed in this profile."}
            project, entry = self._ensure_entry_project(
                root, project, entry, game, loader)
            name = entry.get("title") or "This mod"
            if not self._catalogue_id(project):
                return {"ok": False,
                        "error": (f"{name} is not linked to Modrinth, so no "
                                  "update can be found for it.")}
            source = self._mod_source(entry.get("source") or source)
            versions = self._versions_for_profile(source, project, game,
                                                  loader)
            if not versions:
                suffix = (f" for the {loader} loader"
                          if loader != "any" else "")
                return {"ok": False,
                        "error": (f"No compatible versions of {name} for "
                                  f"{where}{suffix} were found.")}
            latest = versions[0]
            file = primary_file(latest)
            if file is None:
                return {"ok": False,
                        "error": "This mod has no downloadable file."}
            same = (str(entry.get("version_id") or "")
                    == str(latest.get("id") or ""))
            if same and resolve_mod_file(mods_dir, entry["filename"]) is not None:
                message = f"{name} is already up to date."
                self._status("mods", message)
                return {"ok": True, "unchanged": True, "message": message}
            target = mods_dir / safe_filename(file.get("filename", "mod.jar"))
            self._status("mods", f"Downloading {target.name}…")
            self._event("busy", task="mods", on=True,
                        label=f"Downloading {target.name}")
            mods_dir.mkdir(parents=True, exist_ok=True)
            download_file(file["url"], target)
            old_name = safe_filename(entry.get("filename") or "")
            if old_name and old_name != target.name:
                old_path = resolve_mod_file(mods_dir, old_name)
                if old_path is not None:
                    try:
                        old_path.unlink()
                    except OSError:
                        pass
            state = read_mods_state(root)
            state[project] = mod_state_entry(
                latest, file, project,
                slug=str(slug or entry.get("slug") or ""),
                title=str(entry.get("title") or ""), source=source)
            write_mods_state(root, state)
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

    def mods_update_all(self, loader, instance_slug=None):
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if detected == "any":
            return {"ok": False,
                    "error": ("This profile has no mod loader — install "
                              "Fabric, Forge or NeoForge first.")}
        loader = self._profile_loader(loader, detected)
        root = instance["_root"]
        reservation = self._content_task_start("mods", root, "mods")
        try:
            mods_dir = instance_mods_dir(root)
            try:
                contents = instance_contents(root)
            except OSError:
                contents = {"mods": []}
            state, _linked = self._link_untracked(
                root, contents.get("mods") or [], game, loader)
            # Shared builds store ``file:<sha1>`` ids; a moved jar can also be
            # tracked without a catalogue project. Resolve both before asking
            # for versions, otherwise every such mod looks unsupported.
            for project, entry in list(state.items()):
                if not isinstance(entry, dict) or not entry.get("filename"):
                    continue
                self._ensure_entry_project(root, project, entry, game, loader,
                                           contents.get("mods") or [])
            state = read_mods_state(root)
            tracked = []
            for project, entry in state.items():
                if not isinstance(entry, dict) or not entry.get("filename"):
                    continue
                if resolve_mod_file(mods_dir, entry["filename"]) is not None:
                    tracked.append((project, entry))
            if not tracked:
                return {"ok": False,
                        "error": "No tracked mods in this profile yet — install "
                                 "a mod first."}
            updated, skipped, failed = [], [], []
            for position, (project, entry) in enumerate(tracked, 1):
                name = str(entry.get("title") or entry.get("filename"))
                self._status(
                    "mods", f"Checking {name} ({position}/{len(tracked)})…")
                try:
                    if not self._catalogue_id(project):
                        failed.append(
                            f"{name}: not linked to Modrinth")
                        continue
                    source = self._mod_source(entry.get("source"))
                    versions = self._versions_for_profile(
                        source, project, game, loader)
                    if not versions:
                        failed.append(
                            f"{name}: no compatible versions for this profile")
                        continue
                    latest = versions[0]
                    file = primary_file(latest)
                    if file is None:
                        failed.append(f"{name}: no downloadable file")
                        continue
                    old_name = safe_filename(entry.get("filename") or "")
                    same = (str(entry.get("version_id") or "")
                            == str(latest.get("id") or ""))
                    if same and resolve_mod_file(mods_dir, old_name) is not None:
                        skipped.append(name)
                        continue
                    target = mods_dir / safe_filename(
                        file.get("filename", "mod.jar"))
                    self._status("mods", f"Downloading {target.name}…")
                    self._event("busy", task="mods", on=True,
                                label=f"Downloading {target.name}")
                    mods_dir.mkdir(parents=True, exist_ok=True)
                    download_file(file["url"], target)
                    if old_name and old_name != target.name:
                        old_path = resolve_mod_file(mods_dir, old_name)
                        if old_path is not None:
                            try:
                                old_path.unlink()
                            except OSError:
                                pass
                    state[project] = mod_state_entry(
                        latest, file, project,
                        slug=str(entry.get("slug") or ""),
                        title=str(entry.get("title") or ""), source=source)
                    updated.append(name)
                except Exception as exc:
                    failed.append(f"{name}: {exc}")
            write_mods_state(root, state)
            parts = [f"Updated {len(updated)} mod(s)"]
            if skipped:
                parts.append(f"{len(skipped)} already up to date")
            if failed:
                parts.append(f"{len(failed)} failed")
            message = " — ".join(parts) + "."
            if failed:
                message += " " + "; ".join(failed[:3])
            self._status("mods", message, error=bool(failed))
            return {"ok": True, "message": message, "updated": len(updated),
                    "skipped": len(skipped), "failed": len(failed)}
        finally:
            self._content_task_finish(reservation)

    @staticmethod
    def _mod_file_for(source, project, version):
        """Primary downloadable file of one mod version, or None."""
        if source == "curseforge":
            version_id = str(version.get("id") or "")
            if not version_id:
                return None
            resolved = resolve_manifest_file(project, version_id)
            if not resolved:
                return None
            return {"url": resolved["url"],
                    "filename": resolved["filename"],
                    "size": int(resolved.get("filesize") or 0)}
        return primary_file(version)

    def _link_untracked(self, root, mods, game, loader,
                        budget_seconds=12.0):
        """Give hand-copied jars a catalogue identity so they stay updatable.

        A jar moved in by hand (or moved between profiles) is not in
        ``installed_mods.json``, so it had no project id and could not be
        updated or version-switched. Files downloaded through the launcher are
        already tracked; for everything else the project is resolved from the
        jar's mod id and remembered, exactly like a catalogue install.
        """
        state = read_mods_state(root)
        mods_dir = instance_mods_dir(root)
        cache = read_modrinth_cache(root)
        files = cache["files"] if isinstance(cache.get("files"), dict) else {}
        projects = cache["projects"] if isinstance(cache.get("projects"), dict) else {}
        changed = False
        cache_changed = False
        linked = 0
        taken = set()
        for entry in state.values():
            if not isinstance(entry, dict):
                continue
            name = str(entry.get("filename") or "")
            if name and resolve_mod_file(mods_dir, name) is not None:
                taken.add(name.lower())
        deadline = time.monotonic() + budget_seconds
        for mod in mods:
            if mod.get("tracked"):
                continue
            filename = str(mod.get("filename") or "")
            lowered = filename.lower()
            base = filename[:-len(".disabled")] if lowered.endswith(
                ".disabled") else filename
            if not base or base.lower() in taken:
                continue
            pid = str(mod.get("project_id")
                      or files.get(filename) or files.get(base) or "")
            if not pid and mod.get("mod_id") \
                    and time.monotonic() < deadline:
                project = resolve_modrinth_project(
                    str(mod["mod_id"]), game, loader)
                if project and project.get("id"):
                    pid = str(project["id"])
                    projects.setdefault(pid, {
                        "title": str(project.get("title") or ""),
                        "slug": str(project.get("slug") or ""),
                        "icon_url": "",
                    })
                    cache_changed = True
            if not pid or pid in state:
                continue
            info = projects.get(pid) if isinstance(projects.get(pid), dict) else {}
            state[pid] = mod_state_entry(
                {"id": "", "version_number": str(mod.get("version") or ""),
                 "name": str(mod.get("title") or "")},
                {"filename": base}, pid,
                slug=str(info.get("slug") or mod.get("slug") or ""),
                title=str(info.get("title") or mod.get("title") or ""),
                source="modrinth")
            files[filename] = pid
            taken.add(base.lower())
            changed = True
            linked += 1
            cache_changed = True
        if changed:
            write_mods_state(root, state)
        if cache_changed:
            write_modrinth_cache(root, cache)
        return state, linked

    def mods_check_updates(self, loader="any", instance_slug=None):
        """Compare every tracked mod with the newest compatible version."""
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected.", "mods": []}
        root = instance["_root"]
        mods_dir = instance_mods_dir(root)
        loader = self._profile_loader(loader, detected)
        try:
            contents = instance_contents(root)
        except OSError:
            contents = {"mods": []}
        state, linked = self._link_untracked(
            root, contents.get("mods") or [], game, loader)
        for project, entry in list(state.items()):
            if not isinstance(entry, dict) or not entry.get("filename"):
                continue
            pid, fixed = self._ensure_entry_project(
                root, project, entry, game, loader, contents.get("mods") or [])
            if pid != project:
                linked += 1
                state.pop(project, None)
                state[pid] = fixed
        enabled_by_file = {
            self._base_mod_name(mod.get("filename")): mod.get("enabled")
            is not False for mod in contents.get("mods") or []}
        result = []
        tracked = [(project, entry) for project, entry in state.items()
                   if isinstance(entry, dict) and entry.get("filename")
                   and resolve_mod_file(mods_dir, entry["filename"]) is not None]
        for project, entry in tracked:
            name = str(entry.get("title") or entry.get("filename"))
            base = self._base_mod_name(entry.get("filename"))
            row = {
                "filename": str(entry.get("filename") or ""),
                "project_id": str(project),
                "title": name,
                "source": self._mod_source(entry.get("source")),
                "slug": str(entry.get("slug") or ""),
                "installed_version": str(entry.get("version_number") or ""),
                "installed_version_id": str(entry.get("version_id") or ""),
                "latest_version": "",
                "latest_version_id": "",
                "enabled": enabled_by_file.get(base, True),
                "update_available": False,
                "error": "",
            }
            if not self._catalogue_id(project):
                row["error"] = ("This mod is not linked to a catalogue, so "
                                "updates cannot be checked.")
                result.append(row)
                continue
            try:
                versions = self._versions_for_profile(
                    row["source"], project, game, loader)
                if not versions:
                    row["error"] = ("No compatible versions for this "
                                    "profile.")
                    result.append(row)
                    continue
                latest = versions[0]
                latest_id = str(latest.get("id") or "")
                latest_file = primary_file(latest)
                latest_name = self._base_mod_name(
                    (latest_file or {}).get("filename") or "")
                installed_id = row["installed_version_id"]
                installed_name = base
                row["latest_version_id"] = latest_id
                row["latest_version"] = str(
                    latest.get("version_number") or latest.get("name") or "")
                # Without a recorded version id fall back to the filename and
                # version number so a freshly downloaded file is not reported
                # as outdated.
                changed = bool(latest_id and installed_id
                               and latest_id != installed_id)
                if not installed_id:
                    changed = bool(
                        (latest_name and latest_name != installed_name)
                        or (row["latest_version"]
                            and row["installed_version"]
                            and row["latest_version"]
                            != row["installed_version"]))
                row["update_available"] = changed
            except Exception as exc:
                row["error"] = str(exc)
            result.append(row)
        available = sum(1 for row in result
                        if row["update_available"] and row.get("enabled"))
        return {"ok": True, "mods": result, "available": available,
                "linked": linked, "game": game, "loader": loader, "error": ""}

    def mods_versions_available(self, project_id, loader="any",
                                source="modrinth", instance_slug=None,
                                filename=None):
        """Compatible versions of one catalogue mod for the version picker."""
        source = self._mod_source(source)
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected.", "versions": []}
        loader = self._profile_loader(loader, detected)
        project = str(project_id or "")
        if not self._catalogue_id(project):
            if not filename:
                return {"ok": False,
                        "error": "This mod is not linked to a catalogue, so "
                                 "its versions cannot be listed.",
                        "versions": []}
            found = self.mods_find_source(str(filename), instance_slug)
            if not found.get("ok"):
                return {"ok": False,
                        "error": str(found.get("error")
                                     or "This mod is not linked to a "
                                        "catalogue."),
                        "versions": []}
            project = str(found.get("project_id") or "")
            source = self._mod_source(found.get("source") or source)
        entry = read_mods_state(instance["_root"]).get(project) or {}
        if not isinstance(entry, dict):
            entry = {}
        project, entry = self._ensure_entry_project(
            instance["_root"], project, entry, game, loader)
        if not project:
            return {"ok": False,
                    "error": "This mod is not linked to a catalogue, so its "
                             "versions cannot be listed.",
                    "versions": []}
        current_id = str(entry.get("version_id") or "")
        current_name = self._base_mod_name(entry.get("filename") or "")
        try:
            versions = self._versions_for_profile(source, project, game,
                                                  loader)
        except Exception as exc:
            return {"ok": False, "error": str(exc), "versions": [],
                    "game": game, "loader": loader}
        rows = []
        for version in versions[:60]:
            file = primary_file(version)
            version_id = str(version.get("id") or "")
            rows.append({
                "version_id": version_id,
                "version_number": str(version.get("version_number")
                                      or version.get("name") or ""),
                "name": str(version.get("name") or ""),
                "date_published": str(version.get("date_published") or ""),
                "version_type": str(version.get("version_type") or ""),
                "filename": str((file or {}).get("filename") or ""),
                "size": int((file or {}).get("size") or 0),
                "installed": bool(
                    (current_id and version_id == current_id)
                    or (not current_id and file
                        and (file or {}).get("filename") == current_name)),
            })
        return {"ok": True, "versions": rows, "game": game, "loader": loader,
                "source": source, "error": ""}

    def mods_change_version(self, project_id, version_id, loader="any",
                            slug=None, source="modrinth", instance_slug=None,
                            filename=None):
        """Replace the installed mod file with another catalogue version."""
        source = self._mod_source(source)
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        if detected == "any":
            return {"ok": False,
                    "error": ("This profile has no mod loader — install "
                              "Fabric, Forge or NeoForge first.")}
        loader = self._profile_loader(loader, detected)
        project = str(project_id or "")
        version_id = str(version_id or "")
        if not version_id:
            return {"ok": False, "error": "Pick a version to install."}
        if not self._catalogue_id(project):
            found = self.mods_find_source(str(filename or ""), instance_slug)
            if not found.get("ok"):
                return {"ok": False,
                        "error": str(found.get("error")
                                     or "This mod is not linked to a "
                                        "catalogue.")}
            project = str(found.get("project_id") or "")
            source = self._mod_source(found.get("source") or source)
        if not project:
            return {"ok": False, "error": "Pick a version to install."}
        root = instance["_root"]
        reservation = self._content_task_start("mods", root, "mods")
        try:
            mods_dir = instance_mods_dir(root)
            state = read_mods_state(root)
            entry = state.get(project)
            entry = entry if isinstance(entry, dict) else {}
            versions = self._versions_for_profile(source, project, game,
                                                  loader)
            version = next((item for item in versions
                            if str(item.get("id") or "") == version_id), None)
            if version is None and source == "modrinth":
                version = modrinth_get(f"/version/{version_id}")
            if not isinstance(version, dict):
                return {"ok": False,
                        "error": "That version is no longer available for this "
                                 "profile."}
            file = self._mod_file_for(source, project, version)
            if not file or not file.get("filename"):
                return {"ok": False,
                        "error": "That version has no downloadable file."}
            target = mods_dir / safe_filename(file["filename"])
            old_name = safe_filename(entry.get("filename") or filename or "")
            old_path = resolve_mod_file(mods_dir, old_name) if old_name else None
            if old_path is not None and old_path.name in (
                    target.name, target.name + ".disabled"):
                label = str(version.get("version_number")
                            or version.get("name") or target.name)
                message = f"Already on {label}."
                self._status("mods", message)
                return {"ok": True, "message": message, "unchanged": True}
            self._status("mods", f"Downloading {target.name}…")
            self._event("busy", task="mods", on=True,
                        label=f"Downloading {target.name}")
            mods_dir.mkdir(parents=True, exist_ok=True)
            download_file(file["url"], target)
            if old_path is not None and old_path.name != target.name:
                try:
                    old_path.unlink()
                except OSError:
                    pass
            state[project] = mod_state_entry(
                version, file, project,
                slug=str(slug or entry.get("slug") or ""),
                title=str(entry.get("title") or ""), source=source)
            write_mods_state(root, state)
            label = str(version.get("version_number")
                        or version.get("name") or target.name)
            message = f"Switched to {label}."
            self._status("mods", message)
            return {"ok": True, "message": message,
                    "version": label, "filename": target.name}
        except Exception as exc:
            message = f"Could not change the version: {exc}"
            self._status("mods", message, error=True)
            return {"ok": False, "error": message}
        finally:
            self._content_task_finish(reservation)

    # --------------------------------------------------- enable / disable mods

    @staticmethod
    def _set_mod_enabled(mods_dir, filename, enabled):
        """Rename ``x.jar`` <-> ``x.jar.disabled``.

        Minecraft only loads ``.jar`` files, so switching a mod off is just a
        rename — nothing is downloaded and the file stays for later.
        """
        path = resolve_mod_file(mods_dir, filename)
        if path is None:
            return None, "This mod is not installed in this profile."
        name = path.name
        lower = name.lower()
        if enabled and lower.endswith(".jar.disabled"):
            target = path.with_name(name[:-len(".disabled")])
        elif not enabled and lower.endswith(".jar"):
            target = path.with_name(name + ".disabled")
        else:
            return path, "unchanged"
        if target.exists():
            return None, f"{target.name} already exists in the mods folder."
        try:
            path.rename(target)
        except OSError as exc:
            return None, f"Could not rename {name}: {exc}"
        return target, "changed"

    def mods_toggle(self, filename, enabled=True, instance_slug=None):
        """Switch one installed mod on or off without deleting it."""
        instance, _game, _loader = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        root = instance["_root"]
        wanted = str(enabled).strip().lower() not in ("false", "0", "off", "no")
        reservation = self._content_task_start("mods", root, "mods")
        try:
            mods_dir = instance_mods_dir(root)
            path, note = self._set_mod_enabled(mods_dir, str(filename or ""),
                                               wanted)
            if path is None:
                self._status("mods", note, error=True)
                return {"ok": False, "error": note}
            title = path.name
            if title.lower().endswith(".disabled"):
                title = title[:-len(".disabled")]
            if note == "unchanged":
                message = f"{title} is already {'on' if wanted else 'off'}."
            else:
                message = f"{'Enabled' if wanted else 'Disabled'} {title}."
            self._status("mods", message)
            return {"ok": True, "message": message, "filename": path.name,
                    "enabled": wanted, "changed": note == "changed"}
        finally:
            self._content_task_finish(reservation)

    # ------------------------------------------------------- conflict checks

    _LOADER_FAMILY = {"quilt": "fabric"}

    @classmethod
    def _loader_family(cls, loader):
        value = str(loader or "").strip().lower()
        return cls._LOADER_FAMILY.get(value, value)

    def mods_conflicts(self, instance_slug=None):
        """Why this profile could fail to start, judged from the jars alone."""
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected.",
                    "problems": []}
        root = instance["_root"]
        game = str(game or "")
        profile_loader = self._loader_family(detected)
        try:
            contents = instance_contents(root)
        except OSError as exc:
            return {"ok": False, "error": f"Could not read the mods folder: {exc}",
                    "problems": []}
        mods = [mod for mod in (contents.get("mods") or [])
                if mod.get("enabled") is not False]
        all_mods = list(contents.get("mods") or [])
        problems = []
        loader_key = str(detected or "").strip().lower()
        loader_version = profile_loader_version(
            str(instance.get("version") or ""), loader_key, game)

        # 1. Two jars claiming the same mod id.
        by_id = {}
        for mod in mods:
            mod_id = str(mod.get("mod_id") or "").strip().lower()
            if not mod_id:
                continue
            by_id.setdefault(mod_id, []).append(mod)
        for mod_id, group in sorted(by_id.items()):
            if len(group) < 2:
                continue
            group = sorted(
                group,
                key=lambda mod: (
                    matches_any(game, mod.get("minecraft") or [])
                    if game[:1].isdigit() else 1,
                    self._loader_family(mod.get("loader")) == profile_loader,
                    _mod_version_key(mod),
                    int(mod.get("mtime") or 0),
                    int(mod.get("size") or 0)),
                reverse=True)
            keep = group[0]
            extras = [str(mod.get("filename")) for mod in group[1:]]
            label = str(keep.get("title") or keep.get("filename") or mod_id)
            problems.append({
                "id": f"duplicate:{mod_id}",
                "kind": "duplicate",
                "severity": "error",
                "title": f"{label} is installed more than once",
                "detail": ("Several jars provide the same mod id. Minecraft "
                           "loads one of them at random and usually crashes. "
                           f"Keeping {keep.get('filename')}."),
                "files": [str(mod.get("filename")) for mod in group],
                "keep": str(keep.get("filename")),
                "disable": extras,
            })

        # 2. A jar built for another loader.
        for mod in mods:
            if mod.get("broken"):
                problems.append({
                    "id": f"broken:{mod.get('filename')}",
                    "kind": "broken",
                    "severity": "warning",
                    "title": f"{mod.get('title') or mod.get('filename')} has "
                             "no readable mod metadata",
                    "detail": ("The jar contains no fabric.mod.json, "
                               "mods.toml or neoforge.mods.toml, so no loader "
                               "can start it. It may be a pack renamed to "
                               ".jar, an empty download, or a broken file."),
                    "files": [str(mod.get("filename"))],
                    "disable": [str(mod.get("filename"))],
                })
        for mod in mods:
            jar_loader = self._loader_family(mod.get("loader"))
            if not jar_loader or not profile_loader or profile_loader == "any":
                continue
            loader_labels = {"fabric": "Fabric", "quilt": "Quilt",
                             "forge": "Forge", "neoforge": "NeoForge"}
            if jar_loader != profile_loader:
                problems.append({
                    "id": f"loader:{mod.get('filename')}",
                    "kind": "loader",
                    "severity": "error",
                    "title": f"{mod.get('title') or mod.get('filename')} is a "
                             f"{loader_labels.get(jar_loader, jar_loader)} mod",
                    "detail": ("This profile runs "
                               f"{loader_labels.get(profile_loader, profile_loader)}"
                               ". The mod loader will ignore or reject this jar, "
                               "and a wrong loader usually stops the game from "
                               "starting."),
                    "files": [str(mod.get("filename"))],
                    "disable": [str(mod.get("filename"))],
                })
                continue
            # A correct-loader jar can still demand a newer loader build.
            ranges = [str(item) for item in (mod.get("loader_range") or [])
                      if str(item).strip()]
            if ranges and loader_version and not matches_any(
                    loader_version, ranges):
                label = loader_labels.get(profile_loader, profile_loader)
                problems.append({
                    "id": f"loader_version:{mod.get('filename')}",
                    "kind": "loader_version",
                    "severity": "warning",
                    "title": (f"{mod.get('title') or mod.get('filename')} "
                              f"needs another {label} loader"),
                    "detail": (f"The jar requires {label} "
                               + " or ".join(ranges[:3])
                               + f", but this profile runs {loader_version}."),
                    "files": [str(mod.get("filename"))],
                    "disable": [str(mod.get("filename"))],
                })

        # 3. The jar does not list the profile's Minecraft version. Only real
        # release numbers are checked: snapshot and preview names compare
        # differently and produced false conflicts.
        if is_release_version(game):
            for mod in mods:
                ranges = [str(item) for item in (mod.get("minecraft") or [])
                          if str(item).strip()]
                if not ranges or matches_any(game, ranges):
                    continue
                problems.append({
                    "id": f"version:{mod.get('filename')}",
                    "kind": "version",
                    "severity": "warning",
                    "title": f"{mod.get('title') or mod.get('filename')} may "
                             f"not support Minecraft {game}",
                    "detail": ("The jar's metadata declares "
                               + ", ".join(ranges[:4])
                               + f" while the profile runs {game}."),
                    "files": [str(mod.get("filename"))],
                    "disable": [str(mod.get("filename"))],
                })

        # 4. Dependencies: installed at all, switched on, and at a version the
        # dependent mod accepts.
        provided = {str(mod.get("mod_id") or "").strip().lower()
                    for mod in mods}
        provider_by_id = {}
        for mod in mods:
            mod_id = str(mod.get("mod_id") or "").strip().lower()
            if mod_id:
                provider_by_id[mod_id] = mod
        for mod in mods:
            provided.update(str(item).strip().lower()
                            for item in (mod.get("provides") or [])
                            if str(item).strip())
        provided |= JAR_IMPLICIT_DEPENDS
        disabled_providers = {}
        for mod in all_mods:
            if mod.get("enabled") is not False:
                continue
            ids = {str(mod.get("mod_id") or "").strip().lower()}
            ids.update(str(item).strip().lower()
                       for item in (mod.get("provides") or []))
            for dep_id in ids:
                if dep_id:
                    disabled_providers.setdefault(dep_id, []).append(
                        str(mod.get("filename")))
        for mod in mods:
            if not str(mod.get("mod_id") or "").strip():
                continue
            missing, off = [], []
            for dep in mod.get("depends") or []:
                dep = str(dep or "").strip().lower()
                if not dep or dep in provided or dep in missing or dep in off:
                    continue
                if dep in disabled_providers:
                    off.append(dep)
                else:
                    missing.append(dep)
            if not missing and not off:
                pass
            else:
                enable = []
                for dep in off:
                    for name in disabled_providers.get(dep, []):
                        if name not in enable:
                            enable.append(name)
                parts = []
                if missing:
                    parts.append("Required but not installed: "
                                 + ", ".join(missing[:6]))
                if off:
                    parts.append("Required but switched off: "
                                 + ", ".join(off[:6]))
                if missing and off:
                    parts.append("Switch the installed jars back on and "
                                 "install the rest.")
                elif missing:
                    parts.append("Install the library mods, or switch this "
                                 "mod off until you do.")
                else:
                    parts.append("Switch the installed library back on.")
                problems.append({
                    "id": ("dependency:" if missing
                           else "dependency_off:") + str(mod.get("filename")),
                    "kind": "dependency" if missing else "dependency_off",
                    "severity": "error",
                    "title": (f"{mod.get('title') or mod.get('filename')} is "
                              "missing a dependency" if missing else
                              f"{mod.get('title') or mod.get('filename')} "
                              "needs a mod that is switched off"),
                    "detail": " ".join(parts),
                    "files": [str(mod.get("filename"))],
                    "missing": missing,
                    "off": off,
                    "enable": enable,
                    "disable": [str(mod.get("filename"))] if missing else [],
                })
            # Version ranges declared on a dependency. Only the provider's own
            # mod id is checked: bundled (JiJ) modules carry no version of
            # their own here, so guessing would produce false warnings.
            for dep, ranges in (mod.get("depends_versions") or {}).items():
                dep = str(dep).strip().lower()
                provider = provider_by_id.get(dep)
                if provider is None or not ranges:
                    continue
                installed_version = str(provider.get("jar_version")
                                        or provider.get("version") or "")
                if not installed_version:
                    continue
                options = version_variants(installed_version) or {
                    installed_version}
                if any(matches_any(option, ranges) for option in options):
                    continue
                problems.append({
                    "id": f"depversion:{mod.get('filename')}:{dep}",
                    "kind": "dependency_version",
                    "severity": "warning",
                    "title": (f"{mod.get('title') or mod.get('filename')} "
                              f"needs another version of {dep}"),
                    "detail": (f"Needs {dep} " + " or ".join(
                        str(item) for item in ranges[:4])
                        + f", but {installed_version} is installed in "
                        + str(provider.get("filename")) + "."),
                    "files": [str(mod.get("filename")),
                              str(provider.get("filename"))],
                    "dependency": dep,
                    "required": [str(item) for item in ranges[:4]],
                    "installed": installed_version,
                    "provider": str(provider.get("filename")),
                    "disable": [],
                })

        # Conflicts the user asked to ignore stay out of the badge and the
        # "fix all" set, but are returned so the pane can offer a restore.
        ignored_ids = set(read_ignored_conflicts(root))
        live_ids = {str(item.get("id")) for item in problems}
        stale = ignored_ids - live_ids
        if stale:
            ignored_ids -= stale
            try:
                write_ignored_conflicts(root, ignored_ids)
            except OSError:
                pass
        visible = [item for item in problems
                   if str(item.get("id")) not in ignored_ids]
        ignored = [item for item in problems
                   if str(item.get("id")) in ignored_ids]
        count_error = sum(1 for item in visible
                          if item["severity"] == "error")
        return {
            "ok": True, "problems": visible, "ignored": ignored,
            "ignored_count": len(ignored), "game": game,
            "loader": profile_loader, "checked": len(mods),
            "counts": {"all": len(visible), "error": count_error,
                       "warning": len(visible) - count_error},
            "error": "",
        }

    def mods_ignore_conflict(self, problem_id, ignored=True,
                             instance_slug=None):
        """Hide one conflict card for this profile, or bring it back."""
        instance, _game, _loader = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        report = self.mods_conflicts(instance_slug)
        if not report.get("ok"):
            return report
        wanted = str(problem_id or "").strip()
        known = {str(item.get("id")): item
                 for item in (report.get("problems") or [])
                 + (report.get("ignored") or [])}
        problem = known.get(wanted)
        if problem is None or not wanted:
            return {"ok": False,
                    "error": "This conflict is no longer in the profile."}
        root = instance["_root"]
        ids = set(read_ignored_conflicts(root))
        if ignored:
            ids.add(wanted)
        else:
            ids.discard(wanted)
        try:
            write_ignored_conflicts(root, ids)
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not save the ignored conflict: {exc}"}
        label = str(problem.get("title") or wanted)
        message = (f"Ignoring {label}." if ignored
                   else f"Showing {label} again.")
        self._status("mods", message)
        return {"ok": True, "message": message, "id": wanted,
                "ignored": bool(ignored)}

    def mods_fix_conflicts(self, kinds=None, instance_slug=None):
        """Switch off the jars behind the safe-to-fix conflicts."""
        instance, _game, _loader = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        report = self.mods_conflicts(instance_slug)
        if not report.get("ok"):
            return report
        wanted = {str(kind).lower() for kind in (kinds or []) if str(kind)}
        todo = [problem for problem in report.get("problems") or []
                if (not wanted or problem.get("kind") in wanted)
                and problem.get("disable")]
        if not todo:
            message = "Nothing to fix automatically."
            self._status("mods", message)
            return {"ok": True, "message": message, "disabled": [], "failed": []}
        root = instance["_root"]
        reservation = self._content_task_start("mods", root, "mods")
        disabled, failed = [], []
        try:
            mods_dir = instance_mods_dir(root)
            for problem in todo:
                for name in problem.get("disable") or []:
                    path, note = self._set_mod_enabled(mods_dir, name, False)
                    if path is None:
                        failed.append(f"{name}: {note}")
                    elif note == "changed":
                        disabled.append(name)
            if disabled:
                message = "Switched off: " + ", ".join(disabled)
            else:
                message = "Nothing left to switch off."
            if failed:
                message += " — " + "; ".join(failed[:3])
            self._status("mods", message, error=bool(failed))
            return {"ok": True, "message": message, "disabled": disabled,
                    "failed": failed}
        finally:
            self._content_task_finish(reservation)

    def mods_fix_plan(self, kinds=None, instance_slug=None, problem_ids=None):
        """Turn the current conflicts into a reviewable list of changes.

        Nothing is touched here: the pane shows every action, the user can
        cancel, and only a confirmed plan is handed back to
        :meth:`mods_fix_apply`. Where a conflict has a better cure than
        switching a mod off (install a missing library, switch on a disabled
        one, move to a version that supports this Minecraft or this loader),
        the plan says so instead of blindly disabling jars.
        """
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected.",
                    "actions": [], "manual": []}
        report = self.mods_conflicts(instance_slug)
        if not report.get("ok"):
            return report
        try:
            contents = instance_contents(instance["_root"])
        except OSError:
            contents = {"mods": []}
        mods = list(contents.get("mods") or [])
        by_file = {str(mod.get("filename")): mod for mod in mods}
        wanted = {str(kind).lower() for kind in (kinds or []) if str(kind)}
        wanted_ids = {str(item) for item in (problem_ids or []) if str(item)}
        loader = self._profile_loader(detected, detected)
        actions, manual, seen = [], [], set()
        loader_labels = {"fabric": "Fabric", "quilt": "Quilt",
                         "forge": "Forge", "neoforge": "NeoForge"}

        def add(kind, key, label, detail, problem=None, **payload):
            if (kind, key) in seen:
                return
            seen.add((kind, key))
            action = {"kind": kind, "key": key, "label": label,
                      "detail": detail,
                      "severity": str((problem or {}).get("severity")
                                      or "warning"),
                      "problem": str((problem or {}).get("id") or "")}
            action.update(payload)
            actions.append(action)

        def find(filename):
            return by_file.get(str(filename or "")) or {}

        def project_of(mod):
            pid = str(mod.get("project_id") or "")
            if self._catalogue_id(pid):
                return pid
            pid, _entry = self._ensure_entry_project(
                instance["_root"], pid,
                {"filename": str(mod.get("filename") or "")},
                game, loader, mods)
            return pid if self._catalogue_id(pid) else ""

        def proposal_for(mod, required=None):
            """Best catalogue version of ``mod`` for this profile."""
            pid = project_of(mod)
            if not pid:
                return None
            source = self._mod_source(mod.get("source"))
            try:
                versions = self._versions_for_profile(source, pid, game,
                                                      loader)
            except Exception:
                return None
            current_name = self._base_mod_name(mod.get("filename"))
            current_id = str(mod.get("version_id") or "")
            for candidate in versions[:30]:
                version_id = str(candidate.get("id") or "")
                if version_id and version_id == current_id:
                    continue
                file = primary_file(candidate)
                if file is None:
                    continue
                if self._base_mod_name(file.get("filename")) == current_name:
                    continue
                if required:
                    label = str(candidate.get("version_number")
                                or candidate.get("name") or "")
                    if not label:
                        continue
                    wanted = {part for item in required
                              for part in version_variants(item)}
                    options = version_variants(label) or {label}
                    if not any(matches_any(option, wanted)
                               for option in options):
                        continue
                return pid, source, candidate, file
            return None

        def add_switch(problem, mod, proposal, why):
            pid, source, candidate, file = proposal
            label = str(candidate.get("version_number")
                        or candidate.get("name")
                        or file.get("filename") or "a compatible version")
            add("switch", f"{pid}:{candidate.get('id')}", 
                f"Switch {mod.get('title') or mod.get('filename')} to {label}",
                why, problem=problem, project_id=pid,
                slug=str(mod.get("slug") or ""), source=source,
                version_id=str(candidate.get("id") or ""))

        for problem in report.get("problems") or []:
            kind = str(problem.get("kind") or "")
            if wanted and kind not in wanted:
                continue
            if wanted_ids and str(problem.get("id") or "") not in wanted_ids:
                continue
            files = [str(name) for name in (problem.get("files") or [])]
            if kind == "duplicate":
                keep = str(problem.get("keep") or "")
                for name in problem.get("disable") or []:
                    mod = find(name)
                    add("disable", str(name),
                        "Switch off " + str(mod.get("title") or name),
                        (f"Another copy is kept ({keep})" if keep
                         else str(problem.get("title") or "Duplicate mod")),
                        problem=problem, filename=str(name))
            elif kind == "broken":
                for name in problem.get("disable") or []:
                    mod = find(name)
                    add("disable", str(name),
                        "Switch off " + str(mod.get("title") or name),
                        "The jar has no readable mod metadata",
                        problem=problem, filename=str(name))
            elif kind == "loader":
                name = files[0] if files else ""
                mod = find(name)
                profile_label = loader_labels.get(loader, loader)
                proposal = proposal_for(mod)
                if proposal is not None:
                    add_switch(
                        problem, mod, proposal,
                        f"A {profile_label} build was found for Minecraft "
                        f"{game or 'this version'}")
                else:
                    add("disable", str(name),
                        "Switch off " + str(mod.get("title") or name),
                        f"No {profile_label} build was found in the catalogue",
                        problem=problem, filename=str(name))
            elif kind == "loader_version":
                name = files[0] if files else ""
                mod = find(name)
                profile_label = loader_labels.get(loader, loader)
                add("disable", str(name),
                    "Switch off " + str(mod.get("title") or name),
                    f"Update the {profile_label} loader, or switch the mod "
                    "off until a version that fits is available",
                    problem=problem, filename=str(name))
                manual.append(
                     f"Update the {profile_label} loader for "
                     f"{mod.get('title') or name}.")
            elif kind in ("dependency", "dependency_off"):
                for name in problem.get("enable") or []:
                    mod = find(name)
                    add("enable", str(name),
                        "Switch on " + str(mod.get("title") or name),
                        "Another mod requires it",
                        problem=problem, filename=str(name))
                for mod_id in problem.get("missing") or []:
                    project = resolve_modrinth_project(str(mod_id), game,
                                                       loader)
                    if project and project.get("id"):
                        add("install", str(project["id"]),
                            "Install " + str(project.get("title") or mod_id),
                            "Required by " + (files[0] if files else "a mod"),
                            problem=problem,
                            project_id=str(project["id"]),
                            slug=str(project.get("slug") or ""),
                            title=str(project.get("title") or mod_id))
                    else:
                        manual.append(
                            f"Install {mod_id} by hand — it could not be "
                            "found in the catalogue.")
            elif kind == "version":
                name = files[0] if files else ""
                mod = find(name)
                proposal = proposal_for(mod)
                if proposal is not None:
                    add_switch(
                        problem, mod, proposal,
                        f"Supports Minecraft {game or 'this version'}")
                else:
                    add("disable", str(name),
                        "Switch off " + str(mod.get("title") or name),
                        "No compatible version was found",
                        problem=problem, filename=str(name))
            elif kind == "dependency_version":
                provider_name = str(problem.get("provider") or "")
                provider = find(provider_name)
                required = [str(item) for item in
                            (problem.get("required") or []) if str(item)]
                proposal = proposal_for(provider, required or None)
                if proposal is None:
                    proposal = proposal_for(provider)
                if proposal is not None:
                    add_switch(
                        problem, provider, proposal,
                        "The installed version does not fit "
                        + (files[0] if files else "another mod"))
                else:
                    manual.append(
                        f"Update {provider_name or problem.get('dependency')} "
                        "by hand — no version that satisfies the requirement "
                        "was found.")

        message = ""
        if not actions:
            message = "Nothing to fix automatically."
            if manual:
                message = "No automatic changes. " + " ".join(manual)
        return {"ok": True, "actions": actions, "manual": manual,
                "message": message, "game": game, "loader": loader,
                "error": ""}

    def mods_fix_apply(self, actions, instance_slug=None):
        """Carry out a confirmed fix plan."""
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        loader = self._profile_loader(detected, detected)
        root = instance["_root"]
        results = []
        for action in actions or []:
            if not isinstance(action, dict):
                continue
            kind = str(action.get("kind") or "")
            key = str(action.get("key") or action.get("filename")
                      or action.get("project_id") or "")
            ok, message = False, "Unsupported change."
            try:
                if kind in ("disable", "enable"):
                    name = str(action.get("filename") or key)
                    path, note = self._set_mod_enabled(
                        instance_mods_dir(root), name, kind == "enable")
                    ok = path is not None
                    message = (f"{'Switched on' if kind == 'enable' else 'Switched off'} "
                               f"{path.name if path is not None else name}."
                               if ok else str(note))
                elif kind == "install":
                    result = self.mods_install(
                        str(action.get("project_id") or ""), loader,
                        str(action.get("slug") or ""), game, "modrinth",
                        instance_slug)
                    ok = bool(result.get("ok"))
                    message = str(result.get("message")
                                  or result.get("error") or "")
                elif kind == "update":
                    result = self.mods_update(
                        str(action.get("project_id") or ""), loader,
                        str(action.get("slug") or ""), game,
                        str(action.get("source") or "modrinth"),
                        instance_slug)
                    ok = bool(result.get("ok"))
                    message = str(result.get("message")
                                  or result.get("error") or "")
                elif kind == "switch":
                    result = self.mods_change_version(
                        str(action.get("project_id") or ""),
                        str(action.get("version_id") or ""), loader,
                        str(action.get("slug") or ""),
                        str(action.get("source") or "modrinth"),
                        instance_slug,
                        str(action.get("filename") or "") or None)
                    ok = bool(result.get("ok"))
                    message = str(result.get("message")
                                  or result.get("error") or "")
            except Exception as exc:
                message = str(exc)
            results.append({"kind": kind, "key": key, "ok": ok,
                            "message": message})
        done = sum(1 for item in results if item["ok"])
        failed = [item for item in results if not item["ok"]]
        message = f"Applied {done} of {len(results)} change(s)."
        if failed:
            message += " " + "; ".join(
                f"{item['key']}: {item['message']}" for item in failed[:3])
        self._status("mods", message, error=bool(failed))
        return {"ok": not failed, "message": message, "results": results}

    def mods_find_source(self, filename, instance_slug=None):
        """Catalogue project behind an installed jar, for the version picker."""
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        name = safe_filename(str(filename or ""))
        if not name:
            return {"ok": False, "error": "Pick a mod first."}
        try:
            contents = instance_contents(instance["_root"])
        except OSError as exc:
            return {"ok": False, "error": f"Could not read the mods folder: {exc}"}
        mod = next((item for item in contents.get("mods") or []
                    if item.get("filename") == name), None)
        if mod is None:
            return {"ok": False,
                    "error": "This mod is not installed in this profile."}
        mod_id = str(mod.get("mod_id") or "")
        pid = str(mod.get("project_id") or "")
        slug = str(mod.get("slug") or "")
        title = str(mod.get("title") or "")
        source = self._mod_source(mod.get("source"))
        loader = self._profile_loader(detected, detected)
        if not self._catalogue_id(pid):
            if not mod_id:
                return {"ok": False,
                        "error": ("The jar does not declare a mod id, so it "
                                  "cannot be looked up in the catalogue.")}
            project = resolve_modrinth_project(mod_id, game, loader)
            if not project or not project.get("id"):
                return {"ok": False,
                        "error": f"Could not find \"{mod_id}\" on Modrinth."}
            pid = str(project["id"])
            slug = str(project.get("slug") or "")
            title = str(project.get("title") or "")
            source = "modrinth"
        root = instance["_root"]
        state = read_mods_state(root)
        if pid not in state:
            # Remember the link, so update and version actions work for a jar
            # that was moved in by hand (or came from a shared build).
            base = self._base_mod_name(name)
            for old, value in list(state.items()):
                if isinstance(value, dict) and self._base_mod_name(
                        value.get("filename")) == base and old != pid:
                    state.pop(old, None)
            state[pid] = mod_state_entry(
                {"id": "", "version_number": str(mod.get("version") or ""),
                 "name": title or str(mod.get("title") or "")},
                {"filename": base}, pid, slug=slug, title=title,
                source=source)
            write_mods_state(root, state)
        return {"ok": True, "project_id": pid, "slug": slug,
                "title": title or str(mod.get("title") or ""),
                "source": source, "mod_id": mod_id, "linked": True}

    def mods_install_missing(self, filename, loader="any", instance_slug=None):
        """Install the required dependencies a single mod is missing."""
        instance, game, detected = self._instance_game(instance_slug)
        if instance is None:
            return {"ok": False, "error": "No profile selected."}
        name = safe_filename(str(filename or ""))
        report = self.mods_conflicts(instance_slug)
        if not report.get("ok"):
            return report
        problem = next(
            (item for item in report.get("problems") or []
             if item.get("kind") == "dependency"
             and name in (item.get("files") or [])), None)
        if problem is None:
            message = "Nothing is missing for this mod."
            self._status("mods", message)
            return {"ok": True, "message": message, "installed": [],
                    "failed": [], "unresolved": []}
        loader = self._profile_loader(loader, detected)
        installed, failed, unresolved = [], [], []
        for mod_id in problem.get("missing") or []:
            self._status("mods", f"Looking up {mod_id}...")
            project = resolve_modrinth_project(mod_id, game, loader)
            if not project or not project.get("id"):
                unresolved.append(mod_id)
                continue
            result = self.mods_install(project["id"], loader,
                                       project.get("slug") or "",
                                       game, "modrinth", instance_slug)
            if result.get("ok"):
                installed.append(str(project.get("title") or mod_id))
            else:
                failed.append(f"{mod_id}: "
                              f"{result.get('error') or 'install failed'}")
        parts = []
        if installed:
            parts.append("Installed dependencies: " + ", ".join(installed))
        if unresolved:
            parts.append("Not found on Modrinth: " + ", ".join(unresolved))
        if failed:
            parts.append("Failed: " + "; ".join(failed[:3]))
        message = ". ".join(parts) or "Nothing was installed."
        self._status("mods", message,
                     error=bool(failed) or (not installed and bool(unresolved)))
        return {"ok": bool(installed) or (not unresolved and not failed),
                "message": message, "installed": installed,
                "failed": failed, "unresolved": unresolved}
