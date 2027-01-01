"""Builds the README badges and language pills in the NEXI brand style.

Text is converted to outlines from the bundled Inter variable fonts, so the
SVGs look identical everywhere (no web-font dependency).

Run:  python assets/brand/badges/generate_badges.py
"""
from pathlib import Path
import re
import urllib.request

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen

ROOT = Path(__file__).resolve().parents[3]
FONTS = ROOT / "webui" / "fonts"
BADGES = ROOT / "assets" / "brand" / "badges"
BUTTONS = ROOT / "assets" / "brand" / "buttons"
CACHE = Path(__file__).resolve().parent / ".fontcache"

INK = "#16161a"
MUTED = "#5e6169"
FILL = "#f5f5f8"
LINE = "#d9dae1"

SIZE_LABEL = 12.5
SIZE_VALUE = 13.0
SIZE_LANG = 12.5


# --------------------------------------------------------------------------
# fonts -> outlines
# --------------------------------------------------------------------------
def _fmt(v):
    return f"{v:.0f}"


_FONTS = {}


def fonts_for(weight):
    if weight not in _FONTS:
        _FONTS[weight] = {}
        for subset in ("latin", "cyrillic"):
            f = TTFont(FONTS / f"inter-{subset}.woff2")
            _FONTS[weight][subset] = instantiateVariableFont(f, {"wght": weight})
    return _FONTS[weight]


def text_width(text, size, weight, tracking=0.0):
    fonts = fonts_for(weight)
    total = 0.0
    for ch in text:
        for subset in ("latin", "cyrillic"):
            f = fonts[subset]
            cmap = f.getBestCmap()
            name = cmap.get(ord(ch))
            if name:
                upem = f["head"].unitsPerEm
                total += f["hmtx"][name][0] * size / upem + tracking
                break
    return total


def text_paths(text, x, baseline, size, weight, fill, tracking=0.0):
    fonts = fonts_for(weight)
    out = []
    cursor = x
    for ch in text:
        for subset in ("latin", "cyrillic"):
            f = fonts[subset]
            cmap = f.getBestCmap()
            name = cmap.get(ord(ch))
            if not name:
                continue
            upem = f["head"].unitsPerEm
            scale = size / upem
            gs = f.getGlyphSet()
            pen = SVGPathPen(gs, ntos=_fmt)
            gs[name].draw(pen)
            d = pen.getCommands()
            if d:
                out.append(
                    f'<path transform="translate({cursor:.2f} {baseline:.2f}) scale({scale:.6f} {-scale:.6f})" '
                    f'fill="{fill}" d="{d}"/>'
                )
            cursor += f["hmtx"][name][0] * scale + tracking
            break
    return out, cursor


def cap_ratio(weight=600):
    f = fonts_for(weight)["latin"]
    return f["OS/2"].sCapHeight / f["head"].unitsPerEm


def text_block(text, x, center_y, size, weight, fill, tracking=0.0):
    baseline = center_y + cap_ratio(weight) * size / 2.0
    paths, end = text_paths(text, x, baseline, size, weight, fill, tracking)
    return "\n  ".join(paths), end


# --------------------------------------------------------------------------
# icons (16x16 box, NEXI line-icon language)
# --------------------------------------------------------------------------
def icon_windows():
    return (
        '<g fill="none" stroke="{ink}" stroke-width="1.7" stroke-linejoin="round">'
        '<rect x="1.7" y="1.7" width="5.4" height="5.4" rx="1.2"/>'
        '<rect x="8.9" y="1.7" width="5.4" height="5.4" rx="1.2"/>'
        '<rect x="1.7" y="8.9" width="5.4" height="5.4" rx="1.2"/>'
        '<rect x="8.9" y="8.9" width="5.4" height="5.4" rx="1.2"/>'
        "</g>"
    ).format(ink=INK)


def icon_license():
    return (
        '<g fill="none" stroke="{ink}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
        '<path d="M8 2v11.4M4.5 13.5h7M2.7 4.2h10.6"/>'
        '<path d="M2.7 4.2 1 8.4M2.7 4.2 4.4 8.4M0.8 8.4h3.8a1.9 1.9 0 0 1-3.8 0Z"/>'
        '<path d="M13.3 4.2 11.6 8.4M13.3 4.2 15 8.4M11.2 8.4h3.8a1.9 1.9 0 0 1-3.8 0Z"/>'
        "</g>"
    ).format(ink=INK)


def _simple_icon(filename, size=17.0, box=16.0):
    """Official brand glyph (simple-icons, 24x24) filled in ink inside a 16px box."""
    src = CACHE / filename
    if not src.exists():
        CACHE.mkdir(exist_ok=True)
        url = f"https://cdn.jsdelivr.net/npm/simple-icons@13/icons/{filename}"
        src.write_bytes(urllib.request.urlopen(url, timeout=25).read())
    raw = src.read_text(encoding="utf-8")
    d = re.search(r'd="([^"]+)"', raw).group(1)
    scale = size / 24.0
    off = (box - size) / 2.0
    return f'<path transform="translate({off:.2f} {off:.2f}) scale({scale:.6f})" fill="{INK}" d="{d}"/>'


