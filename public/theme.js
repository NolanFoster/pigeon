/* Pigeon colour themes.
 *
 * Loaded synchronously in <head>, before the page paints, so the saved theme
 * and light/dark choice are on <html> from the first frame (no flash of the
 * default brown). The strict `script-src 'self'` CSP rules out an inline
 * script, which is why this is its own file.
 *
 * Each theme is a real pigeon colour pattern. The colours themselves live in
 * style.css as tokens under [data-theme="…"]; this file only knows the ids,
 * names and descriptions, and which scheme (light or dark) is in force.
 */
(function () {
  'use strict';

  var THEME_KEY = 'pigeon_theme';
  var APPEARANCE_KEY = 'pigeon_appearance';

  var THEMES = [
    { id: 'brown', name: 'Brown', description: 'Warm chocolate brown, the original Pigeon look.' },
    { id: 'blue-bar', name: 'Blue bar', description: 'The wild rock dove: slate blue with two black wing bars.' },
    { id: 'blue-checker', name: 'Blue checker', description: 'Darker slate with a checkered wing.' },
    { id: 'ash-red', name: 'Ash red', description: 'Pale silver ash with rusty red wing bars.' },
    { id: 'recessive-red', name: 'Recessive red', description: 'Solid deep mahogany red.' },
    { id: 'spread-black', name: 'Spread black', description: 'All black with a green and purple sheen.' },
    { id: 'white-dove', name: 'White dove', description: 'All white, like a release dove.' },
  ];

  var APPEARANCES = [
    { id: 'system', name: 'Match system' },
    { id: 'light', name: 'Light' },
    { id: 'dark', name: 'Dark' },
  ];

  var DEFAULT_THEME = 'brown';
  var root = document.documentElement;
  var darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var listeners = [];

  function read(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function write(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode: keep it for this visit */ }
  }

  function isTheme(id) {
    for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return true;
    return false;
  }

  function isAppearance(id) {
    return id === 'system' || id === 'light' || id === 'dark';
  }

  function getTheme() {
    var id = read(THEME_KEY);
    return isTheme(id) ? id : DEFAULT_THEME;
  }

  function getAppearance() {
    var id = read(APPEARANCE_KEY);
    return isAppearance(id) ? id : 'system';
  }

  function resolveScheme(appearance) {
    if (appearance === 'light' || appearance === 'dark') return appearance;
    return darkQuery && darkQuery.matches ? 'dark' : 'light';
  }

  // The browser chrome (address bar, status bar) takes its colour from
  // <meta name="theme-color">. Both tags get the page background in force, so
  // a forced Dark choice on a light-mode phone still gets a dark bar.
  function syncThemeColor() {
    if (!document.head) return;
    var bg = getComputedStyle(root).getPropertyValue('--color-bg').trim();
    if (!bg) return;
    var metas = document.head.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', bg);
  }

  // A small SVG favicon in the theme's colours. Browsers without SVG favicon
  // support (Safari) keep the PNG declared in index.html.
  function syncFavicon() {
    if (!document.head) return;
    var cs = getComputedStyle(root);
    var v = function (name) { return cs.getPropertyValue(name).trim(); };
    if (!v('--pigeon-body')) return;
    var svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="2 4 66 50">' +
      '<path d="M30 30C31 20 33 12 37 7c1 7 4 15 8 21z" fill="' + v('--pigeon-shade') + '"/>' +
      '<path d="M24 41 9 45c-1 2-.5 4 1 5.5L25 45.5z" fill="' + v('--pigeon-body') + '"/>' +
      '<path d="M20 41c6-7 15-10 23-10 3 0 5-2 6-4 1-3 4-5 7-4 2 1 3 3 3 4l3 1.5-3 1c-1 3.5-4 6.5-8 8.5-6 4-15 7-23 7-4 0-7-1.5-8-4z" fill="' + v('--pigeon-body') + '" stroke="' + v('--pigeon-outline') + '" stroke-width="1.2"/>' +
      '<path d="M29 37C23 31 14 27 4 25c5 3 8 6 10 8-4 0-7 0-11 0 6 3 11 5 16 6 5 1 10 0 14-2z" fill="' + v('--pigeon-wing') + '" stroke="' + v('--pigeon-outline') + '" stroke-width="1.2"/>' +
      '<rect x="60" y="27" width="9" height="7" rx="1" transform="rotate(14 64 30)" fill="' + v('--pigeon-envelope') + '" stroke="' + v('--pigeon-outline') + '"/>' +
      '</svg>';
    var link = document.getElementById('theme-favicon');
    if (!link) {
      link = document.createElement('link');
      link.id = 'theme-favicon';
      link.rel = 'icon';
      link.type = 'image/svg+xml';
      document.head.appendChild(link);
    }
    link.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
  }

  function apply() {
    var theme = getTheme();
    var appearance = getAppearance();
    var scheme = resolveScheme(appearance);
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-scheme', scheme);
    root.style.colorScheme = scheme;
    syncThemeColor();
    syncFavicon();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i]({ theme: theme, appearance: appearance, scheme: scheme }); } catch (e) { /* keep going */ }
    }
  }

  if (darkQuery) {
    var onSystemChange = function () { if (getAppearance() === 'system') apply(); };
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', onSystemChange);
    else if (darkQuery.addListener) darkQuery.addListener(onSystemChange);
  }

  // Another tab changed the theme: follow it.
  window.addEventListener('storage', function (e) {
    if (e.key === THEME_KEY || e.key === APPEARANCE_KEY) apply();
  });

  // The stylesheet may not have applied yet on this first run, so the colours
  // read for the favicon and theme-color are refreshed once it has.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { syncThemeColor(); syncFavicon(); });
  }

  window.PigeonTheme = {
    themes: THEMES.slice(),
    appearances: APPEARANCES.slice(),
    getTheme: getTheme,
    getAppearance: getAppearance,
    getScheme: function () { return resolveScheme(getAppearance()); },
    setTheme: function (id) {
      if (!isTheme(id)) return;
      write(THEME_KEY, id);
      apply();
    },
    setAppearance: function (id) {
      if (!isAppearance(id)) return;
      write(APPEARANCE_KEY, id);
      apply();
    },
    onChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
  };

  apply();
})();
