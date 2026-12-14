"""Full "Optimize this build" action: review first, then apply.

The plan is deliberately side-effect free. It resolves performance mods that
have a real file for the build's Minecraft version and loader, compares the
build's game options with a tuned set, and picks a heap size. The page shows
every step in a modal and sends back only the ids the player kept ticked.
"""

from ..game_options import normalize_defaults, read_game_options
from ..instances import (
    installed_mod_entry, instance_game_dir, instance_mods_dir,
    resolve_mod_file, write_instance,
)
from ..jvm import preset_args, preset_id_for, preset_label
from ..logging_setup import log
from ..optimizer import optimized_ram, resolve_mods
from ..system import total_memory_gb

import time

PARTICLES_LABELS = {0: "All", 1: "Decreased", 2: "Minimal"}

SETTING_LABELS = {"particles": "Particles",
                  "render_distance": "Render distance",
                  "fps_limit": "Frame rate limit"}

LOADER_LABELS = {"fabric": "Fabric", "forge": "Forge",
                 "neoforge": "NeoForge", "quilt": "Quilt"}


def _merge_optimize_record(previous, mods, settings_before, jvm_before):
    """Keep one record of everything the launcher changed for this build.

    Repeated optimize runs accumulate mods, but the earliest saved values win,
    so turning optimization off always restores the state before the first
    run.
    """
    record = dict(previous or {})
    try:
        record["applied_at"] = float(record.get("applied_at") or time.time())
    except (TypeError, ValueError):
        record["applied_at"] = time.time()
    merged = {}
    old_mods = record.get("mods")
    for item in (old_mods if isinstance(old_mods, list) else []) + list(mods):
        if not isinstance(item, dict):
            continue
        key = str(item.get("project_id") or item.get("slug") or "")
        if key and key not in merged:
            merged[key] = dict(item)
    if merged:
        record["mods"] = list(merged.values())
    old_settings = record.get("settings_before")
    merged_settings = dict(settings_before or {})
    if isinstance(old_settings, dict):
        merged_settings.update(old_settings)
    if merged_settings:
        record["settings_before"] = merged_settings
    if jvm_before and not isinstance(record.get("jvm_before"), dict):
        record["jvm_before"] = dict(jvm_before)
    return record


