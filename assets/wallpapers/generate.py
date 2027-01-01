"""Procedural monochrome geometric wallpapers for Nexi Launcher (2560x1440).

Black-and-white only, matching the monochrome NEXI cube mark.
Run:  python assets/wallpapers/generate.py
Copy the PNGs into %APPDATA%\\nexi-launcher\\backgrounds\\defaults
(Settings -> Home -> Default wallpapers -> Refresh).
"""
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, map_coordinates

OUT = Path(__file__).resolve().parent
W, H = 2560, 1440
HW, HH = W // 2, H // 2  # fields are computed at half res, then upscaled 2x


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def grid(h, w):
    x = np.linspace(0.0, 1.0, w, dtype=np.float32)
    y = np.linspace(0.0, 1.0, h, dtype=np.float32)
    return np.meshgrid(x, y)


def fbm(shape, cells, octaves=4, seed=0, persistence=0.5, lacunarity=2.0):
    """Smooth fractal value noise in [-1, 1]."""
    rng = np.random.default_rng(seed)
    h, w = shape
    out = np.zeros(shape, dtype=np.float32)
    amp, total, c = 1.0, 0.0, float(cells)
    for _ in range(octaves):
        gy = max(2, int(round(c * h / w)) + 1)
        gx = max(2, int(round(c)) + 1)
        layer = rng.uniform(-1.0, 1.0, (gy, gx)).astype(np.float32)
        up = np.asarray(
            Image.fromarray(layer, mode="F").resize((w, h), Image.BICUBIC), dtype=np.float32
        )
        out += amp * up
        total += amp
        amp *= persistence
        c *= lacunarity
    return out / total


def norm01(a, lo=1.0, hi=99.0):
    p0, p1 = np.percentile(a, [lo, hi])
    return np.clip((a - p0) / max(p1 - p0, 1e-6), 0.0, 1.0).astype(np.float32)


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def blur(a, sigma):
    if a.ndim == 3:
        return gaussian_filter(a, sigma=(sigma, sigma, 0), mode="nearest")
    return gaussian_filter(a, sigma=sigma, mode="nearest")


def screen(a, b):
    return 1.0 - (1.0 - np.clip(a, 0.0, 1.0)) * (1.0 - np.clip(b, 0.0, 1.0))


def gray(level):
    level = np.clip(level, 0.0, 1.0)
    return np.repeat(level[..., None], 3, axis=-1)


def upscale(a, w=W, h=H):
    a = np.asarray(a, dtype=np.float32)
    if a.ndim == 2:
        return np.asarray(Image.fromarray(a, mode="F").resize((w, h), Image.LANCZOS), dtype=np.float32)
    chans = [
        np.asarray(Image.fromarray(a[..., c], mode="F").resize((w, h), Image.LANCZOS), dtype=np.float32)
        for c in range(a.shape[2])
    ]
    return np.stack(chans, axis=-1)


