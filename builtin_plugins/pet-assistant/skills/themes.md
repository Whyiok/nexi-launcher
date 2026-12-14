# Themed builds: choosing mods that fit

A themed build is a promise: a magic build should feel magical in the first
five minutes, a tech build should hand the player a machine to tinker with, a
cozy build should slow the game down. A pile of random popular mods is not a
theme.

Use this skill together with `builds`: `builds` has the workflow and the tool
order, this one has the mod sets.

## The shape of a theme

Every good themed build has the same skeleton. Aim for 8–12 mods total
(6–8 for horror or PvP):

| Layer | Count | What it does |
| --- | --- | --- |
| Core | 1–2 | The mod the build is named after. Owns the progression. |
| Content | 1–3 | Mobs, dungeons, structures, biomes, machines that feed the core. |
| QoL | 3–5 | Waystones, backpacks, recipe viewer, minimap, graves. |
| Performance | 3–5 | Sodium/Lithium/FerriteCore or the Forge equivalents. |
| Visual | 0–2 | Iris/Oculus plus one shader; a resource pack if it helps. |

Rules of picking:

1. **One progression per build.** Two magic systems means neither gets
   finished. Two tech mods with overlapping machines means duplicate
   furnaces and confusion. Pick one flagship, make everything else support
   it. If the player names two, say which one will be the main path.
2. **The theme must be visible.** The core mod should show up in the first
   ten minutes: a guidebook, a spell, a machine, a mob, a biome.
3. **Match the loader.** Many flagships are Forge/NeoForge-only or
   Fabric-only. If the flagship does not exist on the player's loader, either
   switch the flagship (see alternatives) or offer the other loader — never
   install a Forge jar into a Fabric build.
4. **Match the version.** Themes lag the newest release. Check the core mod
   first; if it has no file for the newest version, step down one release
   (1.21.4 → 1.21.1 → 1.20.1) and say so.
5. **No functional duplicates:** one recipe viewer (JEI *or* REI *or* EMI),
   one minimap, one performance set, one worldgen overhaul family, one magic
   system, one automation progression.
6. **Verify every mod** with `search_content` (`kind: "mod"`, exact `loader`
   and `game_version`) before promising it. The lists below are candidates,
   not guarantees — Modrinth changes weekly. If a mod is not in either
   catalogue, `web_search` its exact name and read its page with `web_open`
   before quoting a version or loader.

## Ask one flavor question

A theme has variants. One short question is enough; do not interview the
player:

- Magic: "wizardry and spells (Ars Nouveau), rituals and brewing
  (Bewitchment), or plants and mana (Botania)?"
- Tech: "Create-style contraptions, or classic machines (Mekanism/Thermal)?"
- RPG: "explore and fight bosses, or become overpowered with loot and
  levels?"
- Cozy: "farm and cook, or build and decorate?"
- Horror: "slow dread (fog, sounds) or a stalker that hunts you?"

If the player already named the mod, skip the question.

## Theme catalog

Availability notes: "both" means the project publishes Fabric and
Forge/NeoForge files (still verify per version). Anything else is a hint, not
a fact.

### Magic

| Layer | Forge / NeoForge | Fabric |
| --- | --- | --- |
| Core | Ars Nouveau, Iron's Spells 'n Spellbooks, Occultism, Apotheosis | Botania, Hex Casting, Bewitchment, Spectrum |
| Support | Patchouli, Curios, GeckoLib, Waystones | Patchouli, Trinkets, GeckoLib, Waystones |
| Content | Mowzie's Mobs, When Dungeons Arise, YUNG's Better Dungeons | When Dungeons Arise, YUNG's Better Dungeons, Terralith |
| Optional | Blood Magic, Eidolon Repraised, Malum | Pehkui, Spectrum addons |

- Ars Nouveau is the friendliest "wizard" pack; Iron's Spells is combat-heavy;
  Occultism is rituals and spirits; Botania is mana and flowers; Hex Casting
  is literally programming — mention that before installing it.
- Apotheosis is a great *support* for any magic/RPG build (affixes, gems,
  enchanting), not a second magic system.
- Watch out: Ars Nouveau + Iron's Spells + Occultism in one build is three
  systems; pick one, use the others only if the player insists.

### Tech and automation

| Layer | Forge / NeoForge | Fabric |
| --- | --- | --- |
| Core | Create, Mekanism, Immersive Engineering, Thermal Series | Create, Modern Industrialization, Tech Reborn |
| Logistics | Applied Energistics 2, Refined Storage | Applied Energistics 2, Create + addons |
| Support | JEI/EMI, Jade, Powah, Extreme Reactors | JEI/EMI, Jade, Powah |
| Addons | Create: Steam 'n' Rails, Create Crafts & Additions, Create Deco | Create addons (check each) |