class OptimizeApi:
    def _optimize_plan(self, instance, game, family):
        """Describe every step without touching the profile."""
        root = instance["_root"]
        mods_dir = instance_mods_dir(root)
        jars = []
        if mods_dir.is_dir():
            try:
                jars = [path.name.lower() for path in mods_dir.glob("*.jar")]
            except OSError:
                jars = []
        mod_count = len(jars)
        optifine = any("optifine" in name for name in jars)

        resolved, skipped = resolve_mods(game, family)
        renderer_words = ("sodium", "embeddium", "rubidium")
        renderer_installed = any(
            word in name for name in jars for word in renderer_words)
        actions = []
        installed = []
        notes = []
        for mod in resolved:
            entry = installed_mod_entry(root, mod["project_id"], mod["slug"])
            if entry:
                path = resolve_mod_file(
                    mods_dir, str(entry.get("filename") or ""))
                if path is not None and path.name.lower().endswith(".disabled"):
                    actions.append({
                        "id": f"mod:{mod['slug']}",
                        "kind": "mod",
                        "title": mod["title"],
                        "detail": ("Installed but switched off — the launcher "
                                   "will enable it."),
                        "version": str(entry.get("version_number") or ""),
                        "filename": str(entry.get("filename") or ""),
                        "size": 0,
                        "project_id": mod["project_id"],
                        "slug": mod["slug"],
                        "was_disabled": True,
                        "enabled": True,
                    })
                    continue
                installed.append({
                    "title": mod["title"],
                    "version": str(entry.get("version_number") or ""),
                    "filename": str(entry.get("filename") or ""),
                })
                continue
            if optifine and mod["slug"] in ("sodium", "embeddium"):
                skipped.append({
                    "slug": mod["slug"], "title": mod["title"],
                    "reason": ("OptiFine is installed and conflicts with this "
                               "renderer."),
                })
                continue
            if (renderer_installed
                    and mod["slug"] in ("sodium", "embeddium")):
                skipped.append({
                    "slug": mod["slug"], "title": mod["title"],
                    "reason": "Another renderer is already installed.",
                })
                continue
            actions.append({
                "id": f"mod:{mod['slug']}",
                "kind": "mod",
                "title": mod["title"],
                "detail": mod["why"],
                "version": mod["version"],
                "filename": mod["filename"],
                "size": mod["size"],
                "project_id": mod["project_id"],
                "slug": mod["slug"],
                "enabled": True,
            })
        if optifine:
            notes.append("OptiFine is installed: remove it for the full effect "
                         "of the performance mods.")

        # Game options: only change what is actually set higher (or lower for
        # the frame cap) than the tuned value.
        current = normalize_defaults(instance.get("game_defaults"))
        current.update(read_game_options(instance_game_dir(root)))
        if current["particles"] != 2:
            actions.append({
                "id": "setting:particles",
                "kind": "setting",
                "title": "Particles",
                "detail": (f"{PARTICLES_LABELS.get(current['particles'], 'All')}"
                           " → Minimal"),
                "values": {"particles": 2},
                "enabled": True,
            })
        if current["render_distance"] > 8:
            actions.append({
                "id": "setting:render_distance",
                "kind": "setting",
                "title": "Render distance",
                "detail": f"{current['render_distance']} chunks → 8 chunks",
                "values": {"render_distance": 8},
                "enabled": True,
            })
        if current["fps_limit"] < 260:
            actions.append({
                "id": "setting:fps_limit",
                "kind": "setting",
                "title": "Frame rate limit",
                "detail": f"{current['fps_limit']} → Unlimited",
                "values": {"fps_limit": 260},
                "enabled": True,
            })

        # Java: Aikar's flags plus a heap that fits the mod count after the
        # new mods are installed (they go into the plan, not the folder yet).
        args = self._java_args_of(instance)
        try:
            current_ram = int(instance.get("ram") or self.ram)
        except (TypeError, ValueError):
            current_ram = int(self.ram)
        target_ram = optimized_ram(mod_count + len(
            [action for action in actions if action["kind"] == "mod"]),
            total_memory_gb(), self.RAM_MIN, self.RAM_MAX)
        if preset_id_for(args) != "aikar" or current_ram != target_ram:
            actions.append({
                "id": "jvm",
                "kind": "jvm",
                "title": "Java arguments",
                "detail": (f"Aikar's flags · heap {current_ram} GB → "
                           f"{target_ram} GB"),
                "ram": target_ram,
                "preset": "aikar",
                "enabled": True,
            })
        else:
            notes.append("Java flags and memory are already optimal.")

        return {
            "game": game,
            "loader": family,
            "loader_label": LOADER_LABELS.get(family, family.title()),
            "mods_count": mod_count,
            "actions": actions,
            "installed": installed,
            "skipped": skipped,
            "notes": notes,
            "ram": target_ram,
        }

    def optimize_plan(self):
        """Build the review card contents for the selected profile."""
        instance, game, detected = self._instance_game()
        if instance is None:
            return {"ok": False, "error": "Select a build first."}
        family = self._loader_family(detected)
        if family in ("", "any"):
            return {"ok": False,
                    "error": ("This build has no mod loader — install Fabric, "
                              "Forge or NeoForge first.")}
        plan = self._optimize_plan(instance, game, family)
        plan["ok"] = True
        plan["name"] = str(instance.get("name") or "This build")
        return plan

    def optimize_apply(self, ids=None):
        """Apply the ticked plan steps to the selected profile."""
        instance, game, detected = self._instance_game()
        if instance is None:
            return {"ok": False, "error": "Select a build first."}
        family = self._loader_family(detected)
        if family in ("", "any"):
            return {"ok": False,
                    "error": ("This build has no mod loader — install Fabric, "
                              "Forge or NeoForge first.")}
        chosen_ids = None
        if isinstance(ids, (list, tuple)):
            chosen_ids = {str(item) for item in ids}
        plan = self._optimize_plan(instance, game, family)
        chosen = [action for action in plan["actions"]
                  if chosen_ids is None or action["id"] in chosen_ids]
        if not chosen:
            return {"ok": False, "error": "Select at least one change."}

        root = instance["_root"]
        slug = str(instance.get("_slug") or "")
        name = str(instance.get("name") or "This build")

        # Snapshot what the build looks like before the launcher touches it,
        # so "Turn off optimization" can restore the player's own values.
        args_before = list(self._java_args_of(instance))
        try:
            ram_before = int(instance.get("ram") or self.ram)
        except (TypeError, ValueError):
            ram_before = int(self.ram)
        options_before = normalize_defaults(instance.get("game_defaults"))
        options_before.update(read_game_options(instance_game_dir(root)))
        with self._lock:
            previous = instance.get("optimize")
        previous = dict(previous) if isinstance(previous, dict) else {}

        installed = []
        recorded_mods = []
        failed = []
        for action in chosen:
            if action["kind"] != "mod":
                continue
            self._status("mods", f"Installing {action['title']}…")
            result = self.mods_install(action["project_id"], family,
                                       slug=action["slug"],
                                       game_version=game)
            if result and result.get("ok"):
                installed.append(action["title"])
                recorded_mods.append({
                    "project_id": action["project_id"],
                    "slug": action["slug"],
                    "filename": action["filename"],
                    "title": action["title"],
                    "was_disabled": bool(action.get("was_disabled")),
                })
            else:
                failed.append(f"{action['title']}: "
                              f"{(result or {}).get('error') or 'failed'}")

        settings = {}
        for action in chosen:
            if action["kind"] == "setting":
                settings.update(action.get("values") or {})
        with self._lock:
            switched = self.selected_slug != slug
        if switched:
            message = (f'"{name}": mods were installed, but the build was '
                       "switched before the remaining steps were applied.")
            return {"ok": bool(installed), "message": message,
                    "installed": installed, "failed": failed,
                    "state": self.state()}
        settings_before = {}
        if settings:
            # Start from the real options.txt values so tuning one key never
            # resets another option the player picked in the game.
            base = normalize_defaults(instance.get("game_defaults"))
            base.update(read_game_options(instance_game_dir(root)))
            base.update(settings)
            result = self.apply_game_defaults(base)
            if result and result.get("ok"):
                settings_before = {key: options_before[key] for key in settings
                                   if key in options_before}
            else:
                failed.append("Game settings: "
                              f"{(result or {}).get('error') or 'failed'}")

        jvm = next((action for action in chosen
                    if action["kind"] == "jvm"), None)
        jvm_before = None
        with self._lock:
            active = self.active_instance()
            if active is None:
                failed.append("Java arguments: profile disappeared")
            else:
                if jvm is not None:
                    jvm_before = {"java_args": args_before,
                                  "ram": ram_before}
                    active["java_args"] = list(preset_args("aikar"))
                    active["ram"] = int(jvm["ram"])
                    self.ram = int(jvm["ram"])
                if recorded_mods or settings_before or jvm_before:
                    active["optimize"] = _merge_optimize_record(
                        previous, recorded_mods, settings_before, jvm_before)
                write_instance(root, active)
                self._save()

        parts = []
        if installed:
            parts.append(f"installed {len(installed)} mods")
        if settings:
            parts.append(f"tuned {len(settings)} game settings")
        if jvm is not None:
            parts.append(f"set {int(jvm['ram'])} GB and Aikar's flags")
        message = (f'"{name}" optimized: ' + ", ".join(parts) + "."
                   if parts else f'Nothing was changed for "{name}".')
        if failed:
            message += f" {len(failed)} step(s) failed: " + "; ".join(failed)
        log.info("Profile optimized: slug=%r mods=%d settings=%d ram=%s "
                 "failed=%d", slug, len(installed), len(settings),
                 int(jvm["ram"]) if jvm else None, len(failed))
        return {
            "ok": bool(parts),
            "message": message,
            "installed": installed,
            "failed": failed,
            "state": self.state(),
        }

    def optimize_disable_plan(self):
        """What turning the launcher's optimization off would restore."""
        with self._lock:
            instance = self.active_instance()
            record = (dict(instance.get("optimize"))
                      if instance is not None
                      and isinstance(instance.get("optimize"), dict) else {})
        if instance is None:
            return {"ok": False, "error": "Select a build first."}
        if not record:
            return {"ok": False,
                    "error": "The launcher has not optimized this build."}
        root = instance["_root"]
        mods_dir = instance_mods_dir(root)
        mods = []
        for item in record.get("mods") or []:
            if not isinstance(item, dict):
                continue
            entry = installed_mod_entry(root, str(item.get("project_id") or ""),
                                        str(item.get("slug") or ""))
            if not entry:
                path = resolve_mod_file(
                    mods_dir, str(item.get("filename") or ""))
                if path is None:
                    continue
                entry = {"filename": path.name}
            mods.append({
                "title": str(item.get("title") or item.get("slug") or "Mod"),
                "detail": str(entry.get("filename")
                              or item.get("filename") or ""),
            })
        settings = []
        before = record.get("settings_before")
        before = before if isinstance(before, dict) else {}
        for key, value in before.items():
            label = SETTING_LABELS.get(key, key)
            if key == "particles":
                detail = ("Restore: "
                          f"{PARTICLES_LABELS.get(int(value), 'All')}")
            elif key == "render_distance":
                detail = f"Restore: {int(value)} chunks"
            elif key == "fps_limit":
                detail = ("Restore: Unlimited" if int(value) >= 260
                          else f"Restore: {int(value)}")
            else:
                detail = f"Restore: {value}"
            settings.append({"title": label, "detail": detail})
        jvm_row = None
        jvm = record.get("jvm_before")
        if isinstance(jvm, dict):
            args = [str(item) for item in jvm.get("java_args") or []]
            ram = jvm.get("ram")
            label = preset_label(preset_id_for(args)) if args \
                else "Launcher default"
            detail = f"Restore: {label}"
            if ram:
                detail += f" · {int(ram)} GB"
            jvm_row = {"title": "Java arguments", "detail": detail}
        if not (mods or settings or jvm_row):
            return {"ok": False, "error": "There is nothing to restore."}
        return {
            "ok": True,
            "name": str(instance.get("name") or "This build"),
            "mods": mods,
            "settings": settings,
            "jvm": jvm_row,
        }

    def optimize_disable(self):
        """Undo the launcher's optimization: mods, options and Java flags."""
        with self._lock:
            instance = self.active_instance()
            record = (dict(instance.get("optimize"))
                      if instance is not None
                      and isinstance(instance.get("optimize"), dict) else {})
        if instance is None:
            return {"ok": False, "error": "Select a build first."}
        if not record:
            return {"ok": False,
                    "error": "The launcher has not optimized this build."}
        root = instance["_root"]
        slug = str(instance.get("_slug") or "")
        name = str(instance.get("name") or "This build")

        removed = []
        failed = []
        for item in record.get("mods") or []:
            if not isinstance(item, dict):
                continue
            project_id = str(item.get("project_id") or "")
            mod_slug = str(item.get("slug") or "")
            entry = installed_mod_entry(root, project_id, mod_slug)
            if not entry:
                path = resolve_mod_file(
                    instance_mods_dir(root), str(item.get("filename") or ""))
                if path is None:
                    continue
                entry = {"filename": path.name}
            filename = str(entry.get("filename") or item.get("filename") or "")
            if item.get("was_disabled"):
                result = self.mods_toggle(filename, False,
                                          instance_slug=slug)
            else:
                result = self.mods_uninstall(project_id, filename,
                                             instance_slug=slug)
            if result and result.get("ok"):
                removed.append(str(item.get("title") or mod_slug or "Mod"))
            else:
                failed.append(f"{item.get('title') or mod_slug}: "
                              f"{(result or {}).get('error') or 'failed'}")

        before = record.get("settings_before")
        before = before if isinstance(before, dict) else {}
        with self._lock:
            switched = self.selected_slug != slug
        if switched:
            message = (f'"{name}": the launcher removed its mods, but the '
                       "build was switched before settings were restored.")
            return {"ok": bool(removed), "message": message,
                    "removed": removed, "failed": failed,
                    "state": self.state()}
        restored_settings = 0
        if before:
            base = normalize_defaults(instance.get("game_defaults"))
            base.update(read_game_options(instance_game_dir(root)))
            for key in list(before):
                if key in base:
                    base[key] = before[key]
            result = self.apply_game_defaults(base)
            if result and result.get("ok"):
                restored_settings = len(before)
            else:
                failed.append("Game settings: "
                              f"{(result or {}).get('error') or 'failed'}")

        jvm = record.get("jvm_before")
        restored_jvm = isinstance(jvm, dict)
        with self._lock:
            active = self.active_instance()
            if active is not None and active.get("_slug") == slug:
                if restored_jvm:
                    args = [str(item) for item in jvm.get("java_args") or []]
                    if args:
                        active["java_args"] = args
                    else:
                        active.pop("java_args", None)
                    try:
                        ram = int(jvm.get("ram") or self.ram)
                    except (TypeError, ValueError):
                        ram = int(self.ram)
                    ram = max(self.RAM_MIN, min(self.RAM_MAX, ram))
                    active["ram"] = ram
                    self.ram = ram
                # Keep the record when something failed, so pressing the
                # button again can retry the remaining steps.
                if not failed:
                    active.pop("optimize", None)
                write_instance(root, active)
                self._save()

        parts = []
        if removed:
            parts.append(f"removed {len(removed)} mods")
        if restored_settings:
            parts.append(f"restored {restored_settings} game settings")
        if restored_jvm:
            parts.append("restored Java flags and memory")
        message = (f'Optimization turned off for "{name}": '
                   + ", ".join(parts) + "."
                   if parts else f'Optimization turned off for "{name}".')
        if failed:
            message += f" {len(failed)} step(s) failed: " + "; ".join(failed)
        log.info("Profile optimization disabled: slug=%r mods=%d settings=%d "
                 "jvm=%s failed=%d", slug, len(removed), restored_settings,
                 restored_jvm, len(failed))
        return {
            "ok": not failed,
            "message": message,
            "removed": removed,
            "failed": failed,
            "state": self.state(),
        }
