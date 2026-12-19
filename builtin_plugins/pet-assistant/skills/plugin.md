# Writing a Nexi Launcher plugin

A plugin is a folder in `%APPDATA%\nexi-launcher\plugins\<folder>\`. The folder
name usually equals the manifest id. Three files are read:

```
plugin.json   required, the manifest
plugin.py     optional, Python actions (runs inside the launcher process)
ui.js         optional, the page script (runs in the launcher's WebView)
```

Nothing else is loaded automatically, but the folder may keep assets (icons,
JSON, data) next to those files. `data/` inside the folder is private and
writable (`api.data_dir` in Python).

## Manifest

```json
{
  "id": "author.timer",
  "name": "Play timer",
  "version": "1.0.0",
  "description": "Counts how long you play today.",
  "author": "Axi",
  "api": 1,
  "python": "plugin.py",
  "ui": "ui.js",
  "panel": { "title": "Play timer", "subtitle": "Today at a glance" },
  "i18n": { "ru": { "Today": "Сегодня" } }
}
```

- `id`: 2–64 chars, lower-case `a-z 0-9 . _ -`, starts with a letter/digit.
- `api`: always `1` for now.
- `panel` is the title/subtitle of the modal window in Settings → Launcher →
  Plugins. It is shown above your mounted UI.
- `i18n` maps exact English UI strings to translations.

## plugin.py

Define `setup(api)`. Optional `teardown()` runs when the plugin is disabled or
reloaded.

```python
def setup(api):
    settings = {}
    path = api.data_dir / "state.json"

    def tick(payload):
        # payload is a JSON object sent by the page (api.call)
        return {"ok": True, "count": 1}

    api.register_action("tick", tick, "Advance the counter")

def teardown():
    pass
```

`api` gives you:

| Member | What it does |
| --- | --- |
| `api.id`, `api.name`, `api.version` | manifest values |
| `api.folder` | the plugin folder |
| `api.data_dir` | private writable folder, created on demand |
| `api.launcher` | the launcher bridge: any `window.pywebview.api.*` method |
| `api.state()` | snapshot of launcher state (profiles, accounts, settings) |
| `api.log(text)` | launcher log with `[plugin id]` prefix |
| `api.status(text, error=False)` | line in the launcher status bar |
| `api.event(kind, data)` | push an event to this plugin's `ui.js` |
| `api.register_action(name, fn, description)` | expose `fn(payload)` to `api.call` |
| `api.register_account_type(kind, label)` | advanced, rarely needed |

Rules:

- Actions receive a dict and must return a JSON-serialisable dict. `{"ok":
  True, ...}` is the convention; errors return `{"ok": False, "error": "..."}`.
- Never block for more than a few seconds. Long work (downloads, game launch)
  is already a launcher bridge method — call that instead of reinventing it.
- Keep secrets in Python, never in `ui.js`; the page is inspectable.
- Action names: `^[a-z0-9][a-z0-9._-]*$`.

Useful bridge methods (call as `api.launcher.<method>(*args)`), all documented
by the launcher itself — search `nexi/api/*.py` for `def `:

```
state()  play(profile)  stop()  content_search(...)  content_install(...)
profiles_list()  profiles_create(...)  profiles_update(...)
settings_save(patch)  plugins_list()  plugin_set_enabled(id, on)
```

## ui.js

The script is evaluated once with three arguments:
`function (NexiPlugins, plugin, api) { … }`. It is a classic script (not a
module), strict mode, and has no Node/require access.

```js
NexiPlugins.register({
  mount(root, api) {
    // root is #plugin-modal-body, already empty
    const box = api.element("div", "my-timer");
    root.appendChild(box);
    // optional cleanup
    return () => { /* remove listeners, timers */ };
  },
  unmount(api) { /* optional, after cleanup */ },
  onEvent(event, api) { /* launcher events, rarely needed */ },
});
```

`api` (page side):

| Member | What it does |
| --- | --- |
| `api.call(action, payload)` | run a Python action registered by this plugin |
| `api.launcher(method, ...args)` | any regular launcher bridge method |
| `api.state()` | live launcher state object |
| `api.status(text, error)` | launcher status line |
| `api.translations({ru: {...}})` | extra strings for the launcher translator |
| `api.on(kind, handler)` | subscribe to launcher events; returns unsubscribe |
| `api.element(tag, className, text)` | create a DOM node |
| `api.node(tag, className, text)` | same as `element` |
| `api.mount(target, render)` | put UI into a launcher slot (advanced) |
| `api.style(css)` | inject CSS, removed on disable/reload |
| `api.meta` | manifest plus runtime fields |

Mounting rules:

- `mount` runs every time the panel is opened; build fresh nodes each time.
- Return a cleanup function if you created timers, listeners, observers or
  subscriptions. It runs on close, disable and reload.
- The panel is a normal DOM subtree; `document.getElementById` still reaches
  launcher elements, and `window` globals such as `window.I18n` or the
  launcher's `call()` exist. Prefer `api.*` over reaching into globals.
- Use `api.style` once, with selectors prefixed by your plugin's class.
- Text nodes are auto-translated by the launcher through the manifest `i18n`.
  Mark dynamic text with `data-i18n-skip` so it is left alone.

Example: a counter panel with a Python action.

`plugin.py`
```python
import json

def setup(api):
    path = api.data_dir / "count.json"
    def load():
        try:
            return int(json.loads(path.read_text("utf-8")).get("count", 0))
        except Exception:
            return 0
    def save(value):
        path.write_text(json.dumps({"count": value}), encoding="utf-8")

    def bump(payload):
        value = load() + int(payload.get("by", 1))
        save(value)
        return {"ok": True, "count": value}

    api.register_action("bump", bump, "Increase the counter")
```

`ui.js`
```js
NexiPlugins.register({
  mount(root, api) {
    api.style(`
      .demo-count { display: flex; align-items: center; gap: 12px; }
      .demo-count-value { font-family: var(--font-mono); font-size: 26px; }
    `);
    const row = api.element("div", "demo-count");
    const value = api.element("span", "demo-count-value", "0");
    const button = api.element("button", "btn primary", "Add one");
    button.type = "button";
    button.addEventListener("click", async () => {
      const result = await api.call("bump", { by: 1 });
      if (result && result.ok) value.textContent = String(result.count);
    });
    row.append(value, button);
    root.appendChild(row);
    api.call("bump", { by: 0 }).then((r) => {
      if (r && r.ok) value.textContent = String(r.count);
    });
  },
});
```

## Events from Python to the page

`api.event("tick", {"seconds": 12})` in Python reaches `ui.js` as a launcher
event; subscribe with `api.on("plugin", handler)` or implement `onEvent`. Event
names are free-form; keep payloads small and JSON-only.

## Checklist before calling create_plugin

1. Read the `design` skill and the `launcher-ui` skill.
2. Read a real launcher file (`webui/style.css`) or an existing plugin
   (`read_plugin_source`) so classes and tokens match.
3. Manifest id is unique; check with `list_plugins`.
4. `plugin.py` compiles and every action returns `{"ok": ...}`.
5. `ui.js` builds nodes with `api.element`, uses launcher classes, and returns
   a cleanup function when it starts timers or listeners.
6. No hardcoded colours, no external network calls from the page, no secrets.
7. Keep it small. One clear feature beats four half-finished ones.