ICONS = {
    "windows": icon_windows,
    "rust": lambda: _simple_icon("rust.svg", 16.4),
    "tauri": lambda: _simple_icon("tauri.svg", 15.2),
    "license": icon_license,
}


# --------------------------------------------------------------------------
# badge chip
# --------------------------------------------------------------------------
def badge(icon, label, value, out_name, height=30.0, radius=9.0):
    pad_l, pad_r = 11.0, 12.5
    icon_size = 16.0
    gap_icon_text = 7.0
    gap_div = 7.0
    cy = height / 2.0

    x = pad_l
    icon_svg = ICONS[icon]()
    icon_svg = f'<g transform="translate({x:.2f} {(cy - icon_size / 2.0):.2f})">{icon_svg}</g>'
    x += icon_size + gap_icon_text

    label_x = x
    label_w = text_width(label, SIZE_LABEL, 500)
    x += label_w + gap_div

    div_x = x
    x += 1.0 + gap_div

    value_x = x
    value_w = text_width(value, SIZE_VALUE, 600)
    total_w = value_x + value_w + pad_r

    label_paths, _ = text_block(label, label_x, cy, SIZE_LABEL, 500, MUTED)
    value_paths, _ = text_block(value, value_x, cy, SIZE_VALUE, 600, INK)

    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{total_w:.0f}" height="{height:.0f}" viewBox="0 0 {total_w:.0f} {height:.0f}" role="img" aria-label="{label} {value}">
  <rect x="0" y="0" width="{total_w:.0f}" height="{height:.0f}" rx="{radius:.0f}" fill="{FILL}"/>
  {icon_svg}
  <rect x="{div_x:.2f}" y="{cy - 6.5:.2f}" width="1" height="13" rx=".5" fill="{LINE}"/>
  {label_paths}
  {value_paths}
</svg>
'''
    (BADGES / out_name).write_text(svg, encoding="utf-8")
    print(f"badge {out_name}: {total_w:.0f}x{height:.0f}")


# --------------------------------------------------------------------------
# language pill (ghost button style)
# --------------------------------------------------------------------------
def lang_pill(text, out_name, height=30.0):
    pad_l, pad_r = 13.0, 15.0
    icon_size = 14.0
    gap = 6.5
    cy = height / 2.0
    x = pad_l

    globe = (
        '<g fill="none" stroke="{ink}" stroke-width="1.5" stroke-linecap="round">'
        '<circle cx="7" cy="7" r="5.4"/><ellipse cx="7" cy="7" rx="2.3" ry="5.4"/>'
        '<path d="M1.9 7h10.2"/></g>'
    ).format(ink=INK)
    icon_svg = f'<g transform="translate({x:.2f} {(cy - icon_size / 2.0):.2f})">{globe}</g>'
    x += icon_size + gap

    text_w = text_width(text, SIZE_LANG, 600)
    total_w = x + text_w + pad_r
    paths, _ = text_block(text, x, cy, SIZE_LANG, 600, INK)

    # A small trailing arrow hints "go to section".
    arrow_x = total_w - pad_r + 1.0
    arrow = (
        f'<g transform="translate({arrow_x + 3.0:.2f} {cy:.2f})" fill="none" stroke="{INK}" '
        'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" opacity=".55">'
        '<path d="M-2.6 0h5.2M0.2 -2.4 2.6 0 0.2 2.4"/></g>'
    )
    total_w += 7.0

    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{total_w:.0f}" height="{height:.0f}" viewBox="0 0 {total_w:.0f} {height:.0f}" role="img" aria-label="{text}">
  <rect x=".5" y=".5" width="{total_w - 1:.0f}" height="{height - 1:.0f}" rx="{(height - 1) / 2:.1f}" fill="{FILL}" stroke="{LINE}" stroke-width="1"/>
  {icon_svg}
  {paths}
  {arrow}
</svg>
'''
    (BUTTONS / out_name).write_text(svg, encoding="utf-8")
    print(f"pill {out_name}: {total_w:.0f}x{height:.0f}")


if __name__ == "__main__":
    BADGES.mkdir(parents=True, exist_ok=True)
    badge("windows", "Windows", "10 / 11 x64", "badge-windows.svg")
    badge("rust", "Rust", "ядро", "badge-rust-ru.svg")
    badge("rust", "Rust", "core", "badge-rust-en.svg")
    badge("tauri", "Tauri", "WebView2", "badge-tauri.svg")
    badge("license", "лицензия", "GPL-3.0", "badge-license-ru.svg")
    badge("license", "license", "GPL-3.0", "badge-license-en.svg")

    lang_pill("Русский", "lang-ru.svg")
    lang_pill("English", "lang-en.svg")
    print("done")
