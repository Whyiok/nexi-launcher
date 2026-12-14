# The launcher interface: where things live

The whole UI is one HTML page, `webui/index.html`, with classic scripts in
`webui/js/` and one stylesheet, `webui/style.css`. There is no build step.
Everything runs in WebView2, so standard DOM, CSS and ES2022 are available.

Read these files before integrating a feature. `list_launcher_files`,
`read_launcher_file` and `search_launcher_code` open them; the paths below are
relative to the launcher folder.

## Screens

```
webui/index.html
  #app
    .topbar            brand, tabs (#tabs), account chip, window buttons
    .sidebar           #side-account, #side-nav, #side-foot
    .screens
      #screen-home       welcome, Play button, servers, worlds
      #screen-profiles   active build, mods/packs tabs, detail panels
      #screen-mods       Modrinth/CurseForge browser
      #screen-loaders    loader versions
      #screen-settings   tabbed settings, accounts, launcher, plugins
      #screen-skins      skin editor
      #screen-site       embedded Nexus site
    #screen-create     "new build" modal
    #plugin-modal      plugin panels (Settings → Plugins)
    #mod-version-modal, #confirm-modal, #toast …
```

Screens are toggled by `webui/js/screens.js` (`showScreen`), tabs by
`webui/js/core.js`. Settings sections are separate panels inside
`#screen-settings`, switched by `webui/js/settings.js` and `#settings-tabs`.

## Scripts worth knowing

| File | Responsibility |
| --- | --- |
| `js/core.js` | `call()` bridge wrapper, `$`, state `S`, toasts, helpers |
| `js/main.js` | boot, event wiring, global shortcuts |
| `js/screens.js` | screen switching and transitions |
| `js/profiles.js` | builds list, active build, launch button |
| `js/mods.js` | content browser, install/update flows |
| `js/settings.js` | settings tabs, theme, appearance, accounts |
| `js/plugins.js` | plugin loading, `NexiPlugins`, panel modal |
| `js/logs.js` | log viewer |
| `js/welcome.js` | first-run flow |
| `js/pet.js` | the companion (Axi) |

`webui/js/core.js` exposes `call(method, ...args)` (the pywebview bridge),
`S` (launcher state) and `$`/`$$` helpers. Those are globals, but a plugin
should prefer its own `api.call` / `api.state` so it keeps working if the
launcher reorganises internals.

## Styling

`webui/style.css` is organised as: fonts → tokens (`:root`, themes, light
mode) → base elements → components (`.btn`, `.input`, `.card`, `.row`,
`.seg`, modals) → screen-specific blocks (`.home-*`, `.profile-*`,
`.settings-*`, `.plugin-*`) → responsive tweaks.

Rules of thumb:

- Find an existing component with `search_launcher_code("class=\".card\"", "webui")`
  or by reading the block around a selector, and copy its markup.
- Accent themes are `:root[data-theme="…"]`, light mode is
  `:root[data-mode="light"]`; both only override tokens.
- `:root[data-design="material"]` switches to the Material 3 skin. Do not
  hardcode the classic look; use tokens and it follows along.
- Layout classes: `.row`, `.card`, `.list-box`, `.field`, `.input-row`,
  `.seg`, `.tabs`, `.topbar`, `.sidebar`, `.screens`. Spacing is on an 8px
  grid; radii come from `--radius-*`.

## Icons

A single SVG sprite lives at the top of `webui/index.html`:

```html
<svg class="icon"><use href="#i-play"/></svg>
```

Icons present include `i-home`, `i-builds`, `i-mods`, `i-world`, `i-users`,
`i-play`, `i-stop`, `i-plus`, `i-minus`, `i-gear`, `i-logs`, `i-folder`,
`i-file`, `i-search`, `i-refresh`, `i-trash`, `i-x`, `i-check`, `i-chev`,
`i-arrow-left`, `i-arrow-right`, `i-external`, `i-spark`, `i-clock`,
`i-edit`, `i-copy`, `i-archive`, `i-image`, `i-palette`, `i-network`,
`i-alert`, `i-import`, `i-undo`, `i-redo`, `i-move`, `i-skin`.
Search for `symbol id="i-` to confirm before using a name.

`.icon` is sized by the component (13px in `.btn.sm`, 15–17px in normal
buttons, 18–20px in empty states). Do not set your own width/height unless the
context is unusual.

## Wiring a plugin into the launcher

A plugin panel is a normal page: `mount(root, api)` gets `#plugin-modal-body`.
From there you can:

1. **Render a settings-style page** — copy the markup of `.card`, `.row`,
   `.field`, `.btn` blocks from `webui/index.html#screen-settings`.
2. **Call launcher functions** — `api.launcher("play", slug)`,
   `api.launcher("state")`, `api.launcher("settings_save", patch)`, and so on.
   Search `nexi/api/*.py` for `def <method>` to see the accepted arguments.
3. **Talk to Python** — `api.call("action", payload)` for logic that belongs
   in `plugin.py` (file access, secrets, heavy work).
4. **React to launcher events** — `api.on("state", handler)`,
   `api.on("plugin", handler)` for events emitted by `api.event()`.
5. **Show status** — `api.status("Saved")`, not `alert()`.
6. **Restyle existing UI** — `api.style(css)` with prefixed selectors. Use this
   sparingly; never hide launcher controls the player needs.
7. **Mount into an existing slot** — `api.mount(selector, (node) => { … })`
   when a feature belongs next to existing controls; clean up on return.

The plugin panel closes with Esc or the backdrop. Keep timers and listeners
inside the cleanup callback so nothing keeps running after close.

## Toggling modules and features

The page has global switches such as `SITE_MODULE_ENABLED` in
`webui/js/site-module.js` and feature flags in `webui/js/features.js`
(read it before adding a new toggle). Appearance settings (`theme`,
`color_mode`, `design`, `nav_position`, `side_width`, `snow`) are stored in
`settings.json` and applied to `<html>` by `webui/js/settings.js`.

## Debugging

- `run_debug.bat` starts the launcher with DevTools (F12) and a CDP endpoint
  on port 9222.
- `python launcher.py` runs from source; the page and `webui/` files reload on
  restart, plugins reload from Settings → Plugins.
- Errors from a plugin's `ui.js` land in the DevTools console and in the
  plugin card (`pluginRuntime.errors`).

## When to write a plugin instead of changing the launcher

The player asked for a feature, not a fork. A plugin is the right shape when
it adds a panel, a helper, an account type or a small automation on top of
existing bridge methods. It is the wrong shape when it needs to edit other
screens' DOM in ways that will break on the next launcher update. In that
case, describe the change and suggest it to the launcher authors instead.