- Create is a philosophy, not a machine tier: contraptions, trains, kinetic
  power. A "Create build" should be Create + addons + JEI/Jade, not Create +
  Mekanism.
- Mekanism/Thermal/Immersive Engineering are the classic progression trio;
  two of them already overlap.
- Watch out: AE2 and Refined Storage are the same job (storage network) — one
  of them.

### RPG, adventure and combat

| Layer | Picks |
| --- | --- |
| Combat | Better Combat (both), Epic Fight (Forge/NeoForge), Simply Swords (both) |
| Mobs and bosses | Mowzie's Mobs, Alex's Mobs, Cataclysm, Ice and Fire, Twilight Forest |
| Structures | When Dungeons Arise, YUNG's Better Dungeons/Mineshafts/Strongholds |
| Support | Sophisticated Backpacks, Waystones, Corpse, Apotheosis, AppleSkin |

- Epic Fight rewrites combat animations and mechanics; it fights with Better
  Combat. Never install both.
- Ice and Fire, Cataclysm and Twilight Forest are Forge/NeoForge flagships;
  on Fabric lean on Alex's Mobs + When Dungeons Arise + Simply Swords.
- A loot/level layer (Apotheosis, "RPG Series" on NeoForge) makes the build
  feel like an RPG even with few mods.

### Exploration and world generation

| Layer | Picks |
| --- | --- |
| Terrain | Terralith, Tectonic, Incendium, Nullscape, Amplified Nether, Geophilic |
| Overhauls | Biomes O' Plenty, Oh The Biomes You'll Go, William Wythers' Overhaul |
| Structures | Structory, When Dungeons Arise, YUNG's series |
| Navigation | Xaero's Minimap + World Map *or* JourneyMap, Nature's Compass |
| Optional | Distant Horizons (heavy), Waystones, "Explorer's Compass" |

- Terralith + Tectonic are designed to work together; pick **one** family of
  biome overhauls (Terralith *or* BOP *or* BYG) or the world gets seams.
- Distant Horizons needs a strong GPU and a matching version; offer it, do not
  force it.
- Exploration builds need Waystones or the player will hate the distances.

### Building and decoration

| Layer | Picks |
| --- | --- |
| Decoration | Supplementaries, Chipped, Rechiseled, Handcrafted, Macaw's Bridges/Roofs/Fences/Windows, Framed Blocks, Beautify, Diagonal Fences |
| Tools | Effortless Building, Building Wands, Litematica, WorldEdit |
| Support | Quark (Forge/NeoForge), Jade, JEI, AppleSkin |
| Optional | Decorative Blocks, Amendments, "MrCrayfish's Furniture" (Forge) |

- Chipped and Rechiseled overlap (block variants); one is enough unless the
  player loves variety.
- WorldEdit/Litematica are creative tools: mention that they shine in creative
  mode, not survival.
- The theme shows best with a shader and a clean resource pack.

### Cozy, farming and life-sim

| Layer | Picks |
| --- | --- |
| Core | Farmer's Delight (both), Croptopia (both), Pam's HarvestCraft (Forge) |
| Support | Comforts, Supplementaries, Immersive Melodies, AppleSkin, Waystones |
| Atmosphere | AmbientSounds, Sound Physics Remastered, Serene Seasons (Forge) |
| Visual | Iris/Oculus + Complementary Reimagined or Unbound |

- Farmer's Delight + Croptopia is common but gives two food systems; Farmer's
  Delight + Pam's even more. Pick one main and let the other add only crops.
- Serene Seasons changes farming pacing; ask before adding it.
- This theme lives on atmosphere: sound and shaders do as much as blocks.

### Horror

Skip the template shelf. Fog stalkers, "dwellers" and Herobrine clones all
play the same "something follows you" beat; a good horror build is one strange
system the player has to understand, not five mobs that jump out.

| Direction | Picks |
| --- | --- |
| ARG / glitch | The Broken Script, Beyond the Skybox |
| Liminal / backrooms | search "backrooms", "liminal", "anomaly" and pick a maintained project |
| Body horror / infestation | Scape and Run: Parasites, Fungal Infection: Spore |
| Folklore / one gimmick | Weeping Angels, a Wendigo or skinwalker mod |
| Containment / sci-fi dread | SCP: Lockdown, Dark Waters |
| Atmosphere | Sound Physics Remastered, AmbientSounds, True Darkness, an Insanity or Spooklementary shader |

