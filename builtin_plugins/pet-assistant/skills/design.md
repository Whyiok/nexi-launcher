# Nexi design system

Read this before writing any plugin UI. The goal is a panel that looks like it
was shipped with the launcher: same spacing, same depth, same tokens. Never
invent a palette or a font — the launcher already has both, and it switches
theme and light/dark mode at runtime.

## The rules that matter most

1. **Use tokens, never hex.** Every colour, radius, shadow and easing has a
   variable in `webui/style.css` (`:root` at the top). A hardcoded `#5cd6a4`
   breaks the moment the player changes theme to orange, indigo, red or white.
2. **Reuse launcher classes before writing CSS.** `.btn`, `.btn.primary`,
   `.btn.ghost`, `.btn.danger`, `.btn.sm`, `.input`, `.field`, `.field-label`,
   `.hint`, `.card`, `.row`, `.list-box`, `.seg`, `.eyebrow`, `.mirror-title`,
   `.mirror-text`, `.icon` are part of the interface language.
3. **Quiet surfaces, one accent.** Panels are near-black (`--surface`) with a
   hairline border (`--line-soft`). The accent colour is for the primary
   action, the active state and small highlights — not for large fills.
4. **Small type.** UI text is 11–13px. Headings 17–20px, page titles 22–26px.
   Eyebrows are 10–11px, uppercase, letter-spacing .08em, colour `--faint`.
5. **Roomy, even spacing.** 8px base grid. Card padding 16–20px, gaps 10–14px,
   control heights 28–34px.
6. **Motion is short.** 120–180ms with `var(--ease)`; only transform/opacity.
   Respect `prefers-reduced-motion` for anything longer than a flicker.

## Tokens (from `webui/style.css`)

```
Surfaces   --bg  --surface  --surface-2  --surface-3
Lines      --line  --line-soft  --line-strong  --line-focus
Text       --fg  --dim  --faint  --placeholder
Accent     --accent  --accent-hover  --accent-rgb  --accent-soft  --accent-fg
Status     --danger  --danger-rgb  --warn  --gold
Radii      --radius-card 16px  --radius-lg 18px  --radius-md 12px
           --radius-btn 10px  --radius-sm 8px  --radius-xs 6px
Type       --font (Inter)  --font-display (Unbounded)  --font-mono (Geist Mono)
Motion     --ease cubic-bezier(.2,.7,.3,1)
```

Accent is themeable: mint (default), orange, indigo, white, red, yellow. On a
light mode (`:root[data-mode="light"]`) all tokens flip, so `--surface` may be
white and `--fg` near-black. This is why tokens, not hex, are mandatory.

Transparent accent fills use `rgba(var(--accent-rgb), .10…​.16)`.

## Layout inside the plugin modal

`ui.js` renders into `#plugin-modal-body`, which is `.plugin-panel`:
`min-height: 140px; max-height: 62vh; overflow: auto; border-radius: 12px`.
The modal is up to 760px wide. Design for a single column of 560–720px.

```html
<div class="axi-page">                       <!-- your own wrapper is fine -->
  <header class="my-head">
    <h3>Title</h3>
    <p class="hint">One line that explains what this panel does.</p>
  </header>
  <div class="card my-card"> ... </div>
</div>
```

Do not fight the card: no outer margins wider than 4px, no second backdrop,
no modal inside the modal. Scrolling belongs to `.plugin-panel`; never set
`height: 100vh` inside it.

## Components (copy these patterns)

Buttons:
```html
<button class="btn primary" type="button">Save</button>
<button class="btn ghost" type="button">Cancel</button>
<button class="btn ghost sm" type="button">
  <svg class="icon"><use href="#i-refresh"/></svg> Refresh
</button>
<button class="btn danger" type="button">Delete</button>
```
Icon-only buttons: `class="btn ghost"` plus an `aria-label`.

Field + input:
```html
<label class="field">
  <span class="field-label">Name</span>
  <input class="input" type="text" placeholder="…">
</label>
<p class="hint">Helper text sits under the field in --faint.</p>
```

List of rows (settings-style):
```html
<div class="list-box">
  <div class="row">
    <span class="row-title">Entry</span>
    <span class="row-side">42</span>
  </div>
</div>
```
`.row.selected` highlights the active row. `.empty-row` is the "nothing here"
line. Rows are 34–40px tall and use `--surface-2` on hover.

Segment switch (two or three modes):
```html
<div class="seg"><button class="on">A</button><button>B</button></div>
```
Do not re-implement the sliding thumb; the launcher's `seg` JS only wires its
own instances. For plugin panels prefer plain buttons with `aria-pressed`, or
`.btn.ghost` / `.btn.primary` pairs.

Status text: `.hint` for neutral, inline `style="color:var(--danger)"` only for
errors, `var(--accent)` for success. Keep sentences short.

Icons: the sprite in `webui/index.html` defines `#i-play`, `#i-gear`, `#i-plus`,
`#i-trash`, `#i-refresh`, `#i-search`, `#i-folder`, `#i-file`, `#i-check`,
`#i-x`, `#i-arrow-left`, `#i-arrow-right`, `#i-clock`, `#i-spark`, `#i-logs`,
`#i-network`, `#i-palette`, `#i-image`, `#i-edit`, `#i-copy`, `#i-external`,
`#i-undo`, `#i-redo`, `#i-archive`, `#i-import`, `#i-alert`. Verify the exact
list in `webui/index.html` before using one. Use
`<svg class="icon"><use href="#i-name"/></svg>` (16px in buttons).

## Where to put extra CSS

`api.style(css)` once at registration time. Prefix every selector with a
unique plugin class (`my-plugin-…`) so the plugin cannot restyle the launcher
by accident. Style elements are removed automatically when the plugin is
disabled or reloaded.

```js
api.style(`
  .my-timer { display: flex; flex-direction: column; gap: 12px; }
  .my-timer-readout {
    font-family: var(--font-mono);
    font-size: 28px;
    color: var(--fg);
  }
  .my-timer-readout.live { color: var(--accent); }
`);
```

## Themes, modes and reduced motion

The launcher sets `data-theme`, `data-mode` and `data-design` on `<html>`.
Never read them to pick colours — tokens already did. Only branch on them for
layout or an asset that genuinely needs it. Animations that loop (spinners,
pulses) must sit inside a `@media (prefers-reduced-motion: reduce)` block and
fall back to a static state.

## Text and translation

- Write UI copy in English, short and concrete ("Stop", not "Terminate the
  current session").
- Put every user-visible string in the manifest `i18n` table. The launcher
  translates text nodes by exact match; dynamic text needs
  `data-i18n-skip`.
- If Python actions put text in the status bar, register the same strings via
  `api.translations({ru: {...}})`.
- Numbers, paths and log lines are not translated.

## Anti-patterns

- Hardcoded colours/fonts, gradients on top of the launcher's own gradients.
- Full-bleed accent backgrounds, neon borders, glass inside glass.
- Fixed pixel heights on the panel body; let `.plugin-panel` scroll.
- Emoji as the only icon, or icons larger than 20px in a row.
- Centered marketing copy, exclamation marks, emoji in button labels.
- Two primary buttons side by side.
- Announcements in `document.title` or `alert()`; use `api.status()` and the
  panel's own status line.
