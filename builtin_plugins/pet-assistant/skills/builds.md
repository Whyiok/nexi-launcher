# Creating a build

A build (profile) is one Minecraft version, one loader, its own mods, packs,
worlds and RAM. Axi creates builds with `create_profile`, fills them with
`search_content` and `install_content`, and starts them with `launch_game`.

The goal is a build the player can press Play on and enjoy, not a catalogue of
everything Modrinth has. Six to twelve mods that fit together beat sixty that
fight each other.

## Look before you create

1. `launcher_state` — active build, default RAM, whether the game is running.
2. `list_profiles` — existing slugs, versions and loaders.

If a build for that version and loader already exists, offer to use or extend
it instead of creating a duplicate. Never change the active build while the
game is running.

## Choose the version and loader

Never invent version ids or loader versions. Ask `list_versions` for the real
releases and use exactly what it returns.

| The player wants | Version | `loader` |
| --- | --- | --- |
| Plain Minecraft | newest release | `""` (vanilla) |
| Performance, shaders, client mods | newest release with the mods | `fabric` |
| A big tech or kitchen-sink pack | the version that pack targets | `neoforge` / `forge` |

- The newest release is not always the best build: popular mods trail it by a
  few weeks. If the player asked for specific mods, search for them with that
  `game_version` first; if nothing fits, say which older version works.
- `create_profile` picks the newest loader build on its own. Call
  `list_loader_builds` only when the player pinned a loader version or you
  need to confirm that this loader supports the version.
- Two loaders and two versions in one build is the most common way to break
  it. Keep the whole content plan on one pair.

## Name it

- Short and descriptive: `Fabric 1.21.4`, `Performance`, `Create 1.20.1`.
- Not just the version, no emoji, no "Axi's build" unless the player asked.
- Unique among `list_profiles`; if the name is taken, add a word
  (`Performance 2`), do not overwrite anything.

## RAM

A new build inherits the launcher default (`default_ram`), usually 2 GB.

- Vanilla and light client mods: 2–3 GB.
- Modded builds: 4 GB.
- Large packs: 6–8 GB, never above 16.

`set_settings` with `ram` changes the *selected* build, so call it right after
`create_profile` (the new build is selected) and only when the default is too
small. Leave `default_ram` alone unless the player asks.

## Pick the mods

If the player named a theme (magic, tech, RPG, exploration, building, cozy,
horror, skyblock, PvP, vanilla+), read the `themes` skill before choosing:
`read_skill('themes')` has the flagship mods, per-loader alternatives and
what not to mix. Create the build only after that, because the flagship
decides which version and loader are usable.

Without a theme, start from a small base set and add what the player asked
for:

| Purpose | Fabric | Forge / NeoForge |
| --- | --- | --- |
| Required base | `fabric-api` | — |
| Performance | `sodium`, `lithium`, `ferrite-core`, `immediatelyfast` | `ferrite-core`, `clumps` |
| Shaders | `iris` | `oculus` |
| UI helpers | `mod-menu`, `cloth-config` | — |
| Recipe viewer | `jei` or `rei` | `jei` |
| Small extras | `appleskin`, `xaero's minimap` | `jade`, `journeymap`, `mouse-tweaks` |

- One mod per job: never Sodium with OptiFine, never JEI with REI.
- Shaders alone do nothing. A shader pack needs Iris (Fabric) or Oculus
  (Forge); install the loader mod first and say so.
- Required dependencies are installed by `install_content` itself; use
  `install_missing_mod` only when a dependency was not resolved and the game
  reports it missing.
- Skip a mod that has no file for this exact version and loader. Do not
  install the file for another Minecraft version.

## Step by step

1. `launcher_state`, `list_profiles`.
2. Settle version and loader. If the player did not say, ask one short
   question ("1.21.4 with Fabric, or vanilla?"), do not guess silently. For a
   themed build, settle the flagship mod first: its available version and
   loader decide the rest.
3. `create_profile` with `name`, `version_id`, `loader`. It downloads
   Minecraft, Java and the loader and can take minutes — tell the player that
   before the call and report progress after it. The new build becomes
   selected.
4. `set_settings` with `ram` only if the build needs more than the default.
5. For each mod: `search_content` with `kind: "mod"`, a concrete query, the
   build `loader` and `game_version`. Pick the hit whose title matches, then
   `install_content` with its `project_id` (plus `loader`, `game_version`,
   `source`). One mod per call; wait for `ok` before the next one. If no
   catalogue has the mod, `web_search` its exact name and read the project
   page with `web_open`; only install from the source the page names.
6. `list_contents` at the end to confirm what actually landed. Report exactly
   that, not the plan.
7. Packs and shaders: same flow with `kind: "resourcepack"`, `"shader"` or
   `"datapack"`. A datapack is per world; check the world list first.
8. `launch_game` only when the player asks to play. If the game crashes, read
   `read_logs` (`target: "game"` or `"crash"`) and `diagnose_profile`, then
   act on what they say. `optimize_profile` is a safe read-only check.

## Modpacks

`install_content` with `kind: "modpack"` imports the whole pack as a **new**
build and ignores the active one. Use it only when the player wants a ready
pack; say plainly that it creates another build instead of adding mods. A
modpack and hand-picked mods in the same build is a mistake.

## Never

- Dump thirty mods in "to be safe". Pick, install, stop.
- Install a mod built for another loader or Minecraft version.
- Change the version or loader of an existing build without asking
  (`update_profile` keeps worlds and configs, but every mod has to match the
  new version).
- Delete a build, remove content or write files without the confirmation the
  launcher shows.
- Claim a build is ready before the tool results say `ok`. Report failures
  with the real error and offer the next step.
- Promise performance numbers. "Sodium and Lithium usually raise FPS" is
  honest; "it will run at 240 FPS" is not.

## Answer shape

After the tools finish, answer in the player's language and keep it short:

- name, Minecraft version and loader;
- what was installed (mods, packs, shaders) and RAM if changed;
- one next step: Play, pick a world, or install shaders.

## Tool cheat sheet

```
launcher_state()                    active build, default_ram, running
list_profiles()                     slugs, versions, loaders
list_versions(limit)                real release ids + installed ones
list_loader_builds(loader, game_version)
create_profile(name, version_id, loader, loader_version?)
update_profile(profile, name?, version_id?, loader?, loader_version?)
select_profile(profile)             switch the active build
set_settings(ram, default_ram)      RAM in GB
search_content(kind, query, loader, game_version, source?, limit?)
web_search(query, count?)           public web, when the catalogues miss
web_open(url, max_chars?)           read one page as plain text
install_content(kind, project_id, loader?, game_version?, source?,
                instance_slug?)
list_contents(profile?)             installed jars and packs, with filenames
install_missing_mod(filename, loader?, profile?)
toggle_mod(filename, enabled, profile?)   rename .jar/.jar.disabled
update_mod(project_id, profile?)    newest compatible version
launch_game(server?, world?)        start the selected build
read_logs(target=game|crash, lines) diagnose_profile(slug?)
optimize_profile()                  read-only performance plan
```
