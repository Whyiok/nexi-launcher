"""Profiles: selection, state and per-build contents."""

import hashlib
import json
import os
import shutil
import time
import urllib.request
import zipfile
from pathlib import Path

from ..config import INSTANCES_DIR, LOG_DIR, LOG_FILE, MC
from .. import media
from ..curseforge import curseforge_icon
from ..game_options import normalize_defaults, write_game_options
from ..jvm import (JVM_PRESETS, preset_args, preset_id_for, preset_label,
                   recommended_ram)
from ..logging_setup import log
from ..instances import (
    BANNER_SUFFIXES, BANNER_VIDEO_SUFFIXES, ICON_MAX_BYTES, ICON_SUFFIXES,
    IMAGE_SUFFIXES, _file_sha1, delete_instance, instance_contents,
    instance_game_dir, instance_log_file, instance_mods_dir, list_instances,
    parse_java_args, profile_banner_path, profile_icon_data_url,
    profile_loader_version, read_instance, read_modrinth_cache,
    read_mods_state, read_packs_state, resolve_mod_file, screenshot_entries,
    write_instance, write_modrinth_cache, write_packs_state,
)
from ..modpacks import _zip_member_target
from ..modrinth import modrinth_get, primary_file
from ..system import total_memory_gb
from ..util import (copy_image_to_clipboard, open_in_system, pick_file,
                    pick_save, safe_filename)
from ..version import VERSION
from ..versions import (
    detect_loader, game_version_of, load_version, version_meta,
)


BANNER_MAX_BYTES = 20 * 1024 * 1024
BANNER_VIDEO_MAX_BYTES = 50 * 1024 * 1024


def _attach_shot_urls(entries):
    """Replace file-system paths with loopback preview URLs for the page."""
    for entry in entries:
        path = entry.pop("path", "")
        entry["url"] = media.url_for(path) if path else ""
    return entries