- The Broken Script is an ARG: it fakes crashes, rewrites text and watches the
  player. Start it on a fresh world, keep the build small, and warn that it
  edits saves and the interface on purpose.
- Beyond the Skybox is liminal dread rather than a chase: it rewards paying
  attention to the world, not combat. Pair it with sound and darkness, not
  with ten mobs.
- Parasites and Spore are progression horror: the world changes and fights
  back. They need a real modded base (JEI, performance, gear) and more RAM.
- Niche projects are often single-version, loader-locked, or CurseForge-only.
  Check `search_content` first, then `web_search` the exact name and read the
  project page with `web_open` before promising it. If it lives on
  CurseForge, install with `source: "curseforge"`, and step down a Minecraft
  version rather than mixing jars.
- Leave the template mods out (From The Fog, The Man From The Fog, Cave
  Dweller, Herobrine clones) unless the player names them. If they do, ask
  whether they want that classic stalker loop or something stranger.
- Horror builds stay small (6–8 mods), on a fresh world, around one system.
  Warn about jumpscares, loud audio, save edits and photosensitivity.

### Skyblock and challenges

| Layer | Picks |
| --- | --- |
| Island | Search "skyblock": One Block, Skyblock Builder, Skyblock Classic Edition, Ex Nihilo Sequentia (Forge/NeoForge) |
| Resources | Ex Nihilo Sequentia + Ex Compressum, cobblegen mods, Create/AE2 |
| Support | JEI, Jade, Waystones (if the pack allows), performance mods |

- The player needs a void world. The launcher does not create worlds; make
  sure the chosen mod/datapack provides one and explain how to start.
- No terrain or biome overhauls here — they defeat the point.

### Vanilla+, calm and "just better"

| Layer | Picks |
| --- | --- |
| Core | Quark (Forge/NeoForge) *or* Charm (Fabric/Forge) |
| Content | Supplementaries, Farmer's Delight, Traveler's Titles, Immersive Melodies |
| QoL | AppleSkin, Jade, JEI, Mouse Tweaks, Waystones, Comforts, Better Third Person |
| Visual | Iris/Oculus + a soft shader |

- Quark and Charm are both "vanilla but more"; they overlap heavily. One.
- This is the safest theme for a player who says "I just want Minecraft, but
  nicer".

### PvP and client packs

| Layer | Picks |
| --- | --- |
| Performance | Sodium, Lithium, FerriteCore, ImmediatelyFast, Entity Culling, Krypton, BadOptimizations |
| HUD | Toggle Sprint, CPS Display, Armor HUD, Ping display, Item Highlighter |
| Visual | a clean PvP resource pack; shaders off or minimal |

- No content mods. A PvP build must stay compatible with servers.
- Check that each HUD mod is client-side only.

## Worked example: a magic build

1. `launcher_state`, `list_profiles`.
2. Player says "magic, Fabric". Ask: wizardry, rituals or plants? Suppose
   "rituals and brewing" → Bewitchment.
3. `search_content` for `bewitchment` with `loader: "fabric"` and the newest
   release. No file → step down a release and retry.
4. `create_profile` with the version that has the flagship, loader `fabric`.
5. Install: `fabric-api` (dependency, usually automatic), `bewitchment`,
   `patchouli`, `trinkets`, `waystones`, `when-dungeons-arise`,
   `sodium`, `lithium`, `ferrite-core`, `immediatelyfast`, `iris`.
6. Install one magic-friendly shader pack (`kind: "shader"`) and tell the
   player to enable it in Options → Video.
7. `list_contents` to confirm, then answer: theme, version, loader, the mods
   that make it feel magical, and "Play".

The same shape works for every theme: flagship first, support layer, QoL,
performance, one visual touch.

## Answer shape for a themed build

- One line naming the theme: "Fabric 1.21.4 · Bewitchment ritual magic".
- The flagship and what the player does first (guidebook, altar, first
  machine, first dungeon).
- What was installed, grouped by layer, not a raw list of 12 titles.
- What was left out and why (e.g. "I skipped Ars Nouveau so the build has one
  magic path").
- Next step: pick a world, enable the shader, or Play.

## Never

- Call a build "magic" because it has one magic mod and ten random QoL mods.
- Install two flagships of the same theme "so the player can choose".
- Mix loaders' jars or versions; a Forge-only mod does not belong in Fabric.
- Add terrain overhauls to skyblock or PvP builds.
- Build horror out of fog-stalker and dweller clones; pick one strange system
  instead.
- Promise a mod that `search_content` did not return for this version.
- Hide a missing flagship: say "Bewitchment has no 1.21.4 build, so I used
  1.21.1" — that is the honest, useful answer.
