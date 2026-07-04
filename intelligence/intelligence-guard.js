// ══════════════════════════════════════════════════════════════════════
//  TableFlow — Intelligence Route Guard  (Phase 6E / 7F.RUNTIMEFIX)
//  frontend/intelligence/intelligence-guard.js
//
//  MUST be the FIRST script loaded in intelligence.html, before any
//  other JS including auth.js.
//
//  If the current user is not permitted, this script immediately
//  redirects them to their correct runtime — the rest of
//  intelligence.html never loads.
// ══════════════════════════════════════════════════════════════════════

(function () {
  'use strict';

  // Roles permitted to view the Intelligence panel
  // manager is intentionally excluded (viewIntelligence: false in metadata)
  var ALLOWED = { admin: 1, restaurant: 1, owner: 1 };

  // ── Staff roles → direct redirect targets ────────────────────────
  var STAFF_REDIRECTS = {
    waiter  : '../table/table.html',
    staff   : '../table/table.html',
    cashier : '../counter/counter.html',
    kitchen : '../kitchen/kitchen.html',
    manager : '../services/services.html',
  };

  // ── Read role from localStorage (auth.js may not be loaded yet) ──
  function _readRole() {
    try {
      var role = localStorage.getItem('role') || '';
      if (role) return role.toLowerCase().trim();
      var raw = localStorage.getItem('tf_user');
      if (raw) {
        var u = JSON.parse(raw);
        return ((u && u.role) || '').toLowerCase().trim();
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  // ── Read token ────────────────────────────────────────────────────
  function _readToken() {
    return (
      localStorage.getItem('tf_token') ||
      localStorage.getItem('authToken') ||
      localStorage.getItem('token') ||
      ''
    );
  }

  var role  = _readRole();
  var token = _readToken();

  // ── Check 1: No session at all → login ───────────────────────────
  if (!token) {
    console.warn('[IntelGuard] No session — redirecting to login.');
    window.location.replace('../login/login.html');
    throw new Error('[IntelGuard] Access denied — no session.');
  }

  // ── Check 1b: Block platform users from restaurant intelligence ──
  var PLATFORM_ROLES = { superadmin: 1, platform_admin: 1, platform_staff: 1 };
  if (PLATFORM_ROLES[role]) {
    console.warn('[IntelGuard 7F.1G] Platform role "' + role + '" cannot access restaurant intelligence — redirecting to superadmin.');
    window.location.replace('../superadmin/superadmin.html');
    throw new Error('[IntelGuard 7F.1G] Platform role blocked: ' + role);
  }

  // ── Check 2: Staff roles → redirect to their correct runtime ────
  // 7F.RUNTIMEFIX.2 — Send each staff role to their proper page
  if (STAFF_REDIRECTS[role]) {
    console.warn('[IntelGuard 7F.RUNTIMEFIX] Role "' + role + '" not permitted for intelligence — redirecting to', STAFF_REDIRECTS[role]);
    window.location.replace(STAFF_REDIRECTS[role]);
    throw new Error('[IntelGuard 7F.RUNTIMEFIX] Role blocked from intelligence: ' + role);
  }

  // ── Check 3: Unknown or wrong role → login ───────────────────────
  if (!ALLOWED[role]) {
    console.warn('[IntelGuard] Role "' + role + '" not permitted — redirecting to login.');
    window.location.replace('../login/login.html');
    throw new Error('[IntelGuard] Access denied — role: ' + role);
  }

  // ── Passed — allow page to continue loading ───────────────────────
  console.info('[IntelGuard] ✅ Access granted — role:', role);

})();