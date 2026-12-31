/* Boot splash logo: the shaded cube turning smoothly about its vertical axis.
   The cube lives in 3D (x right, y up, z toward the viewer) and is projected
   with the same isometric map as the static SVG mark, so at angle 0 the
   canvas frame matches nexi-logo.svg. The inverted white corner travels with
   the three faces that meet at the upper-right vertex. */
(function () {
  'use strict';

  var TAU = Math.PI * 2;
  var SQ3 = Math.sqrt(3);
  var S = 54;                    // isometric edge scale (logo units)
  var CX = 128, CY = 128;        // cube centre (logo units)
  var FIT = 224;                 // logo units that fill the canvas box
  var RAD = 28;                  // silhouette corner radius (big-roundings mark)
  var PATCH_R = 3.2;             // rounded inner corner of a white quarter
  var BASE = '#08080a';
  var SPIN_MS = 2400;            // one full horizontal turn

  // The inverted corner vertex is (1, 1, -1) — the upper-right corner at rest.
  var V0 = [1, 1, -1];
  // Faces as cyclic vertex lists around the face; n is the outward normal.
  var FACES = [
    { n: [0, 1, 0],  v: [[-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]] },      // top
    { n: [1, 0, 0],  v: [[1, 1, -1], [1, -1, -1], [1, -1, 1], [1, 1, 1]] },      // +x (right at rest)
    { n: [-1, 0, 0], v: [[-1, 1, -1], [-1, 1, 1], [-1, -1, 1], [-1, -1, -1]] },  // -x
    { n: [0, 0, 1],  v: [[-1, 1, 1], [1, 1, 1], [1, -1, 1], [-1, -1, 1]] },      // +z (left at rest)
    { n: [0, 0, -1], v: [[-1, 1, -1], [-1, -1, -1], [1, -1, -1], [1, 1, -1]] }   // -z (back at rest)
  ];

  // Light: slightly toward +z from +x, so at rest +x is the lit side face.
  var LIGHT_ANGLE = 20 * Math.PI / 180;
  var LX = Math.cos(LIGHT_ANGLE), LZ = Math.sin(LIGHT_ANGLE);
  var AMB = 10.4, DIFF = 13.4;

  function rot(p, c, s) {
    return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
  }

  function proj(p) {
    return [
      CX + (p[0] - p[2]) * S * SQ3 / 2,
      CY + ((p[0] + p[2]) * 0.5 - p[1]) * S
    ];
  }

  function key(p) { return p[0] + ',' + p[1] + ',' + p[2]; }

  function hull(points) {
    var pts = points.slice().sort(function (a, b) {
      return a[0] - b[0] || a[1] - b[1];
    });
    function cross(o, a, b) {
      return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    }
    var lo = [], hi = [], i;
    for (i = 0; i < pts.length; i++) {
      while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], pts[i]) <= 0) lo.pop();
      lo.push(pts[i]);
    }
    for (i = pts.length - 1; i >= 0; i--) {
      while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], pts[i]) <= 0) hi.pop();
      hi.push(pts[i]);
    }
    lo.pop(); hi.pop();
    return lo.concat(hi);
  }

  /* Convex polygon path with rounded corners (quadratic blend, radius shrinks
     on short edges). radii is a number or one radius per vertex. */
  function roundedPath(ctx, pts, radii) {
    var n = pts.length, corners = [], i;
    for (i = 0; i < n; i++) {
      var c = pts[i], p = pts[(i + n - 1) % n], q = pts[(i + 1) % n];
      var r = typeof radii === 'number' ? radii : radii[i];
      var ux = p[0] - c[0], uy = p[1] - c[1], lu = Math.hypot(ux, uy) || 1;
      var vx = q[0] - c[0], vy = q[1] - c[1], lv = Math.hypot(vx, vy) || 1;
      var t = Math.max(0, Math.min(r, 0.42 * lu, 0.42 * lv));
      corners.push({
        c: c, t: t,
        a: [c[0] + ux / lu * t, c[1] + uy / lu * t],
        b: [c[0] + vx / lv * t, c[1] + vy / lv * t]
      });
    }
    ctx.beginPath();
    ctx.moveTo(corners[0].b[0], corners[0].b[1]);
    for (i = 0; i < n; i++) {
      var k = corners[(i + 1) % n];
      ctx.lineTo(k.a[0], k.a[1]);
      if (k.t > 0.01) ctx.quadraticCurveTo(k.c[0], k.c[1], k.b[0], k.b[1]);
      else ctx.lineTo(k.c[0], k.c[1]);
    }
    ctx.closePath();
  }

  function rgb(r, g, b) {
    return 'rgb(' + Math.round(r) + ',' + Math.round(g) + ',' + Math.round(b) + ')';
  }

  function sideBrightness(nx, nz) {
    return AMB + DIFF * Math.max(0, nx * LX + nz * LZ);
  }

  /* Side faces get a vertical gradient: lit at the top, darker at the base. */
  function sideFill(ctx, pts, brightness) {
    var minY = Infinity, maxY = -Infinity, i;
    for (i = 0; i < pts.length; i++) {
      if (pts[i][1] < minY) minY = pts[i][1];
      if (pts[i][1] > maxY) maxY = pts[i][1];
    }
    var g = ctx.createLinearGradient(0, minY, 0, maxY);
    var lo = brightness * 0.71;
    g.addColorStop(0, rgb(brightness, brightness, brightness + 3.5));
    g.addColorStop(1, rgb(lo, lo, lo + 2.5));
    return g;
  }

  function topFill(ctx) {
    var g = ctx.createLinearGradient(96, 40, 206, 128);
    g.addColorStop(0, 'rgb(34,34,38)');
    g.addColorStop(1, 'rgb(26,26,29)');
    return g;
  }

  function patchFill(ctx) {
    var g = ctx.createLinearGradient(150, 40, 226, 168);
    g.addColorStop(0, '#ffffff');
    g.addColorStop(1, '#eeeef2');
    return g;
  }

  /* Draw one frame of the cube at horizontal angle yaw (radians). */
  function draw(canvas, yaw) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var dpr = window.devicePixelRatio || 1;
    var css = canvas.clientWidth || 76;
    var px = Math.max(1, Math.round(css * dpr));
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    var k = px / FIT;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, px, px);
    ctx.setTransform(k, 0, 0, k, px / 2 - CX * k, px / 2 - CY * k);

    var c = Math.cos(yaw), s = Math.sin(yaw);
    var projected = {}, all = [], xi, yi, zi;
    for (xi = -1; xi <= 1; xi += 2) {
      for (yi = -1; yi <= 1; yi += 2) {
        for (zi = -1; zi <= 1; zi += 2) {
          var pt = proj(rot([xi, yi, zi], c, s));
          projected[xi + ',' + yi + ',' + zi] = pt;
          all.push(pt);
        }
      }
    }

    var outline = hull(all);
    roundedPath(ctx, outline, RAD);
    ctx.fillStyle = BASE;
    ctx.fill();

    ctx.save();
    roundedPath(ctx, outline, RAD);
    ctx.clip();

    var pg = patchFill(ctx);
    for (var fi = 0; fi < FACES.length; fi++) {
      var f = FACES[fi];
      var n = rot(f.n, c, s);
      if (n[0] + n[1] + n[2] <= 1e-4) continue;       // back-facing
      var q = [], vi;
      for (vi = 0; vi < 4; vi++) q.push(projected[key(f.v[vi])]);
      var isTop = f.n[1] === 1;

      ctx.beginPath();
      ctx.moveTo(q[0][0], q[0][1]);
      for (vi = 1; vi < 4; vi++) ctx.lineTo(q[vi][0], q[vi][1]);
      ctx.closePath();
      ctx.fillStyle = isTop ? topFill(ctx) : sideFill(ctx, q, sideBrightness(n[0], n[2]));
      ctx.fill();

      // White quarter on this face if it touches the inverted corner vertex.
      var idx = -1;
      for (vi = 0; vi < 4; vi++) {
        var v = f.v[vi];
        if (v[0] === V0[0] && v[1] === V0[1] && v[2] === V0[2]) idx = vi;
      }
      if (idx < 0) continue;
      var pv = q[idx], prev = q[(idx + 3) % 4], next = q[(idx + 1) % 4];
      var cen = [
        (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
        (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4
      ];
      var patch = [
        pv,
        [(pv[0] + prev[0]) / 2, (pv[1] + prev[1]) / 2],
        cen,
        [(pv[0] + next[0]) / 2, (pv[1] + next[1]) / 2]
      ];
      roundedPath(ctx, patch, [0, 0, PATCH_R, 0]);
      ctx.fillStyle = pg;
      ctx.fill();
      if (!isTop) {
        ctx.fillStyle = 'rgba(0,0,0,0.08)';       // side patches sit in shade
        ctx.fill();
      }
    }
    ctx.restore();
  }

  if (typeof window !== 'undefined') {
    window.NexiCubeLogo = { draw: draw, SPIN_MS: SPIN_MS };
  }

  var canvas = document.getElementById('boot-splash-logo');
  if (!canvas || canvas.tagName !== 'CANVAS') return;

  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reduce && reduce.matches) {
    draw(canvas, 0);
    return;
  }

  var start = null;
  function frame(now) {
    if (!canvas.isConnected) return;
    if (start === null) start = now;
    var turns = ((now - start) % SPIN_MS) / SPIN_MS;
    draw(canvas, turns * TAU);
    window.requestAnimationFrame(frame);
  }
  draw(canvas, 0);
  window.requestAnimationFrame(frame);
})();
