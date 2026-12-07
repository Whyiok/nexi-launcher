"use strict";

/* Window-wide snowfall for the launcher. The canvas pauses whenever the
   window is hidden or the user asks for reduced motion, and it can be
   switched off in Settings. */

(() => {
  function init() {
    const canvas = document.getElementById("festive-snow");
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const snowEnabled = () => document.body.classList.contains("snowfall");
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let flakes = [];
    let width = 0;
    let height = 0;
    let dpr = 1;
    let raf = 0;
    let last = 0;
    let resizeRaf = 0;
    let snowVisible = null;
    let flakeColor = "#ffffff";

    const makeFlake = (spread) => {
      const r = 0.6 + Math.random() * 1.8;
      return {
        x: Math.random() * width,
        y: spread ? Math.random() * height : -8 - Math.random() * 14,
        r,
        fall: 14 + r * 8 + Math.random() * 10,
        sway: 3 + Math.random() * 7,
        phase: Math.random() * Math.PI * 2,
        tempo: 0.4 + Math.random() * 0.7,
        alpha: 0.24 + Math.random() * 0.34,
        arms: r > 1.7 && Math.random() < 0.55,
        angle: Math.random() * Math.PI,
        spin: (Math.random() - 0.5) * 0.9,
      };
    };

    const syncColor = () => {
      const color = getComputedStyle(canvas).color;
      if (color) flakeColor = color;
    };

    /* `freeze` paints the current field without advancing it, which is what
       reduced-motion users and theme changes get. */
    const paint = (dt, freeze) => {
      ctx.clearRect(0, 0, width, height);
      const t = performance.now() / 1000;
      ctx.fillStyle = flakeColor;
      ctx.strokeStyle = flakeColor;
      ctx.lineWidth = 0.8;
      for (const flake of flakes) {
        if (!freeze) {
          flake.y += flake.fall * dt;
          flake.x += (Math.sin(t * flake.tempo + flake.phase) * flake.sway + 5)
            * dt;
          flake.angle += flake.spin * dt;
          if (flake.y - flake.r > height + 6) {
            flake.y = -8 - Math.random() * 14;
            flake.x = Math.random() * width;
          }
          if (flake.x < -12) flake.x = width + 12;
          if (flake.x > width + 12) flake.x = -12;
        }
        ctx.globalAlpha = flake.alpha;
        if (flake.arms) {
          ctx.beginPath();
          for (let i = 0; i < 6; i += 1) {
            const a = flake.angle + (i * Math.PI) / 3;
            ctx.moveTo(flake.x, flake.y);
            ctx.lineTo(flake.x + Math.cos(a) * flake.r * 2.1,
                       flake.y + Math.sin(a) * flake.r * 2.1);
          }
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    };

    const tick = (now) => {
      raf = 0;
      if (!last) last = now;
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;
      paint(dt, false);
      raf = requestAnimationFrame(tick);
    };

    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
    };

    const clear = () => {
      if (width > 1 && height > 1) ctx.clearRect(0, 0, width, height);
    };

    const start = () => {
      if (raf || !snowEnabled() || motion.matches || document.hidden) return;
      last = 0;
      raf = requestAnimationFrame(tick);
    };

    const sync = () => {
      if (!snowEnabled()) {
        stop();
        clear();
        return;
      }
      if (document.hidden || motion.matches) {
        stop();
        if (motion.matches && width > 1 && height > 1) paint(0, true);
        return;
      }
      start();
    };

    const layout = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      syncColor();

      const target = Math.max(36,
        Math.min(150, Math.round((width * height) / 8500)));
      while (flakes.length > target) flakes.pop();
      while (flakes.length < target) flakes.push(makeFlake(true));
      for (const flake of flakes) {
        flake.x = Math.min(Math.max(flake.x, 0), width);
        flake.y = Math.min(flake.y, height + 8);
      }

      if (motion.matches) paint(0, true);
    };

    const scheduleLayout = () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        layout();
        sync();
      });
    };

    /* The canvas is hidden while snowfall is off, so it only has a usable size
       after the class flips; re-layout whenever that switch happens. */
    const watchSnow = () => {
      const on = snowEnabled();
      if (on === snowVisible) return;
      snowVisible = on;
      if (!on) {
        stop();
        clear();
        return;
      }
      scheduleLayout();
    };

    layout();
    watchSnow();
    window.addEventListener("resize", scheduleLayout);
    document.addEventListener("visibilitychange", sync);
    new MutationObserver(watchSnow).observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
    new MutationObserver(() => {
      if (!snowEnabled()) return;
      syncColor();
      if (motion.matches) paint(0, true);
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-mode", "data-theme", "data-design"],
    });
    if (motion.addEventListener) {
      motion.addEventListener("change", () => {
        stop();
        sync();
      });
    }
    sync();
  }

  init();
})();