def finish(img, name, grain=0.014, vignette=0.32, seed=0):
    h, w, _ = img.shape
    if (w, h) != (W, H):
        img = upscale(img)
        h, w = H, W
    X, Y = grid(h, w)
    r = np.sqrt(((X - 0.5) / 0.62) ** 2 + ((Y - 0.5) / 0.62) ** 2)
    vig = 1.0 - vignette * np.clip(r - 0.38, 0.0, 2.0) ** 1.7
    img = np.clip(img, 0.0, 1.0) * vig[..., None]
    img = np.clip(img, 0.0, 1.0)
    if grain > 0:
        rng = np.random.default_rng(seed)
        lum = img.mean(axis=2, keepdims=True)
        amp = grain * (0.55 + 0.45 * (1.0 - np.abs(lum - 0.45) * 2.0).clip(0.0, 1.0))
        img = img + rng.normal(0.0, 1.0, (h, w, 1)).astype(np.float32) * amp
        img = img + rng.uniform(-0.5, 0.5, (h, w, 3)).astype(np.float32) / 255.0
    out = (np.clip(img, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
    path = OUT / name
    Image.fromarray(out, "RGB").save(path, optimize=True)
    print(f"wrote {name} ({path.stat().st_size / 1024:.0f} KB)")


# --------------------------------------------------------------------------
# 1. Cubes — smooth rounded isometric cubes, an echo of the NEXI logo mark
# --------------------------------------------------------------------------
def _lerp(a, b, t):
    return a + (b - a) * t


def _arc_points(p0, p1, r, large, sweep, steps=16):
    """Sample an SVG endpoint-parameterised circular arc (rx = ry = r)."""
    x0, y0 = p0
    x1, y1 = p1
    dx, dy = (x0 - x1) / 2.0, (y0 - y1) / 2.0
    d2 = dx * dx + dy * dy
    r = max(r, (d2 ** 0.5) + 1e-4)
    coef = np.sqrt(max(0.0, (r * r - d2) / max(d2, 1e-9)))
    if large == sweep:
        coef = -coef
    cxp, cyp = coef * dy, -coef * dx
    cx, cy = cxp + (x0 + x1) / 2.0, cyp + (y0 + y1) / 2.0
    a0 = np.arctan2(y0 - cy, x0 - cx)
    a1 = np.arctan2(y1 - cy, x1 - cx)
    da = a1 - a0
    if sweep and da < 0:
        da += 2 * np.pi
    if not sweep and da > 0:
        da -= 2 * np.pi
    return [(cx + r * np.cos(a0 + da * i / steps), cy + r * np.sin(a0 + da * i / steps))
            for i in range(1, steps + 1)]


def _logo_white_polygon():
    """The white corner ribbon of webui/nexi-logo.svg in logo pixel coords."""
    pts = [(174.77, 47.00), (221.53, 74.00), (221.53, 128.00), (179.57, 152.23)]
    pts += _arc_points((179.57, 152.23), (174.77, 149.46), 3.2, 0, 1)
    pts.append((174.77, 104.46))
    pts += _arc_points((174.77, 104.46), (171.77, 99.27), 6.0, 0, 0)
    pts.append((132.80, 76.77))
    pts += _arc_points((132.80, 76.77), (132.80, 71.23), 3.2, 0, 1)
    return pts


def cubes():
    from PIL import ImageDraw

    h, w = H, W
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    nx, ny = xx / w, yy / h

    # studio backdrop: near-black with a soft light pool behind the hero cube
    d = np.sqrt((nx - 0.70) ** 2 + ((ny - 0.47) * 0.78) ** 2)
    glow = np.exp(-(d / 0.40) ** 2) * 0.080 + np.exp(-(d / 0.16) ** 2) * 0.050
    img = gray(np.full((h, w), 0.020, np.float32) + glow + 0.010 * (1.0 - ny))
    emit = np.zeros((h, w), np.float32)
    painted = np.zeros((h, w), np.float32)
    logo_pts = _logo_white_polygon()

    def draw(cx, cy, s_frac, top, left, right, corner=False, gain=1.0, shadow=0.0, alpha=1.0):
        s = s_frac * h / (2.0 * 1.185)
        a = (xx - cx * w) / s
        b = (yy - cy * h) / s
        aa = 1.0 / s
        r = 0.26  # same corner rounding as the mark (28 / 108)

        def coverage(da, db):
            d_hex = np.maximum(np.abs(da), 0.5 * np.abs(da) + 0.8660254 * np.abs(db)) - 0.8660254 - r
            return np.clip(0.5 - d_hex / (aa * 1.3), 0.0, 1.0), d_hex

        cov, hexd = coverage(a, b)

        # soft cast shadow on whatever is already painted
        if shadow > 0.0:
            sh_cov, _ = coverage(a - 0.075, b - 0.105)
            sh_cov = gaussian_filter(sh_cov, sigma=0.085 * s, mode="constant")
            img[:] = img * (1.0 - shadow * sh_cov)[..., None]

        # face masks with soft seams
        seam = aa * 2.0
        top_e = np.abs(a) / 0.8660254 + np.abs(b + 0.5) / 0.5 - 1.0
        top_m = np.clip(0.5 - top_e / seam, 0.0, 1.0)
        pr = (0.8660254 - a) / 0.8660254
        qr = b + 0.5 - 0.5 * pr
        right_m = np.clip(0.5 + np.minimum(np.minimum(pr, 1.0 - pr), np.minimum(qr, 1.0 - qr)) / seam, 0.0, 1.0)
        pl = (a + 0.8660254) / 0.8660254
        ql = b + 0.5 - 0.5 * pl
        left_m = np.clip(0.5 + np.minimum(np.minimum(pl, 1.0 - pl), np.minimum(ql, 1.0 - ql)) / seam, 0.0, 1.0)

        w_top = top_m
        w_right = np.clip((1.0 - w_top) * right_m, 0.0, 1.0)
        w_left = np.clip(1.0 - w_top - w_right, 0.0, 1.0)
        wsum = w_top + w_right + w_left
        w_top, w_right, w_left = w_top / wsum, w_right / wsum, w_left / wsum

        # smooth per-face gradients (matte, no edge lines — like the logo)
        t_top = np.clip(b + 1.0, 0.0, 1.0)
        t_side = np.clip((b + 0.5) / 1.5, 0.0, 1.0)
        shade = (w_top * _lerp(top[0], top[1], t_top)
                 + w_right * _lerp(right[0], right[1], t_side)
                 + w_left * _lerp(left[0], left[1], t_side))

        if corner:
            # exact white corner ribbon from the logo, rasterised in cube-local space
            bx0 = max(0, int(np.floor(cx * w - 1.2 * s)))
            bx1 = min(w, int(np.ceil(cx * w + 1.2 * s)))
            by0 = max(0, int(np.floor(cy * h - 1.2 * s)))
            by1 = min(h, int(np.ceil(cy * h + 1.2 * s)))
            ss = 4
            bw, bh = bx1 - bx0, by1 - by0
            mask_img = Image.new("L", (bw * ss, bh * ss), 0)
            poly = []
            for lx, ly in logo_pts:
                la = (lx - 128.0) / 108.0
                lb = (ly - 128.0) / 108.0
                px = (cx * w + la * s - bx0) * ss
                py = (cy * h + lb * s - by0) * ss
                poly.append((px, py))
            ImageDraw.Draw(mask_img).polygon(poly, fill=255)
            mask_img = mask_img.resize((bw, bh), Image.LANCZOS)
            white = np.zeros((h, w), np.float32)
            white[by0:by1, bx0:bx1] = np.asarray(mask_img, dtype=np.float32) / 255.0
            # white corner gradient #ffffff -> #eeeef2 across the ribbon
            w_shade = 0.975 - 0.075 * np.clip(0.5 + 0.75 * a + 0.85 * b, 0.0, 1.0)
            shade = shade * (1.0 - white) + white * w_shade

        # very soft form shading: slightly lighter toward the lit top-right
        inner = np.clip(0.55 - 0.5 * a - 0.55 * b, 0.0, 1.0)
        if corner:
            inner = inner * (1.0 - white)
        shade = shade + (0.020 * gain) * inner

        shade = np.clip(shade, 0.0, 1.0)
        c = gray(shade)
        a_cov = (cov * alpha)[..., None]
        img[:] = img * (1.0 - a_cov) + c * a_cov
        emit_zone = smoothstep(0.55, 0.98, shade) * cov * alpha
        emit[:] = np.maximum(emit, emit_zone)
        painted[:] = np.maximum(painted, cov * alpha)

    # backdrop monolith, barely above the background
    draw(0.790, 0.505, 0.860, top=(0.092, 0.072), left=(0.046, 0.038), right=(0.064, 0.050), gain=0.4)
    # distant small cubes
    draw(0.632, 0.130, 0.170, top=(0.150, 0.112), left=(0.060, 0.046), right=(0.090, 0.070), shadow=0.45)
    draw(0.520, 0.340, 0.290, top=(0.172, 0.126), left=(0.066, 0.050), right=(0.100, 0.078), shadow=0.50)
    draw(0.872, 0.268, 0.175, top=(0.99, 0.91), left=(0.65, 0.54), right=(0.82, 0.71), shadow=0.35, gain=1.2)
    # mid-ground
    draw(0.470, 0.730, 0.290, top=(0.56, 0.43), left=(0.21, 0.15), right=(0.34, 0.24), shadow=0.50)
    draw(0.828, 0.788, 0.215, top=(0.150, 0.112), left=(0.058, 0.045), right=(0.088, 0.068), shadow=0.50)
    # small white satellite
    draw(0.532, 0.512, 0.110, top=(0.98, 0.89), left=(0.60, 0.49), right=(0.78, 0.66), shadow=0.40, gain=1.2)
    # hero: black cube with the white inverted corner from the mark
    draw(0.700, 0.478, 0.620, top=(0.160, 0.114), left=(0.064, 0.046), right=(0.098, 0.070),
         corner=True, shadow=0.55, gain=1.0)

    # soft glow leaking around bright cubes only (never over painted faces)
    img = np.clip(img, 0.0, 1.0)
    halo = gray(blur(emit, 18.0) * 0.06 + blur(emit, 54.0) * 0.06) * (1.0 - painted)[..., None]
    img = screen(img, halo)
    finish(img, "Nexi Cubes.png", grain=0.009, vignette=0.34, seed=7)


# --------------------------------------------------------------------------
# 2. Orbit — dark planetoid with a lit rim and elliptical orbital arcs
# --------------------------------------------------------------------------
def orbit():
    h, w = HH, HW
    X, Y = grid(h, w)
    aspect = w / h
    x = X * aspect
    y = Y

    img = gray(0.020 + 0.030 * Y * 0.8 + 0.015 * (1.0 - X))
    shaft = np.exp(-((x - aspect * 0.82) / 0.16) ** 2) * smoothstep(0.1, 1.0, Y)
    img = screen(img, gray(shaft * 0.06))

    cx, cy = aspect * 0.665, 0.455
    R = 0.205
    dx, dy = x - cx, y - cy
    dist = np.sqrt(dx * dx + dy * dy)
    ang = np.arctan2(dy, dx)

    rings_layer = np.zeros((h, w), dtype=np.float32)
    rings = [
        # a, b, rotation_deg, width, intensity, arc_centre_deg, arc_span_deg
        (0.52, 0.30, -18.0, 1.25, 0.80, 205.0, 250.0),
        (0.72, 0.42, -18.0, 0.95, 0.52, 300.0, 210.0),
        (0.93, 0.55, -18.0, 1.40, 0.40, 120.0, 190.0),
        (1.14, 0.68, -18.0, 0.85, 0.24, 235.0, 170.0),
        (0.62, 0.36, 34.0, 0.75, 0.22, 160.0, 150.0),
    ]
    for a, b, deg, width, inten, arc_c, arc_span in rings:
        th = np.deg2rad(deg)
        ux = dx * np.cos(th) + dy * np.sin(th)
        uy = -dx * np.sin(th) + dy * np.cos(th)
        e = np.sqrt((ux / a) ** 2 + (uy / b) ** 2)
        err = (e - 1.0) * min(a, b)
        line = np.exp(-(err / (width / h)) ** 2)
        ta = np.arctan2(uy / b, ux / a)
        da = np.abs((np.rad2deg(ta) - arc_c + 180.0) % 360.0 - 180.0)
        arc = smoothstep(arc_span * 0.5, arc_span * 0.5 - 22.0, da)
        fade = 0.40 + 0.60 * smoothstep(0.0, 1.0, (R + 0.32 - dist) / 0.5)
        rings_layer = screen(rings_layer, line * arc * inten * fade)

    img = screen(img, gray(rings_layer * 1.0 + blur(rings_layer, 6.0) * 0.6))

    # matte planet body over the rings
    disc = smoothstep(R + 0.0025, R - 0.0025, dist)
    body = _lerp(0.048, 0.016, np.clip((dx + dy * 0.6) / (R * 2.2) + 0.5, 0.0, 1.0))
    img = img * (1.0 - disc[..., None]) + gray(body) * disc[..., None]

    # rim light: bright on the lower-right limb (light comes from behind/right)
    lit_deg = -48.0
    rim = np.exp(-((dist - R) / (R * 0.028)) ** 2)
    lit = np.clip(np.cos(ang + np.deg2rad(lit_deg)) * 0.5 + 0.5, 0.0, 1.0) ** 2.6
    rim_light = rim * (0.08 + 0.92 * lit)
    inner_rim = np.exp(-((dist - (R - 0.006)) / (R * 0.020)) ** 2) * (0.22 * lit)
    outer = blur(rim * (0.06 + 0.55 * lit), 14.0) * 1.05 + blur(rim * (0.06 + 0.55 * lit), 46.0) * 0.55
    img = screen(img, gray(rim_light + inner_rim + outer))

    # stardust specks along the orbital plane
    rng = np.random.default_rng(41)
    dots = np.zeros((h, w), dtype=np.float32)
    for _ in range(52):
        ang_d = rng.uniform(0, 2 * np.pi)
        rad = rng.uniform(0.16, 1.15)
        th = np.deg2rad(-18.0)
        if rng.random() < 0.35:
            u, v = rad * 0.72 * np.cos(ang_d), rad * 0.42 * np.sin(ang_d)
        else:
            u, v = rad * 0.52 * np.cos(ang_d), rad * 0.30 * np.sin(ang_d)
        sx = cx + u * np.cos(th) - v * np.sin(th)
        sy = cy + u * np.sin(th) + v * np.cos(th)
        if not (0 <= sx <= aspect and 0 <= sy <= 1):
            continue
        if np.sqrt((sx - cx) ** 2 + (sy - cy) ** 2) < R + 0.012:
            continue
        dd = np.sqrt((x - sx) ** 2 + (y - sy) ** 2)
        dots += np.exp(-(dd / 0.0020) ** 2) * rng.uniform(0.25, 0.75)
    img = screen(img, gray(dots * 0.85))
    finish(img, "Nexi Orbit.png", grain=0.010, vignette=0.36, seed=44)


# --------------------------------------------------------------------------
# 3. Moire — two families of curved white lines interfering on black
# --------------------------------------------------------------------------
def _line_dist(phase):
    frac = np.abs(phase - np.round(phase))
    gx = np.gradient(phase, axis=1)
    gy = np.gradient(phase, axis=0)
    grad = np.sqrt(gx * gx + gy * gy) + 1e-5
    return frac / grad


def moire():
    h, w = HH, HW
    X, Y = grid(h, w)
    shape = (h, w)
    warp = fbm(shape, 2.0, 3, seed=71) * 0.045

    # family A: flowing horizontal ribbons of lines, gently S-curved
    pa = 44.0 * (Y + 0.20 * np.sin(2 * np.pi * (0.55 * X + 0.30))
                 + 0.055 * np.sin(2 * np.pi * (1.45 * X + 0.80)) + warp)
    # family B: rotated, slightly denser — crossings create the moire beats
    pb = 47.5 * (0.94 * Y - 0.30 * X + 0.16 * np.sin(2 * np.pi * (0.48 * X + 0.62))
                 + 0.04 * np.sin(2 * np.pi * (1.3 * X + 0.2)) - warp * 0.8)

    da = _line_dist(pa)
    db = _line_dist(pb)
    la = np.exp(-(da / 1.05) ** 2)
    lb = np.exp(-(db / 0.95) ** 2)

    # right-weighted luminous field, darker toward the left under the UI scrim
    env = smoothstep(0.12, 0.74, X * 0.84 + (1.0 - Y) * 0.18)
    env = 0.07 + 0.93 * env
    a_i = la * (0.88 * env)
    # band B broken into arcs so it does not clutter the hero lines
    gate = smoothstep(-0.15, 0.35, np.sin(2 * np.pi * (0.42 * X - 0.30 * Y + 0.12)))
    b_i = lb * (0.46 * env * gate)

    lum = np.clip(a_i + b_i + a_i * b_i * 0.8, 0.0, 1.0)
    img = gray(0.016 + 0.012 * (1.0 - Y))
    glow = blur(lum, 9.0) * 0.26 + blur(lum, 34.0) * 0.16
    img = screen(img, gray(lum * 0.95 + glow))
    finish(img, "Nexi Moire.png", grain=0.010, vignette=0.38, seed=72)


# --------------------------------------------------------------------------
# 4. Contour — topographic light lines flowing over a dark field
# --------------------------------------------------------------------------
def contour():
    h, w = HH, HW
    X, Y = grid(h, w)
    shape = (h, w)
    warp_x = fbm(shape, 2.2, 4, seed=21)
    warp_y = fbm(shape, 2.2, 4, seed=22)
    base = fbm(shape, 2.6, 5, seed=23, persistence=0.52)
    yy = (Y + 0.20 * warp_y) * (h - 1)
    xx = (X + 0.20 * warp_x) * (w - 1)
    field = map_coordinates(base, [yy, xx], order=1, mode="reflect")
    field = norm01(field, 1, 99)
    flow = field * 0.86 + (Y * 0.55 + (1.0 - X) * 0.42) * 0.62
    flow = (flow - flow.min()) / (flow.max() - flow.min())

    img = gray(0.016 + 0.036 * (Y * 0.65 + (1.0 - X) * 0.35))

    levels = 27.0
    t = flow * levels
    frac = np.abs(t - np.round(t))
    grad = np.sqrt(np.gradient(t, axis=1) ** 2 + np.gradient(t, axis=0) ** 2) + 1e-4
    dist = frac / grad
    width_mod = 0.72 + 0.55 * norm01(fbm(shape, 4.0, 3, seed=24))
    line = np.exp(-(dist / (1.15 * width_mod)) ** 2)
    thin = np.exp(-(dist / (2.6 * width_mod)) ** 2) * 0.16
    major = np.exp(-((np.abs(t / 5.0 - np.round(t / 5.0)) * 5.0 / grad) / 1.7) ** 2) * 0.55

    tone = np.clip(0.44 + X * 0.52 + (1.0 - Y) * 0.22 - 0.08, 0.0, 1.0)
    drift = 0.5 + 0.5 * np.sin(flow * 46.0)
    tone = np.clip(tone * (0.86 + 0.14 * drift), 0.0, 1.0)

    band = 0.5 + 0.5 * np.cos(t * 2 * np.pi)
    img = screen(img, gray(band * 0.030 * (0.4 + X)))

    lum = (line * 0.92 + thin + major) * (0.35 + 0.65 * smoothstep(0.0, 0.55, X + (1.0 - Y) * 0.25))
    col = gray(tone)
    glow = blur(col * (line * 0.8 + major * 0.6)[..., None], 9.0) * 0.55 + blur(col * line[..., None], 34.0) * 0.35
    img = screen(img, col * lum[..., None] + glow)
    finish(img, "Nexi Contour.png", grain=0.010, vignette=0.34, seed=22)


# --------------------------------------------------------------------------
# 5. Halftone — dotted sphere + thin geometric ring
# --------------------------------------------------------------------------
def halftone():
    h, w = HH, HW
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    X, Y = xx / w, yy / h
    img = gray(np.full((h, w), 0.022, np.float32) + 0.035 * np.exp(-(((X - 0.68) / 0.42) ** 2 + ((Y - 0.48) / 0.52) ** 2)))

    px_h = w / 1.0
    cx, cy = 0.68 * w, 0.47 * h
    R = 0.335 * h
    nx = (xx - cx) / R
    ny = (yy - cy) / R
    r2 = nx * nx + ny * ny
    inside = r2 <= 1.0
    nz = np.sqrt(np.clip(1.0 - r2, 0.0, 1.0))
    lx, ly, lz = -0.42, -0.55, 0.72
    ln = np.sqrt(lx * lx + ly * ly + lz * lz)
    lit = np.clip((nx * lx + ny * ly + nz * lz) / ln, 0.0, 1.0)
    lum = (lit ** 1.9) * 0.95 + 0.05
    # faint bounce light on the shadow side so the sphere silhouette reads
    lum = np.clip(lum + 0.035 * np.clip(1.0 - r2, 0.0, 1.0), 0.0, 1.0)

    # dot screen, rotated 12 degrees
    gap = 15.0 / 2.0  # half-res pixels between dot centres
    th = np.deg2rad(12.0)
    ux = (xx * np.cos(th) + yy * np.sin(th)) / gap
    uy = (-xx * np.sin(th) + yy * np.cos(th)) / gap
    fu = ux - np.round(ux)
    fv = uy - np.round(uy)
    dd = np.sqrt(fu * fu + fv * fv) * gap  # distance to nearest dot centre (half-res px)
    rad = 0.47 * gap * np.sqrt(lum)
    dot = np.clip(0.5 - (dd - rad) / 1.25, 0.0, 1.0) * inside
    # sparse dots fade out with the luminance floor
    core = gray(np.clip(dot, 0.0, 1.0) * (0.90 + 0.10 * lum))

    # thin tilted ring behind the sphere
    ring = np.zeros((h, w), np.float32)
    for a, b, deg, width, inten in [(0.98 * R, 0.30 * R, -20.0, 1.25, 0.65), (1.16 * R, 0.36 * R, -20.0, 0.8, 0.30)]:
        t = np.deg2rad(deg)
        ex = (xx - cx) * np.cos(t) + (yy - cy) * np.sin(t)
        ey = -(xx - cx) * np.sin(t) + (yy - cy) * np.cos(t)
        e = np.sqrt((ex / a) ** 2 + (ey / b) ** 2)
        err = (e - 1.0) * min(a, b)
        line = np.exp(-(err / width) ** 2)
        # hide the part of the ring inside the sphere disc, keep a front arc over it
        ta = np.arctan2(ey / b, ex / a)
        front = np.sin(ta) > 0.0
        behind_hidden = (~front) & (r2 < 1.0)
        line[behind_hidden] = 0.0
        ring = np.maximum(ring, line * inten)

    img = screen(img, gray(ring))
    img = screen(img, core)
    img = screen(img, gray(blur(core.mean(axis=2), 10.0) * 0.22 + blur(core.mean(axis=2), 36.0) * 0.14))
    finish(img, "Nexi Halftone.png", grain=0.009, vignette=0.36, seed=81)


if __name__ == "__main__":
    cubes()
    orbit()
    moire()
    contour()
    halftone()
    print("done")