class ProfilesApi:
    def active_instance(self):
        for instance in self.instances:
            if instance["_slug"] == self.selected_slug:
                return instance
        return None

    def _java_args_of(self, instance):
        stored = instance.get("java_args")
        if isinstance(stored, (list, tuple)):
            return [str(item) for item in stored]
        if isinstance(stored, str):
            return stored.replace("\n", " ").split()
        return []

    def _summary(self, instance):
        version = str(instance.get("version", ""))
        base, loader = version, "any"
        try:
            base = game_version_of(version_meta(version))
        except Exception:
            pass
        try:
            loader = detect_loader(load_version(version_meta(version)))
        except (OSError, json.JSONDecodeError, KeyError):
            pass
        ram = instance.get("ram")
        try:
            ram = int(ram) if ram is not None else int(self.ram)
        except (TypeError, ValueError):
            ram = int(self.ram)
        ram = max(self.RAM_MIN, min(self.RAM_MAX, ram))
        try:
            playtime = max(0, int(instance.get("playtime") or 0))
        except (TypeError, ValueError):
            playtime = 0
        banner = profile_banner_path(
            instance["_root"], instance.get("banner"))
        account = self._account_by_id(instance.get("account", ""))
        optimize_state = instance.get("optimize")
        optimize_state = optimize_state if isinstance(optimize_state, dict) else {}
        shared = instance.get("shared")
        shared = shared if isinstance(shared, dict) else {}
        link = ({key: shared.get(key) for key in (
            "build_id", "owner", "revision", "name", "owner_name")}
            if shared.get("build_id") else {})
        return {
            "slug": instance.get("_slug", ""),
            "name": instance.get("name", ""),
            # The account this profile signs in with, or "" for the account
            # that is active in Settings.
            "account": account["id"] if account is not None else "",
            "version": version,
            "base": base,
            "loader": loader,
            "loader_version": profile_loader_version(version, loader, base),
            "loader_label": {"fabric": "Fabric", "forge": "Forge",
                             "neoforge": "NeoForge", "quilt": "Quilt"}
            .get(loader, "Fabric"),
            "ram": ram,
            # Extra JVM arguments this build adds after the memory flags.
            "java_args": self._java_args_of(instance),
            # "aikar", "g1", "none" or "" when the arguments are hand-written.
            "jvm_preset": preset_id_for(self._java_args_of(instance)),
            # Back up this profile's worlds before each launch.
            "auto_backup": bool(instance.get("auto_backup")),
            # Game options written into options.txt before each launch.
            "defaults": normalize_defaults(instance.get("game_defaults")),
            "defaults_set": isinstance(instance.get("game_defaults"), dict),
            # What the launcher changed when this build was optimized, so the
            # settings card can offer "Turn off optimization".
            "optimize": {
                "applied": bool(optimize_state.get("applied_at")),
                "mods": len(optimize_state.get("mods") or []),
            },
            # Epoch seconds of the last launch (0 when never started), so the
            # Home screen can show the most recent build first.
            "last_played": float(instance.get("last_played") or 0),
            # Seconds played in this profile, counted while the game runs.
            "playtime": playtime,
            # The banner is served by the loopback media server: a URL is
            # enough, unlike the small inline profile icon.
            "banner": media.url_for(banner) if banner is not None else "",
            "banner_kind": (
                "video" if banner is not None
                and banner.suffix.lower() in BANNER_VIDEO_SUFFIXES
                else "image" if banner is not None else ""),
            "path": str(instance_game_dir(instance["_root"])),
            "icon": profile_icon_data_url(
                instance["_root"], instance.get("icon")),
            "shared": link,
        }

    def state(self):
        with self._lock:
            instance = self.active_instance()
            active_account = self._active_account()
            items = [self._summary(item) for item in self.instances]
            active = None
            if instance is not None:
                active = self._summary(instance)
                stored = instance.get("ram")
                if stored is not None:
                    try:
                        self.ram = max(self.RAM_MIN, min(
                            self.RAM_MAX, int(stored)))
                    except (TypeError, ValueError):
                        pass
            running = self._running_slugs()
            return {
                "instances": items,
                "selected": self.selected_slug if instance is not None else "",
                "instance": active,
                "player": self.player,
                "ram": int(self.ram),
                "default_ram": int(self.default_ram),
                "theme": self.theme,
                "design": self.design,
                "color_mode": self.color_mode,
                "snow": bool(getattr(self, "snow", True)),
                "language": self.language,
                "nav_position": getattr(self, "nav_position", "top"),
                "side_expanded": bool(getattr(self, "side_expanded", False)),
                "side_width": int(getattr(self, "side_width", 46)),
                "builds_position": getattr(self, "builds_position", "side"),
                "vcs_folder": str(getattr(self, "vcs_folder", "") or ""),
                "pet": self.pet,
                "pet_spot": getattr(self, "pet_spot", "top"),
                "onboarded": bool(getattr(self, "_onboarded", False)),
                "legal_accepted": bool(getattr(self, "_legal_accepted", False)),
                "java": self.java_path,
                "proxy": self.proxy,
                "dns": self.dns,
                "accounts": [self._account_public(account)
                             for account in self._accounts],
                "active_account": (self._active_account_id
                                   if active_account is not None else ""),
                "nexi": {
                    "base_url": str(getattr(self, "nexi_base_url", "") or ""),
                    "signed_in": any(account["type"] == "nexi"
                                     for account in self._accounts)},
                "account": (active_account["type"]
                            if active_account is not None else ""),
                "paths": {"shared": str(MC),
                          "instances": str(INSTANCES_DIR)},
                "background": self._background_payload(),
                "busy": self.busy,
                "launching": bool(self._launching),
                "launching_slugs": sorted(self._launching),
                "version": VERSION,
                "game_running": bool(running),
                "game_instance": (self.selected_slug
                                  if self.selected_slug in running else ""),
                "running": running,
            }

    def refresh_instances(self, select=None):
        with self._lock:
            previous = self.selected_slug if select is None else select
            self.instances = list_instances()
            # The rail keeps the drag order from settings; builds that are not
            # in it yet (created after the last reorder) follow alphabetically.
            rank = {slug: index for index, slug in enumerate(
                getattr(self, "instance_order", []))}
            self.instances.sort(key=lambda item: (
                rank.get(item["_slug"], len(rank)), item["name"].lower()))
            slugs = {instance["_slug"] for instance in self.instances}
            if previous not in slugs:
                previous = self.instances[0]["_slug"] if self.instances else ""
            self.selected_slug = previous

    def reorder_instances(self, order):
        """Save the build order of the left rail (a list of profile slugs)."""
        if not isinstance(order, list):
            return {"ok": False, "error": "Invalid build order."}
        with self._lock:
            slugs = [instance["_slug"] for instance in self.instances]
            known = set(slugs)
            clean = []
            for slug in order:
                slug = str(slug or "")
                if slug in known and slug not in clean:
                    clean.append(slug)
            clean += [slug for slug in slugs if slug not in clean]
            if clean == slugs:
                return {"ok": True, "state": self.state()}
            self.instance_order = clean
            self._save()
            self.refresh_instances(select=self.selected_slug)
        return {"ok": True, "state": self.state()}

    def select(self, slug):
        with self._lock:
            slugs = {instance["_slug"] for instance in self.instances}
            if slug not in slugs:
                return {"state": self.state()}
            self.selected_slug = slug
            self._save()
        return {"state": self.state()}

    def set_player(self, name):
        name = str(name or "").strip()[:16] or "Player"
        with self._lock:
            self.player = name
            self._save()
        return {"player": self.player, "state": self.state()}

    def set_ram(self, value):
        try:
            value = int(value)
        except (TypeError, ValueError):
            value = self.ram
        value = max(self.RAM_MIN, min(self.RAM_MAX, value))
        with self._lock:
            self.ram = value
            instance = self.active_instance()
            if instance is not None and instance.get("ram") != value:
                instance["ram"] = value
                write_instance(instance["_root"], instance)
            self._save()
        return {"state": self.state()}

    def set_game_defaults(self, values):
        """Remember the per-profile game options applied on every launch."""
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first.",
                        "state": self.state()}
            data = normalize_defaults(values)
            instance["game_defaults"] = data
            write_instance(instance["_root"], instance)
            self.refresh_instances(select=self.selected_slug)
        return {"ok": True, "state": self.state()}

    def apply_game_defaults(self, values=None):
        """Write the defaults into the profile's options.txt right away."""
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first."}
            data = normalize_defaults(
                values if isinstance(values, dict)
                else instance.get("game_defaults"))
            instance["game_defaults"] = data
            write_instance(instance["_root"], instance)
            root = instance["_root"]
            slug = instance.get("_slug", "")
        try:
            updates = write_game_options(instance_game_dir(root), data)
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not write options.txt: {exc}",
                    "state": self.state()}
        log.info("Game defaults written: slug=%r keys=%s",
                 slug, ",".join(sorted(updates)))
        return {"ok": True,
                "message": "Game defaults written to options.txt.",
                "state": self.state()}

    def instance_set_java_args(self, text):
        """Store the JVM arguments this profile adds on top of -Xmx/-Xms."""
        try:
            args = parse_java_args(text)
        except ValueError as exc:
            return {"ok": False, "error": str(exc), "state": self.state()}
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first.",
                        "state": self.state()}
            if args:
                instance["java_args"] = args
            else:
                instance.pop("java_args", None)
            write_instance(instance["_root"], instance)
            name = instance.get("name", "This profile")
        log.info("Profile Java args set: slug=%r count=%d",
                 instance.get("_slug", ""), len(args))
        message = (f'Java arguments for "{name}" cleared.' if not args
                   else f'Java arguments for "{name}" saved.')
        return {"ok": True, "message": message, "state": self.state()}

    def instance_apply_jvm(self, preset, ram=None):
        """Store one of the built-in JVM presets for the selected profile."""
        preset = str(preset or "").lower()
        if preset not in JVM_PRESETS:
            return {"ok": False, "error": "Unknown JVM preset.",
                    "state": self.state()}
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first.",
                        "state": self.state()}
            args = preset_args(preset)
            if args:
                instance["java_args"] = args
            else:
                instance.pop("java_args", None)
            if ram is not None:
                try:
                    ram = int(ram)
                except (TypeError, ValueError):
                    ram = None
            if ram is not None:
                ram = max(self.RAM_MIN, min(self.RAM_MAX, ram))
                instance["ram"] = ram
                self.ram = ram
            write_instance(instance["_root"], instance)
            name = instance.get("name", "This profile")
            slug = instance.get("_slug", "")
            self._save()
        log.info("Profile JVM preset applied: slug=%r preset=%r ram=%s",
                 slug, preset, ram)
        label = preset_label(preset)
        message = (f'"{name}" now uses {label}.'
                   if preset != "none"
                   else f'"{name}" uses the launcher default JVM flags.')
        return {"ok": True, "message": message, "state": self.state()}

    def instance_optimize(self):
        """Pick a heap size from the mod count and apply Aikar's flags."""
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first.",
                        "state": self.state()}
            mods_dir = instance_mods_dir(instance["_root"])
            mod_count = 0
            if mods_dir.is_dir():
                try:
                    mod_count = sum(
                        1 for path in mods_dir.iterdir()
                        if path.is_file()
                        and path.name.lower().endswith(".jar"))
                except OSError:
                    mod_count = 0
            ram = recommended_ram(mod_count, total_memory_gb(),
                                  self.RAM_MIN, self.RAM_MAX)
            instance["java_args"] = preset_args("aikar")
            instance["ram"] = ram
            self.ram = ram
            write_instance(instance["_root"], instance)
            name = instance.get("name", "This profile")
            slug = instance.get("_slug", "")
            self._save()
        log.info("Profile optimized: slug=%r mods=%d ram=%d",
                 slug, mod_count, ram)
        return {
            "ok": True,
            "message": (f'"{name}" optimized: {ram} GB and Aikar\'s flags '
                        f"for {mod_count} mods."),
            "state": self.state(),
        }

    def instance_set_auto_backup(self, enabled):
        """Back up this profile's worlds before every launch."""
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first.",
                        "state": self.state()}
            if enabled:
                instance["auto_backup"] = True
            else:
                instance.pop("auto_backup", None)
            write_instance(instance["_root"], instance)
            name = instance.get("name", "This profile")
            slug = instance.get("_slug", "")
        log.info("Profile auto-backup set: slug=%r enabled=%s", slug, bool(enabled))
        message = (f'Worlds of "{name}" are backed up before each launch.'
                   if enabled else
                   f'Automatic backups for "{name}" are off.')
        return {"ok": True, "message": message, "state": self.state()}

    def instance_set_account(self, account_id):
        """Pick the account this profile launches with ("" = the active one)."""
        account_id = str(account_id or "")
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first.",
                        "state": self.state()}
            account = self._account_by_id(account_id) if account_id else None
            if account_id and account is None:
                return {"ok": False,
                        "error": "That account no longer exists.",
                        "state": self.state()}
            if account is None:
                instance.pop("account", None)
            else:
                instance["account"] = account["id"]
            write_instance(instance["_root"], instance)
            name = instance.get("name", "This profile")
            if account is None:
                message = (f'"{name}" now uses the active account from '
                           "Settings.")
            else:
                message = f'"{name}" now signs in as {account["name"]}.'
        log.info("Profile account set: slug=%r account=%r",
                 instance.get("_slug", ""), account_id or "(active)")
        return {"ok": True, "message": message, "state": self.state()}

    def delete(self, slug):
        with self._lock:
            instance = next(
                (item for item in self.instances if item["_slug"] == slug), None)
            if instance is None:
                return {"state": self.state()}
            name = instance.get("name", slug)
            delete_instance(instance["_root"])
            if self.selected_slug == slug:
                self.selected_slug = ""
            self.refresh_instances(select="")
            self._save()
            state = self.state()
        return {"state": state, "message": f'Deleted "{name}"'}

    def open(self, kind):
        if kind in ("launcher_log", "launcher_logs"):
            target = Path(LOG_FILE) if kind == "launcher_log" else LOG_DIR
            try:
                if target.suffix:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.touch(exist_ok=True)
                else:
                    target.mkdir(parents=True, exist_ok=True)
            except OSError:
                return {"ok": False, "path": str(target)}
            open_in_system(target)
            return {"ok": True, "path": str(target)}
        instance = self.active_instance()
        if instance is None:
            return {"ok": False}
        root = instance["_root"]
        if kind == "log":
            target = instance_log_file(root)
        else:
            target = {"game": instance_game_dir(root),
                      "mods": instance_mods_dir(root),
                      "logs": instance_game_dir(root) / "logs"}.get(
                kind, instance_game_dir(root))
        try:
            if target.suffix:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.touch(exist_ok=True)
            else:
                target.mkdir(parents=True, exist_ok=True)
        except OSError:
            return {"ok": False, "path": str(target)}
        open_in_system(target)
        return {"ok": True, "path": str(target)}

    def open_instance(self, kind, name=""):
        """Open one of the profile's content folders (or one item inside)."""
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        root = instance["_root"]
        game = instance_game_dir(root)
        bases = {
            "mods": instance_mods_dir(root),
            "resourcepacks": game / "resourcepacks",
            "shaderpacks": game / "shaderpacks",
            "datapacks": game / "datapacks",
            "worlds": game / "saves",
            "screenshots": game / "screenshots",
            "logs": game / "logs",
            "backups": root / "backups",
        }
        base = bases.get(str(kind or ""))
        if base is None:
            return {"ok": False, "error": "Unknown folder."}
        name = str(name or "")
        target = base if not name else _zip_member_target(base, name)
        if target is None:
            return {"ok": False, "error": "That item path is not valid."}
        if name and not target.exists():
            return {"ok": False, "error": "That item no longer exists."}
        try:
            if target.suffix:
                target.parent.mkdir(parents=True, exist_ok=True)
            else:
                target.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        open_in_system(target)
        return {"ok": True, "path": str(target)}

    def profile_contents(self, instance_slug=None):
        """List installed mods, packs, worlds and screenshots of the profile."""
        instance = (next((item for item in self.instances
                          if item.get("_slug") == str(instance_slug)), None)
                    if instance_slug else self.active_instance())
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        try:
            data = instance_contents(instance["_root"])
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        _attach_shot_urls(data.get("screenshots", []))
        packs_state = read_packs_state(instance["_root"])
        for kind, key in (("resourcepack", "resourcepacks"),
                          ("shader", "shaderpacks")):
            bucket = packs_state.get(kind)
            bucket = bucket if isinstance(bucket, dict) else {}
            entries_by_name = {
                str(entry.get("filename") or ""): (project_id, entry)
                for project_id, entry in bucket.items()
                if isinstance(entry, dict)
            }
            for item in data.get(key, []):
                if item.get("kind") != "file":
                    continue
                tracked = entries_by_name.get(item.get("filename") or "")
                if tracked:
                    project_id, entry = tracked
                    item["project_id"] = str(project_id)
                    item["slug"] = str(entry.get("slug") or "")
                    item["source"] = str(entry.get("source") or "modrinth")
                    item["title"] = str(entry.get("title") or item.get("title") or "")
                    item["icon_url"] = str(entry.get("icon_url") or "")
                else:
                    item.setdefault("title", Path(
                        item.get("filename") or "pack").stem)
                    item.setdefault("icon_url", "")
        try:
            data["packs"] = self.packs_state(instance["_slug"])
        except Exception as exc:
            log.warning("profile_contents: pack config failed: %s", exc)
            data["packs"] = {"ok": False}
        data["ok"] = True
        return data

    def resolve_pack_icons(self, instance_slug=None):
        """Fill missing pack titles and artwork from their source projects."""
        instance = (next((item for item in self.instances
                          if item.get("_slug") == str(instance_slug)), None)
                    if instance_slug else self.active_instance())
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        root = instance["_root"]
        with self._lock:
            state = read_packs_state(root)
        resolved = {}
        updates = {}
        changed = False
        deadline = time.monotonic() + 20
        for kind in ("resourcepack", "shader"):
            bucket = state.get(kind)
            if not isinstance(bucket, dict):
                continue
            folder = instance_game_dir(root) / (
                "resourcepacks" if kind == "resourcepack" else "shaderpacks")
            for project_id, entry in bucket.items():
                if not isinstance(entry, dict):
                    continue
                filename = str(entry.get("filename") or "")
                if not filename or not (folder / filename).is_file():
                    continue
                icon_url = str(entry.get("icon_url") or "")
                title = str(entry.get("title") or "")
                source = str(entry.get("source") or "modrinth")
                if not icon_url and project_id and time.monotonic() < deadline:
                    try:
                        if source == "curseforge":
                            icon_url = curseforge_icon(project_id)
                        else:
                            project = modrinth_get(
                                f"/project/{project_id}", timeout=8)
                            icon_url = str(project.get("icon_url") or "")
                            title = str(project.get("title") or title)
                    except Exception as exc:
                        log.debug("pack artwork lookup failed for %s: %s",
                                  project_id, exc)
                if title and entry.get("title") != title:
                    changed = True
                if icon_url and entry.get("icon_url") != icon_url:
                    changed = True
                updates[(kind, str(project_id))] = {
                    "filename": filename, "title": title,
                    "icon_url": icon_url,
                }
                resolved[filename] = {"title": title, "icon_url": icon_url}
        if changed:
            with self._lock:
                latest = read_packs_state(root)
                for (kind, project_id), info in updates.items():
                    bucket = latest.get(kind)
                    if not isinstance(bucket, dict):
                        continue
                    entry = bucket.get(project_id)
                    if (not isinstance(entry, dict)
                            or entry.get("filename") != info["filename"]):
                        continue
                    if info["title"]:
                        entry["title"] = info["title"]
                    if info["icon_url"]:
                        entry["icon_url"] = info["icon_url"]
                write_packs_state(root, latest)
        return {"ok": True, "packs": resolved}

    def screenshot_list(self):
        """Cheap screenshot poll with preview URLs (the pane refreshes often)."""
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        entries = screenshot_entries(instance_game_dir(instance["_root"]))
        _attach_shot_urls(entries)
        return {"ok": True, "screenshots": entries, "count": len(entries)}

    def screenshot_copy(self, name):
        """Put one screenshot on the Windows clipboard as an image."""
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        folder = instance_game_dir(instance["_root"]) / "screenshots"
        name = str(name or "")
        try:
            base = folder.resolve()
            target = (folder / name).resolve()
        except (OSError, ValueError):
            return {"ok": False, "error": "That screenshot is not valid."}
        if (base not in target.parents
                or target.suffix.lower() not in IMAGE_SUFFIXES):
            return {"ok": False, "error": "That screenshot is not valid."}
        if not target.is_file():
            return {"ok": False, "error": "That screenshot no longer exists."}
        if not copy_image_to_clipboard(target):
            return {"ok": False, "error": "Could not copy the screenshot."}
        return {"ok": True, "message": "Screenshot copied to the clipboard."}

    def resolve_mod_icons(self):
        """Modrinth names and icons for the installed mods, cached per profile."""
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        root = instance["_root"]
        try:
            data = instance_contents(root)
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        cache = read_modrinth_cache(root)
        projects = cache["projects"]
        files = cache["files"]
        mods_dir = instance_mods_dir(root)
        resolved = {}
        offline = False
        deadline = time.time() + 20
        for mod in data.get("mods", []):
            filename = str(mod.get("filename") or "")
            pid = str(mod.get("project_id") or files.get(filename) or "")
            if not pid and filename:
                if offline or time.time() > deadline:
                    continue
                sha1 = _file_sha1(mods_dir / filename)
                if not sha1:
                    continue
                try:
                    version = modrinth_get(
                        f"/version_file/{sha1}", timeout=15)
                except urllib.error.HTTPError:
                    continue
                except Exception:
                    offline = True
                    continue
                pid = str(version.get("project_id") or "")
                if pid:
                    files[filename] = pid
            if not pid:
                continue
            info = projects.get(pid)
            if not isinstance(info, dict) or not info.get("icon_url"):
                if offline or time.time() > deadline:
                    continue
                try:
                    project = modrinth_get(f"/project/{pid}", timeout=15)
                except urllib.error.HTTPError:
                    continue
                except Exception:
                    offline = True
                    continue
                info = {
                    "title": str(project.get("title") or ""),
                    "slug": str(project.get("slug") or ""),
                    "icon_url": str(project.get("icon_url") or ""),
                }
                projects[pid] = info
            if isinstance(info, dict) and info:
                resolved[filename] = dict(info, project_id=pid)
        write_modrinth_cache(root, cache)
        return {
            "ok": True,
            "projects": resolved,
            "error": ("Modrinth is unreachable — showing names from the "
                      "mod files." if offline else ""),
        }

    def _apply_profile_icon(self, root, source: Path):
        suffix = source.suffix.lower()
        if suffix not in ICON_SUFFIXES:
            return {"ok": False,
                    "error": "Choose a PNG, JPG, WEBP, GIF or BMP image."}
        try:
            if not source.is_file():
                return {"ok": False, "error": "That image no longer exists."}
            if source.stat().st_size > ICON_MAX_BYTES:
                return {"ok": False,
                        "error": "That image is larger than 4 MB."}
            target = Path(root) / f"icon{suffix}"
            source_path = source.resolve()
            for old in Path(root).glob("icon.*"):
                if not old.is_file() or old.suffix.lower() not in ICON_SUFFIXES:
                    continue
                if old.resolve() == source_path:
                    continue
                old.unlink(missing_ok=True)
            if source_path != target.resolve():
                shutil.copyfile(source, target)
                if (source_path.parent == Path(root).resolve()
                        and source.name.lower().startswith("icon.")):
                    source.unlink(missing_ok=True)
        except OSError as exc:
            return {"ok": False, "error": f"Could not set the icon: {exc}"}
        data = read_instance(root)
        if data is None:
            return {"ok": False, "error": "The profile could not be read."}
        data["icon"] = target.name
        write_instance(root, data)
        self.refresh_instances(select=self.selected_slug)
        return {"ok": True, "state": self.state()}

    def set_profile_icon(self):
        """Pick an image and use it as this profile's sidebar icon."""
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        if os.name != "nt":
            return {"ok": False, "error": "The image picker needs Windows."}
        try:
            picked = pick_file(
                "Select a profile icon",
                (("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
                 ("All files", "*.*")))
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        if not picked:
            return {"ok": False, "cancelled": True}
        return self._apply_profile_icon(instance["_root"], Path(picked))

    def clear_profile_icon(self):
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        root = instance["_root"]
        try:
            for old in Path(root).glob("icon.*"):
                if old.is_file() and old.suffix.lower() in ICON_SUFFIXES:
                    old.unlink(missing_ok=True)
        except OSError as exc:
            return {"ok": False, "error": f"Could not remove the icon: {exc}"}
        data = read_instance(root)
        if data is not None:
            data.pop("icon", None)
            write_instance(root, data)
        self.refresh_instances(select=self.selected_slug)
        return {"ok": True, "state": self.state()}

    def _apply_profile_banner(self, root, source: Path):
        suffix = source.suffix.lower()
        if suffix not in BANNER_SUFFIXES:
            return {"ok": False,
                    "error": "Choose a PNG, JPG, WEBP, GIF, MP4 or WebM file."}
        video = suffix in BANNER_VIDEO_SUFFIXES
        try:
            if not source.is_file():
                return {"ok": False, "error": "That file no longer exists."}
            if source.stat().st_size > (BANNER_VIDEO_MAX_BYTES if video
                                        else BANNER_MAX_BYTES):
                return {"ok": False,
                        "error": ("That video is larger than 50 MB." if video
                                  else "That image is larger than 20 MB.")}
            target = Path(root) / f"banner{suffix}"
            source_path = source.resolve()
            for old in Path(root).glob("banner.*"):
                if not old.is_file() or old.suffix.lower() not in BANNER_SUFFIXES:
                    continue
                if old.resolve() == source_path:
                    continue
                old.unlink(missing_ok=True)
            if source_path != target.resolve():
                shutil.copyfile(source, target)
        except OSError as exc:
            return {"ok": False, "error": f"Could not set the banner: {exc}"}
        data = read_instance(root)
        if data is None:
            return {"ok": False, "error": "The profile could not be read."}
        data["banner"] = target.name
        write_instance(root, data)
        self.refresh_instances(select=self.selected_slug)
        return {"ok": True, "state": self.state()}

    def set_profile_banner(self):
        """Pick an image file and use it behind this profile's header."""
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        if os.name != "nt":
            return {"ok": False, "error": "The image picker needs Windows."}
        try:
            picked = pick_file(
                "Select a build banner",
                (("Images and videos",
                  "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.mp4;*.webm"),
                 ("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif"),
                 ("Video", "*.mp4;*.webm"),
                 ("All files", "*.*")))
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        if not picked:
            return {"ok": False, "cancelled": True}
        return self._apply_profile_banner(instance["_root"], Path(picked))

    def clear_profile_banner(self):
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        root = instance["_root"]
        try:
            for old in Path(root).glob("banner.*"):
                if old.is_file() and old.suffix.lower() in BANNER_SUFFIXES:
                    old.unlink(missing_ok=True)
        except OSError as exc:
            return {"ok": False, "error": f"Could not remove the banner: {exc}"}
        data = read_instance(root)
        if data is not None:
            # Remember that the banner was removed on purpose so legacy
            # backfill does not bring a default one back on the next start.
            data["banner"] = ""
            write_instance(root, data)
        self.refresh_instances(select=self.selected_slug)
        return {"ok": True, "state": self.state()}

    def pick_image(self, kind="icon"):
        """Pick an image file for icon or banner during profile creation."""
        if os.name != "nt":
            return {"ok": False, "error": "The image picker needs Windows."}
        if kind == "icon":
            title = "Select a profile icon"
            filters = (("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
                       ("All files", "*.*"))
        else:
            title = "Select a build banner"
            filters = (("Images and videos",
                        "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.mp4;*.webm"),
                       ("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif"),
                       ("Video", "*.mp4;*.webm"),
                       ("All files", "*.*"))
        try:
            picked = pick_file(title, filters)
        except OSError as exc:
            return {"ok": False, "error": f"Could not open the file picker: {exc}"}
        if not picked:
            return {"ok": False, "cancelled": True}
        return {"ok": True, "path": picked}

    # ---------------------------------------------------------- export

    def _export_versions(self, version_ids):
        """version id -> Modrinth version object, fetched in one batch."""
        ids = sorted({str(item) for item in version_ids if item})
        found = {}
        for start in range(0, len(ids), 100):
            chunk = ids[start:start + 100]
            try:
                items = modrinth_get(
                    "/versions", {"ids": json.dumps(chunk)}, timeout=30)
            except Exception as exc:  # noqa: BLE001 - export falls back
                log.warning("Export: Modrinth lookup failed: %s", exc)
                continue
            for item in items if isinstance(items, list) else []:
                version_id = str(item.get("id") or "")
                if version_id:
                    found[version_id] = item
        return found

    @staticmethod
    def _hash_file(path):
        sha1 = hashlib.sha1()
        sha512 = hashlib.sha512()
        with Path(path).open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                sha1.update(chunk)
                sha512.update(chunk)
        return sha1.hexdigest(), sha512.hexdigest()

    @staticmethod
    def _export_extra_files(game_dir):
        """Files inside the game folder that belong in overrides/."""
        skip = {"mods", "saves", "screenshots", "logs", "crash-reports",
                "debug", ".mixin.out"}
        game = Path(game_dir)
        if not game.is_dir():
            return
        for dirpath, dirnames, filenames in os.walk(game):
            current = Path(dirpath)
            relative = current.relative_to(game)
            top = relative.parts[0].lower() if relative.parts else ""
            if top in skip:
                dirnames[:] = []
                continue
            dirnames[:] = sorted(
                (name for name in dirnames
                 if not name.lower().startswith(".nexi")), key=str.lower)
            for filename in sorted(filenames, key=str.lower):
                if filename.lower().startswith(".nexi"):
                    continue
                yield current / filename

    @staticmethod
    def _dir_file_stats(folder):
        files = 0
        size = 0
        for dirpath, dirnames, filenames in os.walk(folder):
            dirnames.sort(key=str.lower)
            for filename in filenames:
                files += 1
                try:
                    size += (Path(dirpath) / filename).stat().st_size
                except OSError:
                    pass
        return files, size

    @classmethod
    def _export_world_screenshot_files(cls, game_dir, selected=None):
        """World folders and screenshots chosen for export."""
        game = Path(game_dir)
        saves = game / "saves"
        if saves.is_dir():
            try:
                worlds = sorted((item for item in saves.iterdir()
                                 if item.is_dir()), key=lambda p: p.name.lower())
            except OSError:
                worlds = []
            for world in worlds:
                key = f"saves/{world.name}"
                if selected is not None and key not in selected:
                    continue
                for dirpath, dirnames, filenames in os.walk(world):
                    dirnames.sort(key=str.lower)
                    for filename in sorted(filenames, key=str.lower):
                        path = Path(dirpath) / filename
                        if path.is_file():
                            yield path
        shots = game / "screenshots"
        if shots.is_dir():
            try:
                screenshots = sorted((item for item in shots.iterdir()
                                      if item.is_file()),
                                     key=lambda p: p.name.lower())
            except OSError:
                screenshots = []
            for shot in screenshots:
                key = f"screenshots/{shot.name}"
                if selected is not None and key not in selected:
                    continue
                yield shot

    def export_scan(self):
        """List every file an export can include for the active profile."""
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first."}
            root = Path(instance["_root"])
            name = str(instance.get("name") or root.name)
            summary = self._summary(instance)
        game_dir = instance_game_dir(root)
        mods_dir = instance_mods_dir(root)
        mods = []
        if mods_dir.is_dir():
            try:
                for item in sorted(mods_dir.iterdir(),
                                   key=lambda entry: entry.name.lower()):
                    if not item.is_file():
                        continue
                    lower = item.name.lower()
                    if not (lower.endswith(".jar")
                            or lower.endswith(".jar.disabled")):
                        continue
                    mods.append({
                        "path": f"mods/{item.name}",
                        "name": item.name,
                        "size": item.stat().st_size,
                        "disabled": lower.endswith(".jar.disabled"),
                    })
            except OSError:
                mods = []
        files = []
        for extra in self._export_extra_files(game_dir):
            relative = extra.relative_to(game_dir).as_posix()
            top = relative.split("/", 1)[0] if "/" in relative else ""
            try:
                size = extra.stat().st_size
            except OSError:
                size = 0
            files.append({"path": relative, "name": extra.name,
                          "group": top, "size": size})
        saves = game_dir / "saves"
        if saves.is_dir():
            try:
                worlds = sorted((item for item in saves.iterdir()
                                 if item.is_dir()),
                                key=lambda p: p.name.lower())
            except OSError:
                worlds = []
            for world in worlds:
                count, size = self._dir_file_stats(world)
                files.append({
                    "path": f"saves/{world.name}",
                    "name": world.name,
                    "group": "saves",
                    "size": size,
                    "files": count,
                    "directory": True,
                })
        shots = game_dir / "screenshots"
        if shots.is_dir():
            try:
                screenshots = sorted((item for item in shots.iterdir()
                                      if item.is_file()),
                                     key=lambda p: p.name.lower())
            except OSError:
                screenshots = []
            for shot in screenshots:
                try:
                    size = shot.stat().st_size
                except OSError:
                    size = 0
                files.append({
                    "path": f"screenshots/{shot.name}",
                    "name": shot.name,
                    "group": "screenshots",
                    "size": size,
                })
        return {
            "ok": True,
            "name": name,
            "version": "1.0.0",
            "minecraft": str(summary.get("base") or ""),
            "loader": str(summary.get("loader") or ""),
            "loader_version": str(summary.get("loader_version") or ""),
            "mods": mods,
            "files": files,
        }

    def _export_other_format(self, kind, target, name, root, game_dir,
                             jars, summary, base, loader, loader_version,
                             pack_version="1.0.0", selected=None):
        """CurseForge zip or Prism instance archive with every mod bundled."""
        safe_loader = loader if loader in ("fabric", "quilt", "forge",
                                           "neoforge") else ""
        version = loader_version or ("latest" if safe_loader else "")
        if kind == "curseforge":
            mod_loaders = []
            if safe_loader and loader_version:
                mod_loaders.append({
                    "id": f"{safe_loader}-{loader_version}",
                    "primary": True})
            manifest = {
                "minecraft": {"version": base, "modLoaders": mod_loaders},
                "manifestType": "minecraftModpack",
                "manifestVersion": 1,
                "name": name,
                "version": pack_version,
                "author": "Nexi Launcher",
                "files": [],
                "overrides": "overrides",
            }
            prefix = "overrides"
            header_name = "manifest.json"
            header_text = json.dumps(manifest, indent=2, ensure_ascii=False)
            header_extra = None
        else:
            components = []
            if base:
                components.append({"uid": "net.minecraft", "version": base})
            uid = {
                "fabric": "net.fabricmc.fabric-loader",
                "quilt": "org.quiltmc.quilt-loader",
                "forge": "net.minecraftforge",
                "neoforge": "net.neoforged",
            }.get(safe_loader, "")
            if uid and version:
                components.append({"uid": uid, "version": version})
            pack = {"formatVersion": 1, "components": components}
            cfg = f"InstanceType=OneSix\nname={name}\n"
            prefix = "minecraft"
            header_name = "mmc-pack.json"
            header_text = json.dumps(pack, indent=2, ensure_ascii=False)
            header_extra = ("instance.cfg", cfg)
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_suffix(target.suffix + ".part")
        copied = 0
        try:
            with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED,
                                 allowZip64=True) as archive:
                archive.writestr(header_name, header_text)
                if header_extra:
                    archive.writestr(header_extra[0], header_extra[1])
                for jar in jars:
                    archive.write(jar, f"{prefix}/mods/{jar.name}")
                    copied += 1
                for extra in self._export_extra_files(game_dir):
                    relative = extra.relative_to(game_dir).as_posix()
                    if selected is not None and relative not in selected:
                        continue
                    archive.write(extra, f"{prefix}/{relative}")
                    copied += 1
                for extra in self._export_world_screenshot_files(
                        game_dir, selected):
                    relative = extra.relative_to(game_dir).as_posix()
                    archive.write(extra, f"{prefix}/{relative}")
                    copied += 1
            os.replace(partial, target)
        except OSError as exc:
            try:
                partial.unlink(missing_ok=True)
            except OSError:
                pass
            return {"ok": False,
                    "error": f"Could not write the modpack: {exc}"}
        label = "CurseForge" if kind == "curseforge" else "Prism"
        log.info("Profile exported (%s): slug=%r path=%r bundled=%d", kind,
                 summary.get("slug"), str(target), copied)
        return {
            "ok": True,
            "format": kind,
            "message": (f'Exported "{name}" for {label}: '
                        f"{copied} bundled files."),
            "path": str(target),
        }

    def export_profile(self, path=None, fmt=None, options=None):
        """Write the selected profile as a modpack archive.

        Formats: ``mrpack`` (Modrinth, downloads from Modrinth when tracked),
        ``curseforge`` (``manifest.json`` with every mod in ``overrides/``)
        and ``prism`` (``instance.cfg`` + ``mmc-pack.json``). Logs, crash
        reports and debug files are never included; worlds and screenshots
        can be picked like any other file. ``options`` may carry a custom
        ``name``, pack ``version`` and the list of relative ``files`` to
        include (all files when omitted).
        """
        options = options if isinstance(options, dict) else {}
        selected_raw = options.get("files")
        selected = None
        if isinstance(selected_raw, list):
            selected = {str(item).replace("\\", "/")
                        for item in selected_raw if item}
        kind = str(fmt or "").strip().lower()
        if not kind and path:
            suffix = Path(str(path)).suffix.lower()
            kind = "mrpack" if suffix == ".mrpack" else "curseforge"
        kind = {"modrinth": "mrpack", "cf": "curseforge",
                "multimc": "prism", "": "mrpack"}.get(kind, kind)
        if kind not in ("mrpack", "curseforge", "prism"):
            return {"ok": False, "error": f"Unknown export format: {fmt}"}
        with self._lock:
            instance = self.active_instance()
            if instance is None:
                return {"ok": False, "error": "Select a profile first."}
            root = Path(instance["_root"])
            name = str(instance.get("name") or root.name)
            summary = self._summary(instance)
        custom_name = str(options.get("name") or "").strip()
        if custom_name:
            name = custom_name[:64]
        pack_version = (str(options.get("version") or "").strip()[:32]
                        or "1.0.0")
        if not path:
            safe = safe_filename(name)
            if kind == "mrpack":
                default_name = f"{safe}.mrpack"
                filters = (("Modrinth modpack", "*.mrpack"),
                           ("Zip archive", "*.zip"),
                           ("All files", "*.*"))
                default_ext = "mrpack"
            elif kind == "curseforge":
                default_name = f"{safe}-CurseForge.zip"
                filters = (("CurseForge modpack", "*.zip"),
                           ("All files", "*.*"))
                default_ext = "zip"
            else:
                default_name = f"{safe}-Prism.zip"
                filters = (("Prism instance", "*.zip"),
                           ("All files", "*.*"))
                default_ext = "zip"
            initial = Path.home() / "Downloads"
            try:
                picked = pick_save(
                    "Export profile", filters, default_ext, default_name,
                    str(initial if initial.is_dir() else Path.home()))
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not open the save dialog: {exc}"}
            if not picked:
                return {"ok": False, "cancelled": True}
            path = picked
        target = Path(str(path))
        suffix = target.suffix.lower()
        if kind == "mrpack":
            if suffix not in (".mrpack", ".zip"):
                target = target.with_suffix(".mrpack")
        elif suffix != ".zip":
            target = target.with_suffix(".zip")

        game_dir = instance_game_dir(root)
        mods_dir = instance_mods_dir(root)
        tracked = {}
        for project_id, entry in read_mods_state(root).items():
            if isinstance(entry, dict) and entry.get("filename"):
                tracked[safe_filename(str(entry["filename"]))] = (
                    str(project_id), entry)

        jars = []
        if mods_dir.is_dir():
            try:
                jars = [item for item in sorted(
                    mods_dir.iterdir(), key=lambda item: item.name.lower())
                    if item.is_file() and (
                        item.name.lower().endswith(".jar")
                        or item.name.lower().endswith(".jar.disabled"))]
            except OSError:
                jars = []

        if selected is not None:
            jars = [jar for jar in jars
                    if f"mods/{jar.name}" in selected]

        base = str(summary.get("base") or "")
        loader = str(summary.get("loader") or "any")
        loader_version = str(summary.get("loader_version") or "")
        if kind in ("curseforge", "prism"):
            return self._export_other_format(
                kind, target, name, root, game_dir, jars, summary, base,
                loader, loader_version, pack_version, selected)

        entries = []
        bundled_mods = []
        version_ids = []
        for jar in jars:
            # A switched-off mod travels as a disabled jar in overrides/.
            if jar.name.lower().endswith(".jar.disabled"):
                bundled_mods.append(jar)
                continue
            item = tracked.get(jar.name)
            if not item:
                continue
            entry = item[1]
            if str(entry.get("source") or "modrinth") != "modrinth":
                continue
            version_id = str(entry.get("version_id") or "")
            if version_id:
                version_ids.append(version_id)
            entries.append((jar, entry))
        versions = self._export_versions(version_ids)

        files = []
        for jar, entry in entries:
            version = versions.get(str(entry.get("version_id") or ""))
            remote = None
            if version:
                remote_files = version.get("files") or []
                remote = next(
                    (item for item in remote_files
                     if str(item.get("filename") or "") == jar.name),
                    None) or primary_file(version)
            url = str((remote or {}).get("url") or "")
            if not url:
                bundled_mods.append(jar)
                continue
            try:
                sha1, sha512 = self._hash_file(jar)
                size = jar.stat().st_size
            except OSError as exc:
                log.warning("Export: cannot hash %s: %s", jar.name, exc)
                bundled_mods.append(jar)
                continue
            files.append({
                "path": f"mods/{jar.name}",
                "hashes": {"sha1": sha1, "sha512": sha512},
                "env": {"client": "required", "server": "required"},
                "downloads": [url],
                "fileSize": size,
            })

        index = {
            "formatVersion": 1,
            "game": "minecraft",
            "versionId": pack_version,
            "name": name[:64],
            "summary": (f"Minecraft {summary.get('base') or '?'} · "
                        f"{summary.get('loader_label') or 'vanilla'}"
                        )[:256],
            "files": files,
        }
        dependencies = {}
        base = str(summary.get("base") or "")
        loader = str(summary.get("loader") or "any")
        loader_version = str(summary.get("loader_version") or "")
        if base:
            dependencies["minecraft"] = base
        if loader in ("fabric", "quilt", "forge", "neoforge") and loader_version:
            dependencies[f"{loader}-loader" if loader in (
                "fabric", "quilt") else loader] = loader_version
        if dependencies:
            index["dependencies"] = dependencies

        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_suffix(target.suffix + ".part")
        copied = 0
        try:
            with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED,
                                 allowZip64=True) as archive:
                archive.writestr(
                    "modrinth.index.json",
                    json.dumps(index, indent=2, ensure_ascii=False))
                for jar in bundled_mods:
                    archive.write(jar, f"overrides/mods/{jar.name}")
                    copied += 1
                for extra in self._export_extra_files(game_dir):
                    relative = extra.relative_to(game_dir).as_posix()
                    if selected is not None and relative not in selected:
                        continue
                    archive.write(extra, f"overrides/{relative}")
                    copied += 1
                for extra in self._export_world_screenshot_files(
                        game_dir, selected):
                    relative = extra.relative_to(game_dir).as_posix()
                    archive.write(extra, f"overrides/{relative}")
                    copied += 1
            os.replace(partial, target)
        except OSError as exc:
            try:
                partial.unlink(missing_ok=True)
            except OSError:
                pass
            return {"ok": False,
                    "error": f"Could not write the modpack: {exc}"}
        log.info("Profile exported: slug=%r path=%r downloads=%d bundled=%d",
                 summary.get("slug"), str(target), len(files), copied)
        return {
            "ok": True,
            "message": (f'Exported "{name}": {len(files)} downloads and '
                        f"{copied} bundled files."),
            "path": str(target),
        }
