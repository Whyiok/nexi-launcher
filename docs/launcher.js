/* NEXI Launcher — презентационная страница: движение, сцены, версия. */
(function () {
    'use strict';

    var REPO = 'Whyiok/nexi-launcher';
    var API = 'https://api.github.com/repos/' + REPO + '/releases/latest';
    var CACHE_KEY = 'nexi-release-v2';
    var CACHE_TTL = 6 * 60 * 60 * 1000;
    var FALLBACK = { version: '1.0.0 Beta', size: '~39 МБ' };
    var ENGLISH = (document.documentElement.lang || '').indexOf('en') === 0;
    if (ENGLISH) FALLBACK.size = '~39 MB';

    var reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    var finePointer = !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches);

    var state = {
        observers: [],
        sceneTimer: null,
        fetchTimer: null,
        controller: null,
        listeners: [],
        dotsCanvas: null,
        dotsRaf: 0
    };

    function $(sel, root) { return (root || document).querySelector(sel); }
    function $$(sel, root) {
        return Array.prototype.slice.call((root || document).querySelectorAll(sel));
    }

    function on(target, type, fn, options) {
        target.addEventListener(type, fn, options);
        state.listeners.push([target, type, fn, options]);
    }

    function cleanup() {
        state.observers.forEach(function (observer) { observer.disconnect(); });
        state.observers = [];
        state.listeners.forEach(function (entry) {
            entry[0].removeEventListener(entry[1], entry[2], entry[3]);
        });
        state.listeners = [];
        if (state.dotsRaf) {
            window.cancelAnimationFrame(state.dotsRaf);
            state.dotsRaf = 0;
        }
        if (state.dotsCanvas) {
            state.dotsCanvas.remove();
            state.dotsCanvas = null;
        }
        if (state.sceneTimer) {
            clearInterval(state.sceneTimer);
            state.sceneTimer = null;
        }
        if (state.fetchTimer) {
            clearTimeout(state.fetchTimer);
            state.fetchTimer = null;
        }
        if (state.controller) {
            try { state.controller.abort(); } catch (err) { /* ignore */ }
            state.controller = null;
        }
    }

    /* ------------------------------------------------------------ Reveal */
    function setupReveal(root) {
        var items = $$('.lp-reveal', root);
        if (!items.length) return;

        if (reduced || !('IntersectionObserver' in window)) {
            items.forEach(function (el) { el.classList.add('is-in'); });
            return;
        }

        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (!entry.isIntersecting) return;
                entry.target.classList.add('is-in');
                observer.unobserve(entry.target);
            });
        }, { rootMargin: '0px 0px -8% 0px', threshold: 0.1 });

        items.forEach(function (el) { observer.observe(el); });
        state.observers.push(observer);
    }

    /* -------------------------------------------------------------- Tilt */
    function setupTilt(root) {
        var el = $('[data-lp-tilt]', root);
        if (!el || reduced || !finePointer) return;

        var host = el.parentElement;
        if (!host) return;
        var frame = 0;
        var lastEvent = null;

        function apply() {
            frame = 0;
            if (!lastEvent) return;
            var rect = host.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            var px = (lastEvent.clientX - rect.left) / rect.width - 0.5;
            var py = (lastEvent.clientY - rect.top) / rect.height - 0.5;
            el.style.setProperty('--ry', (px * 9).toFixed(2) + 'deg');
            el.style.setProperty('--rx', (-py * 7).toFixed(2) + 'deg');
        }

        host.addEventListener('pointermove', function (event) {
            lastEvent = event;
            if (!frame) frame = window.requestAnimationFrame(apply);
        }, { passive: true });

        host.addEventListener('pointerleave', function () {
            lastEvent = null;
            if (frame) {
                window.cancelAnimationFrame(frame);
                frame = 0;
            }
            el.style.setProperty('--ry', '0deg');
            el.style.setProperty('--rx', '0deg');
        });
    }

    /* ------------------------------------------------------------- Glow */
    function setupGlow(root) {
        if (!finePointer) return;
        $$('.lp-feature', root).forEach(function (card) {
            card.addEventListener('pointermove', function (event) {
                var rect = card.getBoundingClientRect();
                card.style.setProperty('--mx', (event.clientX - rect.left) + 'px');
                card.style.setProperty('--my', (event.clientY - rect.top) + 'px');
            }, { passive: true });
        });
    }

    /* ------------------------------------------------------ Intro scroll */
    function setupIntroScroll(root) {
        var intro = $('.lp-intro', root);
        var splash = $('.lp-splash', intro);
        if (!intro || !splash || reduced) return;

        var hint = $('.lp-scroll-hint', intro);
        var frame = 0;

        function paint() {
            frame = 0;
            var rect = intro.getBoundingClientRect();
            var span = rect.height || 1;
            var progress = Math.min(1, Math.max(0, -rect.top / span));
            splash.style.transform = 'translate3d(0,' + (progress * 76).toFixed(1) + 'px,0) scale('
                + (1 - progress * 0.14).toFixed(3) + ')';
            splash.style.opacity = Math.max(0, 1 - progress * 1.2).toFixed(3);
            if (hint) {
                // Анимация появления держит opacity, поэтому снимаем её при скролле.
                if (progress > 0.001) hint.style.animation = 'none';
                hint.style.opacity = Math.max(0, 1 - progress * 2.6).toFixed(3);
            }
        }

        function schedule() {
            if (!frame) frame = window.requestAnimationFrame(paint);
        }

        on(window, 'scroll', schedule, { passive: true });
        on(window, 'resize', schedule, { passive: true });
        paint();
    }

    /* --------------------------------------------------------- Dot field */
    function setupDots() {
        var canvas = document.createElement('canvas');
        canvas.className = 'lp-dots';
        canvas.setAttribute('aria-hidden', 'true');
        document.body.appendChild(canvas);
        state.dotsCanvas = canvas;

        var ctx = canvas.getContext('2d');
        if (!ctx) return;

        var light = (document.documentElement.getAttribute('data-mode') || 'dark') === 'light';
        var neutral = light ? [20, 24, 31] : [154, 168, 184];
        var accent = [92, 214, 164];
        try {
            var raw = window.getComputedStyle(document.documentElement)
                .getPropertyValue('--accent-rgb').trim();
            var parts = raw.split(',').map(function (part) { return parseInt(part, 10); });
            if (parts.length === 3 && parts.every(function (part) { return !isNaN(part); })) {
                accent = parts;
            }
        } catch (err) { /* остаёмся на стандартном акценте */ }

        var baseAlpha = light ? 0.09 : 0.10;
        var boostAlpha = light ? 0.2 : 0.22;

        // Палитра «тёмный → акцент», чтобы цвет менялся вместе с размером.
        var palette = [];
        for (var shade = 0; shade <= 16; shade++) {
            var t = shade / 16;
            palette.push('rgba('
                + Math.round(neutral[0] + (accent[0] - neutral[0]) * t) + ','
                + Math.round(neutral[1] + (accent[1] - neutral[1]) * t) + ','
                + Math.round(neutral[2] + (accent[2] - neutral[2]) * t) + ','
                + (baseAlpha + t * boostAlpha).toFixed(3) + ')');
        }

        var GAP = 42;
        var BASE = 2.1;
        var EXTRA = 15;
        var REACH = 190;
        var dots = [];
        var px = -9999;
        var py = -9999;
        var width = 0;
        var height = 0;

        function rebuild() {
            var dpr = Math.min(2, window.devicePixelRatio || 1);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            canvas.style.width = width + 'px';
            canvas.style.height = height + 'px';
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            dots = [];
            var cols = Math.ceil(width / GAP) + 1;
            var rows = Math.ceil(height / GAP) + 1;
            for (var row = 0; row < rows; row++) {
                for (var col = 0; col < cols; col++) {
                    dots.push({
                        x: col * GAP + GAP / 2 + (row % 2 ? GAP / 2 : 0),
                        y: row * GAP + GAP / 2,
                        base: BASE + ((row * 37 + col * 23) % 4) * 0.32,
                        cur: 0
                    });
                }
            }
        }

        function step() {
            state.dotsRaf = 0;
            var busy = false;
            ctx.clearRect(0, 0, width, height);
            for (var i = 0; i < dots.length; i++) {
                var dot = dots[i];
                var dx = dot.x - px;
                var dy = dot.y - py;
                var distance = Math.sqrt(dx * dx + dy * dy);
                var target = distance < REACH ? 1 - distance / REACH : 0;
                var cur = dot.cur + (target - dot.cur) * 0.16;
                if (Math.abs(target - cur) > 0.004) busy = true;
                dot.cur = cur;

                ctx.fillStyle = palette[Math.max(0, Math.min(16, Math.round(cur * 16)))];
                ctx.beginPath();
                ctx.arc(dot.x, dot.y, dot.base + cur * EXTRA, 0, 6.2832);
                ctx.fill();
            }
            if (busy) state.dotsRaf = window.requestAnimationFrame(step);
        }

        function start() {
            if (!state.dotsRaf) state.dotsRaf = window.requestAnimationFrame(step);
        }

        rebuild();
        start();

        if (reduced) return;

        on(window, 'pointermove', function (event) {
            px = event.clientX;
            py = event.clientY;
            start();
        }, { passive: true });

        on(document.documentElement, 'pointerleave', function () {
            px = -9999;
            py = -9999;
            start();
        });

        on(window, 'resize', function () {
            rebuild();
            start();
        }, { passive: true });
    }

    /* ------------------------------------------------------------ Scenes */
    function setupScenes(root) {
        var host = $('.lp-showcase', root);
        var wrap = $('[data-lp-scenes]', root);
        var tabs = $$('.lp-scene-tab', root);
        if (!host || !wrap || !tabs.length) return;

        var scenes = $$('.lp-scene', wrap);
        var index = 0;

        function show(next) {
            index = (next + tabs.length) % tabs.length;
            tabs.forEach(function (tab, i) {
                var on = i === index;
                tab.classList.toggle('on', on);
                tab.setAttribute('aria-selected', on ? 'true' : 'false');
                tab.tabIndex = on ? 0 : -1;
            });
            scenes.forEach(function (scene, i) {
                scene.classList.toggle('on', i === index);
            });
        }

        function stop() {
            if (state.sceneTimer) {
                clearInterval(state.sceneTimer);
                state.sceneTimer = null;
            }
        }

        function start() {
            stop();
            if (reduced) return;
            state.sceneTimer = setInterval(function () {
                if (document.hidden) return;
                show(index + 1);
            }, 5200);
        }

        tabs.forEach(function (tab, i) {
            tab.addEventListener('click', function () {
                show(i);
                start();
            });
            tab.addEventListener('pointerenter', stop);
            tab.addEventListener('pointerleave', start);
            tab.addEventListener('focus', stop);
            tab.addEventListener('blur', start);
        });

        host.addEventListener('pointerenter', stop);
        host.addEventListener('pointerleave', start);

        show(0);
        start();
    }

    /* ---------------------------------------------------------- Counters */
    function formatCount(value, suffix) {
        var text = String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
        return text + (suffix || '');
    }

    function setupCounters(root) {
        var counters = $$('[data-lp-count]', root);
        if (!counters.length) return;

        function run(el) {
            if (el.getAttribute('data-lp-done') === '1') return;
            el.setAttribute('data-lp-done', '1');

            var target = parseInt(el.getAttribute('data-lp-count'), 10) || 0;
            var suffix = el.getAttribute('data-lp-suffix') || '';

            if (reduced || target <= 0) {
                el.textContent = formatCount(target, suffix);
                return;
            }

            var start = null;
            var duration = 1100;

            function step(now) {
                if (start === null) start = now;
                var progress = Math.min(1, (now - start) / duration);
                var eased = 1 - Math.pow(1 - progress, 3);
                el.textContent = formatCount(Math.round(target * eased), suffix);
                if (progress < 1) {
                    window.requestAnimationFrame(step);
                } else {
                    el.textContent = formatCount(target, suffix);
                }
            }

            window.requestAnimationFrame(step);
        }

        if (reduced || !('IntersectionObserver' in window)) {
            counters.forEach(run);
            return;
        }

        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (!entry.isIntersecting) return;
                run(entry.target);
                observer.unobserve(entry.target);
            });
        }, { threshold: 0.4 });

        counters.forEach(function (el) { observer.observe(el); });
        state.observers.push(observer);
    }

    /* ----------------------------------------------------------- Release */
    function readCache() {
        try {
            var raw = window.sessionStorage.getItem(CACHE_KEY);
            if (!raw) return null;
            var data = JSON.parse(raw);
            if (!data || typeof data !== 'object') return null;
            if (!data.at || Date.now() - data.at > CACHE_TTL) return null;
            return data;
        } catch (err) {
            return null;
        }
    }

    function writeCache(info) {
        try {
            window.sessionStorage.setItem(CACHE_KEY, JSON.stringify(info));
        } catch (err) { /* storage may be blocked */ }
    }

    function formatSize(bytes) {
        var mb = bytes / (1024 * 1024);
        if (!isFinite(mb) || mb <= 0) return null;
        return '~' + Math.max(1, Math.round(mb)) + (ENGLISH ? ' MB' : ' МБ');
    }

    function applyRelease(root, info) {
        if (!info) return;
        var version = info.version ? String(info.version).replace(/^v/i, '') : '';
        var size = info.size || '';

        $$('[data-lp-version]', root).forEach(function (el) {
            el.textContent = version || FALLBACK.version;
        });
        $$('[data-lp-size]', root).forEach(function (el) {
            el.textContent = size || FALLBACK.size;
        });
    }

    function setupRelease(root) {
        if (!$('[data-lp-version]', root) && !$('[data-lp-size]', root)) return;

        var cached = readCache();
        if (cached) {
            applyRelease(root, cached);
            return;
        }

        var controller = window.AbortController ? new AbortController() : null;
        state.controller = controller;

        state.fetchTimer = setTimeout(function () {
            if (controller) controller.abort();
        }, 7000);

        var options = {
            headers: { Accept: 'application/vnd.github+json' },
            credentials: 'omit'
        };
        if (controller) options.signal = controller.signal;

        fetch(API, options)
            .then(function (response) {
                if (!response.ok) throw new Error('http ' + response.status);
                return response.json();
            })
            .then(function (data) {
                if (!data) return;
                var info = {
                    version: String(data.tag_name || '').replace(/^v/i, ''),
                    size: '',
                    at: Date.now()
                };
                var assets = Array.isArray(data.assets) ? data.assets : [];
                var setup = assets.filter(function (asset) {
                    return /Setup\.exe$/i.test(asset.name || '');
                })[0] || assets.filter(function (asset) {
                    return /\.exe$/i.test(asset.name || '');
                })[0];
                if (setup && setup.size) {
                    info.size = formatSize(setup.size) || '';
                }
                applyRelease(root, info);
                if (info.version) writeCache(info);
            })
            .catch(function () { /* остаёмся на статичной версии */ })
            .then(function () {
                if (state.fetchTimer) {
                    clearTimeout(state.fetchTimer);
                    state.fetchTimer = null;
                }
            });
    }

    /* -------------------------------------------------------------- Init */
    function init() {
        cleanup();
        var root = $('.launcher-page');
        if (!root) return;

        setupReveal(root);
        setupTilt(root);
        setupGlow(root);
        setupIntroScroll(root);
        setupDots();
        setupScenes(root);
        setupCounters(root);
        setupRelease(root);
    }

    window.NexusPage = { init: init };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
