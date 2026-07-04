// ═══════════════════════════════════════════════════════════════════════════
//  shared/theme-helpers.js — TableFlow Centralized Theme Manager
//  Regression fix for Phase 7A extraction.
//
//  Provides:
//    TFTheme.apply(isDark)   — apply dark/light to <body>
//    TFTheme.init()          — restore saved preference + wire toggle button
//    TFTheme.toggle()        — flip current state
//    TFTheme.isDark()        — returns boolean
//
//  Load this file AFTER auth.js but BEFORE any page-level script.
//  Both counter.html and dashboard.html should include it.
//
//  The toggle button must have id="themeToggle" and a child span with
//  id="themeIcon". Both counter.html and dashboard.html already match this.
//
//  Key: 'nga_theme_dark' in localStorage ('1' = dark, '0' = light).
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  var DARK_KEY = 'nga_theme_dark';

  function applyTheme(isDark) {
    document.body.classList.toggle('dark', isDark);

    var icon  = document.getElementById('themeIcon');
    var label = document.getElementById('themeLabel');
    if (icon)  icon.textContent  = isDark ? '☀️' : '🌙';
    if (label) label.textContent = isDark ? 'Light Mode' : 'Dark Mode';

    try { localStorage.setItem(DARK_KEY, isDark ? '1' : '0'); } catch (e) {}
    console.log('[TFTheme] Applied:', isDark ? 'dark' : 'light');
  }

  function isDark() {
    return document.body.classList.contains('dark');
  }

  function toggle() {
    applyTheme(!isDark());
  }

  function init() {
    // 1. Restore saved preference (or use OS preference as fallback)
    var saved = null;
    try { saved = localStorage.getItem(DARK_KEY); } catch (e) {}
    if (saved === '1') {
      applyTheme(true);
    } else if (saved === null && global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches) {
      applyTheme(true);
    } else if (saved === '0') {
      applyTheme(false);
    }
    // saved = null and no dark OS pref → leave as default (light)

    // 2. Wire up toggle button
    function _wire() {
      var btn = document.getElementById('themeToggle');
      if (btn && !btn._tfThemeWired) {
        btn._tfThemeWired = true;
        btn.addEventListener('click', function () { toggle(); });
        console.log('[TFTheme] Toggle button wired.');
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _wire);
    } else {
      _wire();
    }

    console.log('[TFTheme] ✅ init complete. Current mode:', isDark() ? 'dark' : 'light');
  }

  // Auto-init on load so page scripts don't need to call init() explicitly
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    // DOM already ready (script at end of body) — still need button wire,
    // but applyTheme affects body which is always available
    init();
  }

  global.TFTheme = {
    apply:  applyTheme,
    init:   init,
    toggle: toggle,
    isDark: isDark,
  };

  console.log('[theme-helpers] ✅ Shared theme manager loaded.');

}(window));
