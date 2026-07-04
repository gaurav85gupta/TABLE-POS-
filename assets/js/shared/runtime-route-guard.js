// ═══════════════════════════════════════════════════════════════════════════
//  shared/runtime-route-guard.js — TableFlow / NextGenAutomations POS
//  Phase 7F.1D — Role-Based Runtime Routing
//
//  RESPONSIBILITIES:
//    7F.1D.1 — Runtime Route Protection
//    7F.1D.2 — Dynamic Role-Based Navigation
//    7F.1D.3 — Role-Aware Module Visibility
//    7F.1D.4 — Restaurant-Scoped Runtime Routing
//    7F.1D.5 — Default Runtime Landing Pages
//    7F.1D.6 — Runtime Permission Validation
//    7F.1D.7 — Existing Runtime Compatibility
//    7F.1D.8 — Routing Stability Pass
//
//  LOAD ORDER:
//    1. auth.js                  (TF_AUTH, TF_ROLE_CONTEXT, redirectByRole)
//    2. session-manager.js       (TFSession, validateToken)
//    3. runtime-role-context.js  (TF_ROLE_CONTEXT fallback)
//    4. role-registry.js         (RoleRegistry)
//    5. role-priority.js         (RolePriority)
//    6. permission-engine.js     (PermissionEngine)
//    7. ui-visibility.js         (UIVisibility)
//    8. runtime-route-guard.js   ← this file
//    9. page scripts (counter.js, table.js, kitchen.js, services.js, …)
//
//  USAGE ON EVERY RUNTIME PAGE:
//
//    // At the top of counter.js / table.js / kitchen.js / services.js:
//    document.addEventListener('DOMContentLoaded', function () {
//      RuntimeRouteGuard.protect({
//        page: 'counter',           // current page identifier
//        requiredPermission: null,  // optional: gate on a specific permission
//      });
//    });
//
//    // On settings pages:
//    RuntimeRouteGuard.protect({ page: 'settings', requiredPermission: 'manageSettings' });
//
//    // On intelligence/analytics pages:
//    RuntimeRouteGuard.protect({ page: 'intelligence', requiredPermission: 'viewIntelligence' });
//
//  PAGE IDENTIFIERS (used as the `page` option):
//    'counter'      → cashier, admin, manager
//    'table'        → waiter, admin, manager
//    'kitchen'      → kitchen, admin, manager
//    'services'     → admin, manager (services / dashboard launcher)
//    'settings'     → admin, manager  (requires manageSettings)
//    'intelligence' → admin           (requires viewIntelligence)
//    'superadmin'   → superadmin only
//
//  PUBLIC API:
//    RuntimeRouteGuard.protect(opts)            → void  (call on DOMContentLoaded)
//    RuntimeRouteGuard.canAccess(page, role)    → boolean
//    RuntimeRouteGuard.guardNav()               → void  (apply to navbar links)
//    RuntimeRouteGuard.validateScope()          → boolean (restaurant scope check)
//    RuntimeRouteGuard.redirectHome()           → void  (send to role's default page)
//    RuntimeRouteGuard.onDenied(fn)             → void  (register denial callback)
//    RuntimeRouteGuard.PAGE_ROLES               → role map for each page
//    RuntimeRouteGuard.NAV_ITEMS                → nav config array
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.1D.1 — Page → Allowed Roles Map ──────────────────────────────────
  //
  // Defines which roles are permitted to access each runtime page.
  // Hierarchy inheritance applies: roles with higher hierarchy than the
  // minimum listed role also gain access automatically.
  //
  // To add a new page or adjust access: modify this map only.
  // No other code needs to change.

  var PAGE_ROLES = {
    // Role-specific runtimes
    // FIX 7F.1D.FIX1 — cashier added to table (cashier needs table access for dine-in orders)
    // FIX 7F.1D.FIX2 — owner + restaurant added to counter/table/kitchen (full operational access)
    counter     : ['cashier', 'admin', 'manager', 'owner', 'restaurant'],
    table       : ['waiter',  'cashier', 'admin', 'manager', 'owner', 'restaurant'],
    kitchen     : ['kitchen', 'admin', 'manager', 'owner', 'restaurant'],

    // Admin / manager operational hub
    // FIX 7F.1D.FIX3 — 'dashboard' alias added (dashboard.html calls protect({page:'dashboard'}))
    // owner added for full access parity with admin/restaurant
    services    : ['admin', 'manager', 'restaurant', 'cashier', 'owner'],
    dashboard   : ['admin', 'manager', 'restaurant', 'cashier', 'owner'],

    // Protected config / analytics sections
    settings    : ['admin', 'manager', 'restaurant', 'owner'],
    intelligence: ['admin', 'restaurant', 'owner'],
    billing     : ['admin', 'manager', 'restaurant', 'owner'],
    settlement  : ['admin', 'manager', 'cashier', 'restaurant', 'owner'],
    reports     : ['admin', 'manager', 'restaurant', 'owner'],

    // Platform runtime — superadmin panel (7F.1G.2)
    // platform_admin and platform_staff also land here.
    superadmin  : ['superadmin', 'platform_admin', 'platform_staff'],
  };

  // ─── 7F.1D.2 — Navigation Item Config (7F.4.3 upgraded) ─────────────────
  //
  // Drives the dynamic navbar/sidebar. Each item declares:
  //   id         : matches data-nav-item="…" on anchor/button elements
  //   page       : key in PAGE_ROLES (used for canAccess check)
  //   permission : TF_PERMISSIONS key — checked via PermissionEngine.can() (7F.4.3)
  //                Accepts both canonical (view_intelligence) and legacy (viewIntelligence) keys.
  //   href       : destination URL (relative to frontend root)
  //   label      : display label

  var NAV_ITEMS = [
    { id: 'nav-services',     page: 'services',     permission: null,               href: '../services/services.html',         label: 'Dashboard'      },
    { id: 'nav-table',        page: 'table',         permission: null,               href: '../table/table.html',               label: 'Tables'         },
    { id: 'nav-counter',      page: 'counter',       permission: null,               href: '../counter/counter.html',           label: 'Counter'        },
    { id: 'nav-kitchen',      page: 'kitchen',       permission: 'kitchen_actions',  href: '../kitchen/kitchen.html',           label: 'Kitchen'        },
    { id: 'nav-reports',      page: 'reports',       permission: 'view_reports',     href: '../reports/reports.html',           label: 'Reports'        },
    { id: 'nav-intelligence', page: 'intelligence',  permission: 'view_intelligence',href: '../intelligence/intelligence.html', label: 'Intelligence'   },
    { id: 'nav-settings',     page: 'settings',      permission: 'access_settings',  href: '../settings/settings.html',         label: 'Settings'       },
    { id: 'nav-billing',      page: 'billing',       permission: 'settle_payment',   href: '../billing/billing.html',           label: 'Billing'        },
  ];

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _ctx() {
    return global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT || null;
  }

  function _role() {
    var ctx = _ctx();
    if (ctx && typeof ctx.role === 'function') return ctx.role() || '';
    if (typeof getRole === 'function') return (getRole() || '').toLowerCase().trim();
    return (localStorage.getItem('role') || '').toLowerCase().trim();
  }

  function _can(permission) {
    if (!permission) return true;
    // 7F.4.3 — Prefer PermissionEngine for permission checks (single source of truth)
    // Bridge auth.js legacy keys via PermissionRegistry if needed
    if (typeof PermissionEngine !== 'undefined') {
      return PermissionEngine.can(permission);
    }
    var ctx = _ctx();
    if (ctx && typeof ctx.can === 'function') return ctx.can(permission);
    if (typeof TF_AUTH !== 'undefined') return TF_AUTH.can(permission);
    return false;
  }

  function _hierarchy(role) {
    if (typeof RolePriority !== 'undefined') return RolePriority.getPriority(role);
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleHierarchy(role);
    var fb = { superadmin:200, admin:100, restaurant:100, manager:90, cashier:70, kitchen:50, waiter:40, staff:40 };
    return fb[role] || 0;
  }

  function _isLoggedIn() {
    var ctx = _ctx();
    if (ctx && typeof ctx.isLoggedIn === 'function') return ctx.isLoggedIn();
    return !!(localStorage.getItem('tf_token') || localStorage.getItem('authToken'));
  }

  function _restaurantId() {
    var ctx = _ctx();
    if (ctx && typeof ctx.restaurantId === 'function') return ctx.restaurantId();
    return localStorage.getItem('tf_restaurant_id') || '';
  }

  // ─── Custom denial callback (optional) ────────────────────────────────────
  var _deniedCallback = null;

  function onDenied(fn) {
    if (typeof fn === 'function') _deniedCallback = fn;
  }

  function _fireDenied(reason, page) {
    console.warn('[RouteGuard] 🚫 Access denied — page:', page, '| reason:', reason, '| role:', _role());
    if (typeof _deniedCallback === 'function') {
      _deniedCallback({ reason: reason, page: page, role: _role() });
    }
  }

  // ─── 7F.1D.6 — Permission + session validation ───────────────────────────

  /**
   * validateScope()
   * 7F.1D.4 — Confirm the current session's restaurantId is valid and bound.
   * Returns true for superadmin (cross-restaurant access allowed).
   * @returns {boolean}
   */
  function validateScope() {
    var role = _role();
    // 7F.1G.2 — all platform roles (superadmin, platform_admin, platform_staff)
    // are not scoped to any restaurant — they have cross-account access.
    var _isScopeFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    if (role === 'superadmin') return true;
    if (_isScopeFn && _isScopeFn(role)) return true; // any platform role bypasses restaurant scope
    var rid = _restaurantId();
    if (!rid) {
      console.warn('[RouteGuard] ⚠️  No restaurantId in session — scope invalid.');
      return false;
    }
    if (typeof validateRestaurantScope === 'function') {
      return validateRestaurantScope(rid);
    }
    if (typeof TF_AUTH !== 'undefined' && typeof TF_AUTH.validateScope === 'function') {
      return TF_AUTH.validateScope(rid);
    }
    return true; // already checked rid is present
  }

  // ─── 7F.1D.1 / 7F.1D.5 — canAccess ──────────────────────────────────────

  /**
   * canAccess(page, role)
   * Returns true if the given role is allowed to load the given page.
   * Uses hierarchy inheritance — roles above the minimum listed role also pass.
   *
   * @param {string} page  — key from PAGE_ROLES
   * @param {string} [role] — defaults to current session role
   * @returns {boolean}
   */
  function canAccess(page, role) {
    var r = (role || _role() || '').toLowerCase().trim();
    if (!r || !page) return false;

    var allowed = PAGE_ROLES[page];
    if (!allowed) {
      // Unknown page identifier — default allow (no config = no restriction)
      console.warn('[RouteGuard] canAccess: unknown page "' + page + '" — allowing by default.');
      return true;
    }

    // ── 7F.1G.6 — Strict cross-scope isolation ─────────────────────────────
    // Platform roles (superadmin, platform_admin, platform_staff) can ONLY access
    // the 'superadmin' page — never restaurant operational pages.
    // Restaurant roles can NEVER access the 'superadmin' page.
    var _isPlatformFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    var _isSaPage = (page === 'superadmin');

    if (_isPlatformFn) {
      var _roleIsPlatform = _isPlatformFn(r);
      if (_roleIsPlatform && !_isSaPage) {
        // Platform role attempting to access a restaurant page — hard deny
        console.log(
          '[RouteGuard 7F.1G.6] canAccess page="' + page + '" role="' + r + '"'
          + ' → 🚫 DENY (platform role blocked from restaurant page)'
        );
        return false;
      }
      if (!_roleIsPlatform && _isSaPage) {
        // Restaurant role attempting to access the platform page — hard deny
        console.log(
          '[RouteGuard 7F.1G.6] canAccess page="' + page + '" role="' + r + '"'
          + ' → 🚫 DENY (restaurant role blocked from platform page)'
        );
        return false;
      }
    }

    var myH = _hierarchy(r);

    // Find the minimum hierarchy among listed allowed roles
    var minH = Infinity;
    for (var i = 0; i < allowed.length; i++) {
      var h = _hierarchy(allowed[i]);
      if (h < minH) minH = h;
    }

    // Superadmin passes everything within the platform scope (already guarded above)
    if (r === 'superadmin') return true;

    var result = myH >= minH;

    console.log(
      '[RouteGuard] canAccess page="' + page + '" role="' + r + '"(' + myH + ')'
      + ' minRequired=' + minH + ' → ' + (result ? '✅ ALLOW' : '🚫 DENY')
    );

    return result;
  }

  // ─── 7F.1D.5 — redirectHome ──────────────────────────────────────────────

  /**
   * redirectHome(base)
   * Send the current user to their default runtime landing page.
   * Delegates to auth.js redirectByRole when available.
   * @param {string} [base='..']
   */
  function redirectHome(base) {
    base = base || '..';

    // 7F.1G.6 — Platform roles always routed to superadmin panel.
    // This guard runs before auth.js delegates so the fallback path is also safe.
    var _isPlatformFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    if (_isPlatformFn && _isPlatformFn(_role())) {
      global.location.replace(base + '/superadmin/superadmin.html');
      return;
    }

    if (typeof redirectByRole === 'function') {
      redirectByRole(_role(), base);
      return;
    }
    if (typeof TF_AUTH !== 'undefined') {
      TF_AUTH.redirectByRole(_role(), base);
      return;
    }
    // Fallback: basic role → path map (7F.1G.6: all platform roles → superadmin)
    var map = {
      superadmin:     '/superadmin/superadmin.html',
      platform_admin: '/superadmin/superadmin.html',
      platform_staff: '/superadmin/superadmin.html',
      admin:          '/services/services.html',
      restaurant:     '/services/services.html',
      manager:        '/services/services.html',
      cashier:        '/counter/counter.html',
      kitchen:        '/kitchen/kitchen.html',
      waiter:         '/table/table.html',
      staff:          '/table/table.html',
    };
    var path = map[_role()] || '/services/services.html';
    global.location.replace(base + path);
  }

  // ─── 7F.1D.1 — protect (main entry point) ────────────────────────────────

  /**
   * protect(opts)
   *
   * Call this on DOMContentLoaded on every runtime page.
   * Performs the full guard pipeline:
   *   1. Session existence check → redirect to login if missing
   *   2. Restaurant scope validation → redirect to login if invalid (non-superadmin)
   *   3. Page access check via canAccess() → redirect to role's home if denied
   *   4. Optional single-permission gate (opts.requiredPermission)
   *   5. Applies UIVisibility to page (if available)
   *   6. Applies nav guard (hides unauthorized nav links)
   *   7. Saves workspace via TFSession (if available)
   *
   * @param {{
   *   page: string,                  // page key in PAGE_ROLES
   *   requiredPermission?: string,   // optional TF_AUTH.can() gate
   *   base?: string,                 // path base for redirects (default '..')
   *   skipScopeCheck?: boolean,      // set true for pages where restaurant isn't required
   * }} opts
   */
  function protect(opts) {
    opts = opts || {};
    var page               = opts.page || '';
    var requiredPermission = opts.requiredPermission || null;
    var base               = opts.base || '..';
    var skipScope          = opts.skipScopeCheck || false;

    // ── 1. Session check ────────────────────────────────────────────────────
    if (!_isLoggedIn()) {
      console.warn('[RouteGuard] 🔒 No active session — redirecting to login.');
      _fireDenied('no_session', page);
      _redirectToLogin(base);
      return;
    }

    // ── 1B. 7F.1H.1 — Inactivity timeout check ─────────────────────────────
    // Before trusting a restored session, verify the user hasn't been idle too long.
    // This catches browser-restored tabs and Electron restarts on shared terminals.
    if (typeof isSessionExpiredByInactivity === 'function' && isSessionExpiredByInactivity()) {
      console.warn('[RouteGuard 7F.1H.1] 🔒 Session expired due to inactivity — redirecting to login.');
      if (typeof clearSession === 'function') clearSession();
      _fireDenied('inactivity_timeout', page);
      _redirectToLogin(base);
      return;
    }

    var role = _role();

    if (!role) {
      console.warn('[RouteGuard] 🔒 Session has no role — redirecting to login.');
      _fireDenied('no_role', page);
      _redirectToLogin(base);
      return;
    }

    // ── 2. Restaurant scope validation ─────────────────────────────────────
    // 7F.1G.2 — platform roles (superadmin, platform_admin, platform_staff) have
    // no restaurant scope — skip this check for all of them.
    var _isPlatformFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    var _skipRestaurantScope = (role === 'superadmin') || (_isPlatformFn && _isPlatformFn(role));
    if (!skipScope && !_skipRestaurantScope) {
      if (!validateScope()) {
        console.warn('[RouteGuard] 🔒 Restaurant scope invalid — redirecting to login.');
        _fireDenied('invalid_scope', page);
        _redirectToLogin(base);
        return;
      }
    }

    // ── 2B. 7F.1G.6 — Cross-runtime scope isolation ────────────────────────
    // Platform roles (superadmin, platform_admin, platform_staff) cannot access
    // restaurant operational runtime pages. Restaurant roles cannot access
    // platform admin pages. This is the core isolation boundary.
    var _scopeFn    = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    var _isSaPage   = (page === 'superadmin');
    var _isRestarantPage = page && !_isSaPage;

    if (_scopeFn && _isSaPage && !_scopeFn(role)) {
      // Restaurant user trying to access platform/superadmin page
      console.warn('[RouteGuard 7F.1G.6] 🚫 Restaurant role "' + role + '" blocked from platform page "' + page + '"');
      _fireDenied('cross_scope_denied', page);
      redirectHome(base);
      return;
    }

    if (_scopeFn && _isRestarantPage && _scopeFn(role)) {
      // Platform user trying to access restaurant operational page
      console.warn('[RouteGuard 7F.1G.6] 🚫 Platform role "' + role + '" blocked from restaurant page "' + page + '"');
      _fireDenied('cross_scope_denied', page);
      // Redirect platform users to superadmin panel
      global.location.replace(base + '/superadmin/superadmin.html');
      return;
    }

    // ── 3. Page-level access check ──────────────────────────────────────────
    if (page && !canAccess(page, role)) {
      console.warn('[RouteGuard] 🚫 Role "' + role + '" cannot access page "' + page + '" — redirecting home.');
      _fireDenied('page_denied', page);
      redirectHome(base);
      return;
    }

    // ── 4. Permission gate ──────────────────────────────────────────────────
    if (requiredPermission && !_can(requiredPermission)) {
      console.warn('[RouteGuard] 🚫 Permission "' + requiredPermission + '" denied for role "' + role + '".');
      _fireDenied('permission_denied', page);
      redirectHome(base);
      return;
    }

    // ── 5. Apply UI visibility ──────────────────────────────────────────────
    if (typeof UIVisibility !== 'undefined') {
      UIVisibility.setRole(role);
    }

    // ── 6. Apply nav guard ──────────────────────────────────────────────────
    guardNav();

    // ── 7. Save workspace ──────────────────────────────────────────────────
    if (page && typeof TFSession !== 'undefined' && typeof TFSession.saveWorkspace === 'function') {
      TFSession.saveWorkspace(page);
    }

    console.log(
      '[RouteGuard] ✅ Access granted — page:', page || '(any)',
      '| role:', role,
      '| restaurantId:', _restaurantId() || '(superadmin/none)'
    );
  }

  // ─── 7F.1D.2 / 7F.1D.3 — guardNav ───────────────────────────────────────

  /**
   * guardNav()
   * Scans the DOM for [data-nav-item] and [data-nav-page] elements and
   * hides those the current role cannot access.
   *
   * HTML usage:
   *   <a data-nav-item="nav-kitchen" href="../kitchen/kitchen.html">Kitchen</a>
   *   <a data-nav-page="intelligence" href="../intelligence/intelligence.html">Analytics</a>
   *   <button data-nav-permission="manageSettings">Settings</button>
   *
   * Also runs UIVisibility.applyToPage() for data-feature elements.
   */
  function guardNav() {
    var role = _role();
    if (!role) return;

    // ── data-nav-item links ────────────────────────────────────────────────
    var navEls = document.querySelectorAll('[data-nav-item]');
    for (var i = 0; i < navEls.length; i++) {
      var el   = navEls[i];
      var navId = el.getAttribute('data-nav-item');
      var item  = _findNavItem(navId);
      if (!item) continue;

      var visible = canAccess(item.page, role)
        && (!item.permission || _can(item.permission));

      _setNavVisibility(el, visible);
    }

    // ── data-nav-page links ────────────────────────────────────────────────
    var pageEls = document.querySelectorAll('[data-nav-page]');
    for (var j = 0; j < pageEls.length; j++) {
      var pel   = pageEls[j];
      var pPage = pel.getAttribute('data-nav-page');
      var pPerm = pel.getAttribute('data-nav-permission') || null;

      var pVisible = canAccess(pPage, role)
        && (!pPerm || _can(pPerm));

      _setNavVisibility(pel, pVisible);
    }

    // ── data-nav-permission standalone gates ──────────────────────────────
    var permEls = document.querySelectorAll('[data-nav-permission]:not([data-nav-page])');
    for (var k = 0; k < permEls.length; k++) {
      var pEl   = permEls[k];
      var perm  = pEl.getAttribute('data-nav-permission');
      _setNavVisibility(pEl, _can(perm));
    }

    console.log('[RouteGuard] guardNav() applied for role: ' + role);
  }

  function _findNavItem(id) {
    for (var i = 0; i < NAV_ITEMS.length; i++) {
      if (NAV_ITEMS[i].id === id) return NAV_ITEMS[i];
    }
    return null;
  }

  function _setNavVisibility(el, visible) {
    if (visible) {
      el.style.display = '';
      el.removeAttribute('data-nav-hidden');
      el.removeAttribute('aria-hidden');
    } else {
      el.style.display = 'none';
      el.setAttribute('data-nav-hidden', '1');
      el.setAttribute('aria-hidden', 'true');
    }
  }

  // ─── 7F.1D.8 — Routing Stability Helpers ─────────────────────────────────

  /**
   * _redirectToLogin(base)
   * Safe redirect to login; uses replace() so Back button is blocked.
   */
  function _redirectToLogin(base) {
    if (typeof redirectToLogin === 'function') {
      redirectToLogin(base);
      return;
    }
    if (typeof TF_AUTH !== 'undefined') {
      TF_AUTH.redirectToLogin(base);
      return;
    }
    window.location.replace((base || '..') + '/login/login.html');
  }

  /**
   * onRoleInvalidated()
   * 7F.1D.8 — called when a tf:role:invalidated event fires (logout, stale state).
   * Prevents stale-permission usage after session expiry.
   */
  function _onRoleInvalidated() {
    console.warn('[RouteGuard] ♻️  Role invalidated — revalidating access...');
    var role = _role();
    if (!role || !_isLoggedIn()) {
      console.warn('[RouteGuard] Session gone after invalidation — redirecting to login.');
      _redirectToLogin('..');
    } else {
      // Re-apply nav guard with potentially updated role
      guardNav();
    }
  }

  // ─── 7F.1D.8 — Stability: listen for session/role events ─────────────────
  global.addEventListener('tf:role:invalidated', _onRoleInvalidated);

  // Also guard against stale state on visibility restore (tab switch / Electron resume)
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (!_isLoggedIn()) {
      console.warn('[RouteGuard] Visibility restore — session lost. Redirecting to login.');
      _redirectToLogin('..');
      return;
    }
    // 7F.1H.1 — Also check inactivity on tab restore (covers background tabs)
    if (typeof isSessionExpiredByInactivity === 'function' && isSessionExpiredByInactivity()) {
      console.warn('[RouteGuard 7F.1H.1] Visibility restore — session expired by inactivity. Redirecting to login.');
      if (typeof clearSession === 'function') clearSession();
      _redirectToLogin('..');
    }
  });

  // ─── 7F.1D.4 — Cross-restaurant desync guard ─────────────────────────────
  //
  // On storage events from other tabs, detect if the restaurant context changed.
  // If a different restaurant session was loaded in another tab, block access.
  global.addEventListener('storage', function (e) {
    if (e.key !== 'tf_restaurant_id' && e.key !== 'tf_token') return;
    if (e.key === 'tf_token' && !e.newValue) {
      console.warn('[RouteGuard] Token removed in another tab — redirecting to login.');
      _redirectToLogin('..');
      return;
    }
    // Restaurant changed in another tab — re-validate scope
    if (e.key === 'tf_restaurant_id' && e.oldValue && e.newValue && e.oldValue !== e.newValue) {
      console.warn(
        '[RouteGuard] Restaurant context changed cross-tab:',
        e.oldValue, '→', e.newValue, '— redirecting to login.'
      );
      _redirectToLogin('..');
    }
  });

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.RuntimeRouteGuard = {
    // Main entry point (call on DOMContentLoaded)
    protect       : protect,

    // Access check (for programmatic use)
    canAccess     : canAccess,

    // Navigation visibility
    guardNav      : guardNav,

    // Restaurant scope
    validateScope : validateScope,

    // Redirect to role's default page
    redirectHome  : redirectHome,

    // Register denial callback
    onDenied      : onDenied,

    // Constants (for introspection / tests)
    PAGE_ROLES    : PAGE_ROLES,
    NAV_ITEMS     : NAV_ITEMS,
  };

  // 7F.1G — also add cross-tab storage guard for runtime scope changes
  global.addEventListener('storage', function (e) {
    if (e.key !== 'tf_runtime_scope') return;
    if (e.oldValue && e.newValue && e.oldValue !== e.newValue) {
      // 7F.1G.8 — Distinguish the direction of the scope flip.
      // platform→restaurant: another tab logged into the POS while this tab is on the
      // superadmin panel.  The superadmin panel handles its own auth — no action needed
      // on restaurant pages, but if THIS page is a restaurant page we should revalidate.
      // restaurant→platform: another tab became a platform admin. If THIS page is a
      // restaurant operational page, it should revalidate and may need to redirect.
      const currentPage = (global.location && global.location.pathname) || '';
      const thisPageIsPlatform = currentPage.includes('/superadmin');
      const thisPageIsRestaurant = !thisPageIsPlatform;

      if (e.newValue === 'platform' && thisPageIsRestaurant) {
        // Scope became platform in another tab — our restaurant page might have
        // a stale restaurant session; revalidate so we don't operate on stale state.
        console.warn(
          '[RouteGuard 7F.1G.8] Scope changed to platform in another tab (was restaurant).',
          'Revalidating session for restaurant page.'
        );
        _onRoleInvalidated();
      } else if (e.newValue === 'restaurant' && thisPageIsPlatform) {
        // Restaurant session started in another tab while this is a platform page.
        // Platform page manages its own auth — just log; do not disrupt.
        console.info(
          '[RouteGuard 7F.1G.8] Scope changed to restaurant in another tab.',
          'Platform page not affected — no action taken.'
        );
      } else {
        // General scope change (same type) — run role invalidation.
        console.warn(
          '[RouteGuard 7F.1G.8] Runtime scope changed cross-tab:',
          e.oldValue, '→', e.newValue, '— revalidating session.'
        );
        _onRoleInvalidated();
      }
    }
  });

  console.log(
    '[RouteGuard] ✅ Phase 7F.1H/7F.4.3 — Route Guard loaded.',
    '| Permission source: ' + (typeof PermissionEngine !== 'undefined' ? 'PermissionEngine ✅' : 'TF_AUTH fallback ⚠️'),
    '| Pages configured:', Object.keys(PAGE_ROLES).join(', '),
    '| Role:', _role() || '(not loaded yet)',
    '| Logged in:', _isLoggedIn(),
    '| Inactivity watcher: use startInactivityWatcher() on runtime pages'
  );

}(window));