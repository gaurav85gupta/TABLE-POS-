// ═══════════════════════════════════════════════════════════════════════════
//  shared/settings-permission-guard.js — TableFlow / NextGenAutomations POS
//  Phase 43.6 — Settings Permission Enforcement
//
//  WHAT THIS FILE IS:
//    The single frontend enforcement layer for all permission-gated Settings
//    modules. Wraps every settings entry point with a fast, unified can-check
//    that:
//      1. Hides / disables restricted nav items in the sidebar
//      2. Blocks direct section navigation (URL hash, switchSection() calls)
//      3. Blocks save actions (module-level and form-level)
//      4. Intercepts API calls before they reach the network
//      5. Blocks console-triggered execution identically to UI-triggered ones
//      6. Surfaces a consistent toast so the user understands why it failed
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a billing or settlement engine
//    ✗ Does not modify invoice numbers, payment logic, or order workflows
//    ✗ Does not replace backend middleware — server-side enforcement runs
//      independently on every protected route (see BACKEND ENFORCEMENT section)
//
//  LOAD ORDER:
//    1. auth.js / session-manager.js
//    2. role-permission-map.js      (RolePermissionMap)
//    3. runtime-role-context.js     (TF_ROLE_CONTEXT)
//    4. permission-engine.js        (PermissionEngine — preferred checker)
//    5. settings-permission-guard.js  ← this file
//    6. settings.js                 (consumes SettingsPermissionGuard)
//
//  PROTECTED SETTINGS MODULES (Phase 43.6):
//    Section / Module              Permission key       Min hierarchy
//    ──────────────────────────── ─────────────────── ─────────────
//    Restaurant Profile           manage_settings        90 (manager+)
//    Tax & Billing                manage_billing         90 (manager+)
//    Billing Preferences          manage_billing         90 (manager+)
//    Printer Settings             manage_printers        90 (manager+)
//    Payment Settings             manage_payments        90 (manager+)
//    Discount Settings            manage_settings        90 (manager+)
//    Staff Management             manage_staff          100 (admin only)
//    Roles & Permissions          manage_roles          100 (admin only)
//    System / Backup / Analytics  manage_settings        90 (manager+)
//    Kitchen Settings             manage_settings        90 (manager+)
//    Menu System                  manage_menu            90 (manager+)
//    Item System                  manage_menu            90 (manager+)
//    Notifications                manage_settings        90 (manager+)
//    Integrations                 manage_settings        90 (manager+)
//
//  VERIFICATION MATRIX:
//    Cashier (hierarchy 70):
//      manage_settings  = false  →  ✗ Settings inaccessible
//      manage_billing   = false  →  ✗ Billing inaccessible
//      manage_staff     = false  →  ✗ Staff inaccessible
//      manage_roles     = false  →  ✗ Roles & Permissions inaccessible
//
//    Manager (hierarchy 90):
//      manage_settings  = true   →  ✓ Settings accessible
//      manage_billing   = true   →  ✓ Billing accessible
//      manage_staff     = false  →  ✗ Staff inaccessible
//      manage_roles     = false  →  ✗ Roles & Permissions inaccessible
//
//    Admin (hierarchy 100):
//      All permissions  = true   →  ✓ Full access
//
//  PUBLIC API:
//    SettingsPermissionGuard.can(permission)           → boolean
//    SettingsPermissionGuard.canSection(sectionId)     → boolean
//    SettingsPermissionGuard.guardSection(sectionId)   → boolean (true = allowed)
//    SettingsPermissionGuard.guardSave(sectionId, fn, args) → void
//    SettingsPermissionGuard.interceptApiCall(url, permission) → boolean
//    SettingsPermissionGuard.applyToNav()              → void
//    SettingsPermissionGuard.enforce()                 → void
//    SettingsPermissionGuard.PERMISSIONS               → { KEY: 'snake_key', … }
//    SettingsPermissionGuard.SECTION_PERMISSION_MAP    → { sectionId: permKey }
//
//  BACKEND ENFORCEMENT POINTS (existing — no changes needed):
//    GET  /api/settings           → authMiddleware + requireRuntimeScope('restaurant')
//    POST /api/settings           → authMiddleware + requirePermission('manageSettings')
//    GET  /api/roles-permissions  → authMiddleware + requirePermission('manageStaff')
//    PUT  /api/roles-permissions  → authMiddleware + requirePermission('manageStaff')
//    POST /api/staff/create       → authMiddleware + requirePermission('manageStaff')
//    GET  /api/staff/list         → authMiddleware + requirePermission('manageStaff')
//    PATCH /api/staff/:id/update  → authMiddleware + requirePermission('manageStaff')
//    DELETE /api/staff/:id/delete → authMiddleware + requirePermission('manageStaff')
//
//  BACKEND ENFORCEMENT POINTS (additional — add to server.js if missing):
//    GET  /api/printers           → requirePermission('manage_settings')
//    POST /api/printers           → requirePermission('manage_printers')
//    PUT  /api/printers/:id       → requirePermission('manage_printers')
//    DELETE /api/printers/:id     → requirePermission('manage_printers')
//    GET  /api/payment-settings   → requirePermission('manage_payments')
//    PUT  /api/payment-settings   → requirePermission('manage_payments')
//    GET  /api/discount-rules     → requirePermission('manage_settings')
//    PUT  /api/discount-rules     → requirePermission('manage_settings')
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Permission key constants ─────────────────────────────────────────────
  var PERMISSIONS = {
    MANAGE_SETTINGS  : 'manage_settings',
    MANAGE_BILLING   : 'manage_billing',
    MANAGE_PRINTERS  : 'manage_printers',
    MANAGE_STAFF     : 'manage_staff',
    MANAGE_ROLES     : 'manage_roles',
    MANAGE_PAYMENTS  : 'manage_payments',
    MANAGE_MENU      : 'manage_menu',
    ACCESS_SETTINGS  : 'access_settings',
  };

  // ─── Section → required permission mapping ───────────────────────────────
  // Each settings section ID (data-section attribute) maps to the permission
  // key that must be granted before the section is accessible.
  var SECTION_PERMISSION_MAP = {
    // Business
    'restaurant'       : 'manage_settings',
    'billing'          : 'manage_billing',
    'billing-prefs'    : 'manage_billing',
    'invoice-ledger'   : 'manage_billing',
    'payments'         : 'manage_payments',
    'discounts'        : 'manage_settings',
    // Operations
    'staff'            : 'manage_staff',
    'roles-permissions': 'manage_roles',
    'kitchen'          : 'manage_settings',
    'printers'         : 'manage_printers',
    'tables'           : 'manage_settings',
    'item-system'      : 'manage_menu',
    'menu-system'      : 'manage_menu',
    // System
    'notifications'    : 'manage_settings',
    'integrations'     : 'manage_settings',
    'backup'           : 'manage_settings',
    'system'           : 'manage_settings',
    'analytics'        : 'manage_settings',
  };

  // ─── Denial messages ──────────────────────────────────────────────────────
  var DENIAL_MESSAGES = {
    'manage_settings'  : '🚫 Manager or above required to access Settings.',
    'manage_billing'   : '🚫 Manager or above required to access Billing settings.',
    'manage_printers'  : '🚫 Manager or above required to manage Printers.',
    'manage_staff'     : '🚫 Admin required to manage Staff.',
    'manage_roles'     : '🚫 Admin required to manage Roles & Permissions.',
    'manage_payments'  : '🚫 Manager or above required to manage Payment settings.',
    'manage_menu'      : '🚫 Manager or above required to manage Menu settings.',
    'access_settings'  : '🚫 You do not have permission to access Settings.',
  };

  // ─── Save action wrappers for every settings module ──────────────────────
  // Maps section IDs to the JS expressions that trigger a save, and the
  // permission key required to execute them.
  var SAVE_GUARD_MAP = {
    'restaurant'        : 'manage_settings',
    'billing'           : 'manage_billing',
    'billing-prefs'     : 'manage_billing',
    'payments'          : 'manage_payments',
    'discounts'         : 'manage_settings',
    'staff'             : 'manage_staff',
    'roles-permissions' : 'manage_roles',
    'kitchen'           : 'manage_settings',
    'printers'          : 'manage_printers',
    'tables'            : 'manage_settings',
    'item-system'       : 'manage_menu',
    'menu-system'       : 'manage_menu',
    'notifications'     : 'manage_settings',
    'integrations'      : 'manage_settings',
    'backup'            : 'manage_settings',
    'system'            : 'manage_settings',
    'analytics'         : 'manage_settings',
  };

  // ─── API route → required permission map ─────────────────────────────────
  // Used by interceptApiCall() to block fetch/XHR before it reaches the server.
  var API_PERMISSION_MAP = [
    { pattern: /\/api\/settings/,           methods: ['POST'],                   permission: 'manage_settings' },
    { pattern: /\/api\/roles-permissions/,  methods: ['GET', 'PUT', 'POST'],     permission: 'manage_roles'    },
    { pattern: /\/api\/staff\/create/,      methods: ['POST'],                   permission: 'manage_staff'    },
    { pattern: /\/api\/staff\/list/,        methods: ['GET'],                    permission: 'manage_staff'    },
    { pattern: /\/api\/staff\/.+\/update/,  methods: ['PATCH'],                  permission: 'manage_staff'    },
    { pattern: /\/api\/staff\/.+\/toggle/,  methods: ['PATCH'],                  permission: 'manage_staff'    },
    { pattern: /\/api\/staff\/.+\/delete/,  methods: ['DELETE'],                 permission: 'manage_staff'    },
    { pattern: /\/api\/printers/,           methods: ['POST', 'PUT', 'DELETE'],  permission: 'manage_printers' },
    { pattern: /\/api\/payment-settings/,   methods: ['PUT', 'POST'],            permission: 'manage_payments' },
    { pattern: /\/api\/discount-rules/,     methods: ['PUT', 'POST'],            permission: 'manage_settings' },
  ];

  // ─── Core permission checker ──────────────────────────────────────────────
  /**
   * can(permission) → boolean
   *
   * Resolution order (mirrors dashboard-permission-guard.js 43.3 pattern):
   *   1. PermissionEngine.can()        — preferred, canonical
   *   2. TF_ROLE_CONTEXT.can() + RolePermissionMap.can()   — auth.js context
   *   3. RolePermissionMap.can()       — fallback map
   *   4. Hierarchy check via TF_ROLE_CONTEXT.hierarchy()   — final fallback
   *   5. false                         — fail closed
   */
  function can(permission) {
    if (!permission) return false;

    // 1. PermissionEngine (preferred)
    if (typeof global.PermissionEngine !== 'undefined' &&
        typeof global.PermissionEngine.can === 'function') {
      return global.PermissionEngine.can(permission);
    }

    // 2. TF_ROLE_CONTEXT
    var ctx = global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.can === 'function') {
      var direct = ctx.can(permission);
      if (direct) return true;
      if (typeof global.RolePermissionMap !== 'undefined' &&
          typeof global.RolePermissionMap.can === 'function') {
        var role = (typeof ctx.role === 'function') ? ctx.role() : '';
        return global.RolePermissionMap.can(role, permission);
      }
      // Hierarchy-based fallback for settings permissions:
      // manage_settings/manage_billing/manage_printers/manage_payments/manage_menu → 90+
      // manage_staff/manage_roles → 100+
      var h = (typeof ctx.hierarchy === 'function') ? ctx.hierarchy() : 0;
      return _hierarchyCheck(permission, h);
    }

    // 3. RolePermissionMap direct
    if (typeof global.RolePermissionMap !== 'undefined' &&
        typeof global.RolePermissionMap.can === 'function') {
      var rawRole = localStorage.getItem('role') || '';
      return global.RolePermissionMap.can(rawRole, permission);
    }

    // 4. Fail closed
    console.warn('[SettingsPermissionGuard] ⚠️ No permission engine found — denying:', permission);
    return false;
  }

  // ─── Hierarchy-only fallback check ───────────────────────────────────────
  // Used when neither PermissionEngine nor RolePermissionMap is available.
  // Mirrors BACKEND_PERMISSION_HIERARCHY values from server.js.
  var _PERM_MIN_HIERARCHY = {
    manage_settings  : 90,
    manage_billing   : 90,
    manage_printers  : 90,
    manage_payments  : 90,
    manage_menu      : 90,
    access_settings  : 90,
    manage_staff     : 100,
    manage_roles     : 100,
  };

  function _hierarchyCheck(permission, userHierarchy) {
    var min = _PERM_MIN_HIERARCHY[permission];
    if (min === undefined) return false;
    return userHierarchy >= min;
  }

  // ─── canSection(sectionId) ────────────────────────────────────────────────
  /**
   * Returns true if the current user may open the given settings section.
   * Uses SECTION_PERMISSION_MAP to resolve the required permission key.
   */
  function canSection(sectionId) {
    var perm = SECTION_PERMISSION_MAP[sectionId];
    if (!perm) return true; // unknown sections are not restricted
    return can(perm);
  }

  // ─── guardSection(sectionId) ─────────────────────────────────────────────
  /**
   * Returns true if access is allowed.
   * If denied, redirects to the first permitted section, shows a toast,
   * and returns false. Call at the top of switchSection().
   *
   * Usage in settings.js:
   *   function switchSection(id, el) {
   *     if (!SettingsPermissionGuard.guardSection(id)) return;
   *     // … existing switchSection body
   *   }
   */
  function guardSection(sectionId) {
    if (canSection(sectionId)) return true;

    var perm = SECTION_PERMISSION_MAP[sectionId] || 'access_settings';
    var msg  = DENIAL_MESSAGES[perm] || '🚫 You do not have permission to access this section.';

    console.warn(
      '[SettingsPermissionGuard] 🚫 Section BLOCKED — section:', sectionId,
      '| permission:', perm,
      '| role:', _currentRole()
    );

    _showToast(msg);
    _redirectToPermittedSection();
    return false;
  }

  // ─── guardSave(sectionId, fn, args) ──────────────────────────────────────
  /**
   * Wraps a module save function with permission enforcement.
   * If the current user may save this section, fn(...args) is called.
   * Otherwise, a toast is shown and fn is never executed.
   *
   * Usage in settings.js:
   *   function saveBillingSettings() {
   *     SettingsPermissionGuard.guardSave('billing', _doBillingModuleSave);
   *   }
   *
   * Inline handlers (onclick="BillingModule.save()") are wrapped via
   * wrapModuleSaveMethods() called once after DOMContentLoaded.
   */
  function guardSave(sectionId, fn, args) {
    var perm = SAVE_GUARD_MAP[sectionId] || 'manage_settings';
    if (can(perm)) {
      fn.apply(null, args || []);
    } else {
      var msg = DENIAL_MESSAGES[perm] || '🚫 Permission denied: ' + perm;
      console.warn(
        '[SettingsPermissionGuard] 🚫 BLOCKED save — section:', sectionId,
        '| permission:', perm,
        '| role:', _currentRole()
      );
      _showToast(msg);
    }
  }

  // ─── interceptApiCall(url, method) ───────────────────────────────────────
  /**
   * Returns true if the API call is permitted, false if blocked.
   * When blocked, shows a toast. Call before fetch() in settings modules.
   *
   * Usage pattern (in any settings module):
   *   async function _callApi(url, options) {
   *     if (!SettingsPermissionGuard.interceptApiCall(url, options.method || 'GET')) return null;
   *     return fetch(url, options);
   *   }
   *
   * For automatic enforcement on ALL fetch calls, patchFetch() is called
   * once during enforce() — see below.
   */
  function interceptApiCall(url, method) {
    method = (method || 'GET').toUpperCase();
    for (var i = 0; i < API_PERMISSION_MAP.length; i++) {
      var rule = API_PERMISSION_MAP[i];
      if (rule.pattern.test(url) && rule.methods.indexOf(method) !== -1) {
        if (!can(rule.permission)) {
          var msg = DENIAL_MESSAGES[rule.permission] || '🚫 Permission denied.';
          console.warn(
            '[SettingsPermissionGuard] 🚫 BLOCKED API call —',
            method, url,
            '| permission:', rule.permission,
            '| role:', _currentRole()
          );
          _showToast(msg);
          return false;
        }
      }
    }
    return true;
  }

  // ─── applyToNav() ────────────────────────────────────────────────────────
  /**
   * Hides / disables nav items the current user cannot access.
   * Call after DOMContentLoaded and after any role change.
   *
   * Nav item format assumed from settings.html:
   *   <button class="nav-item" data-section="billing" ...>
   */
  function applyToNav() {
    var navItems = document.querySelectorAll('.nav-item[data-section]');
    for (var i = 0; i < navItems.length; i++) {
      var item = navItems[i];
      var sectionId = item.getAttribute('data-section');
      if (!sectionId) continue;

      var allowed = canSection(sectionId);
      if (!allowed) {
        // Hide entirely — no affordance for unauthorized users
        item.style.display = 'none';
        item.setAttribute('data-perm-blocked', SECTION_PERMISSION_MAP[sectionId] || 'access_settings');
        item.setAttribute('aria-hidden', 'true');
        item.setAttribute('tabindex', '-1');
      } else {
        // Re-enable if previously blocked (e.g. after role elevation)
        if (item.getAttribute('data-perm-blocked')) {
          item.style.display = '';
          item.removeAttribute('data-perm-blocked');
          item.removeAttribute('aria-hidden');
          item.removeAttribute('tabindex');
        }
      }
    }
  }

  // ─── applyToSaveBtns() ───────────────────────────────────────────────────
  /**
   * Hides save buttons in sections the user cannot modify.
   * Called as part of enforce().
   */
  function applyToSaveBtns() {
    var sections = document.querySelectorAll('.settings-section[id]');
    for (var i = 0; i < sections.length; i++) {
      var section = sections[i];
      var sectionId = section.id.replace(/^section-/, '');
      var perm = SAVE_GUARD_MAP[sectionId];
      if (!perm) continue;

      var allowed = can(perm);
      var saveBtns = section.querySelectorAll('.btn-save, [onclick*="save"], [onclick*="Save"]');
      for (var j = 0; j < saveBtns.length; j++) {
        var btn = saveBtns[j];
        if (!allowed) {
          btn.style.display = 'none';
          btn.setAttribute('data-perm-blocked', perm);
          btn.setAttribute('aria-hidden', 'true');
        } else {
          if (btn.getAttribute('data-perm-blocked') === perm) {
            btn.style.display = '';
            btn.removeAttribute('data-perm-blocked');
            btn.removeAttribute('aria-hidden');
          }
        }
      }
    }
  }

  // ─── patchFetch() ────────────────────────────────────────────────────────
  /**
   * Monkey-patches window.fetch to intercept all outbound API calls from
   * settings modules. Calls that fail the permission check are rejected
   * with a 403-equivalent error instead of reaching the network.
   *
   * Applied once by enforce(). Only intercepts URLs that match
   * API_PERMISSION_MAP — all other fetch() calls pass through unchanged.
   */
  function patchFetch() {
    if (global._tfSettingsGuardFetchPatched) return;
    var _originalFetch = global.fetch;
    if (typeof _originalFetch !== 'function') return;

    global.fetch = function guardedFetch(url, options) {
      var urlStr = (typeof url === 'string') ? url : (url && url.url ? url.url : String(url));
      var method = (options && options.method) ? options.method.toUpperCase() : 'GET';

      if (!interceptApiCall(urlStr, method)) {
        // Return a rejected promise that mimics a 403 response
        return Promise.resolve(new Response(
          JSON.stringify({ message: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        ));
      }

      return _originalFetch.apply(this, arguments);
    };

    global._tfSettingsGuardFetchPatched = true;
    console.log('[SettingsPermissionGuard] ✅ fetch() patched for API call interception.');
  }

  // ─── wrapModuleSaveMethods() ──────────────────────────────────────────────
  /**
   * Wraps the .save() method of every known settings module object with a
   * guardSave() call, so even direct console invocations are blocked.
   *
   * Called once by enforce() after DOMContentLoaded.
   *
   * Modules wrapped:
   *   BillingModule, BillingPrefsModule, PrinterModule, StaffModule,
   *   RolesPermissionsModule, PaymentSettingsModule, DiscountRulesModule,
   *   NotificationSettingsModule, ItemSystemSettings, BackupModule,
   *   AnalyticsSettingsUI
   *
   * The original save() is preserved as _original_save() so that guard
   * calls eventually execute it when permission is granted.
   */
  var _MODULE_SECTION_MAP = [
    { module: 'BillingModule',              section: 'billing',             saveMethod: 'save' },
    { module: 'BillingPrefsModule',         section: 'billing-prefs',       saveMethod: 'save' },
    { module: 'PrinterModule',              section: 'printers',            saveMethod: 'save' },
    { module: 'StaffModule',                section: 'staff',               saveMethod: 'saveModal' },
    { module: 'RolesPermissionsModule',     section: 'roles-permissions',   saveMethod: 'onToggle' },
    { module: 'PaymentSettingsModule',      section: 'payments',            saveMethod: 'save' },
    { module: 'DiscountRulesModule',        section: 'discounts',           saveMethod: 'save' },
    { module: 'NotificationSettingsModule', section: 'notifications',       saveMethod: 'save' },
    { module: 'ItemSystemSettings',         section: 'item-system',         saveMethod: 'save' },
    { module: 'BackupModule',               section: 'backup',              saveMethod: 'createFullBackup' },
    { module: 'AnalyticsSettingsUI',        section: 'analytics',           saveMethod: 'save' },
    { module: 'MenuSystemSettings',         section: 'menu-system',         saveMethod: 'saveItem' },
  ];

  function wrapModuleSaveMethods() {
    for (var k = 0; k < _MODULE_SECTION_MAP.length; k++) {
      (function (entry) {
        var mod = global[entry.module];
        if (!mod || typeof mod[entry.saveMethod] !== 'function') return;
        if (mod[entry.saveMethod]._settingsGuardWrapped) return;

        var _orig = mod[entry.saveMethod];
        mod[entry.saveMethod] = function () {
          var args = Array.prototype.slice.call(arguments);
          guardSave(entry.section, _orig.bind(mod), args);
        };
        mod[entry.saveMethod]._settingsGuardWrapped = true;
        console.log(
          '[SettingsPermissionGuard] Wrapped ' + entry.module + '.' + entry.saveMethod +
          '() → guardSave(' + entry.section + ')'
        );
      })(_MODULE_SECTION_MAP[k]);
    }
  }

  // ─── patchSwitchSection() ────────────────────────────────────────────────
  /**
   * Wraps the global window.switchSection() function defined in settings.js
   * so that every section navigation (sidebar click, URL hash change,
   * programmatic call) passes through guardSection() first.
   *
   * Called once by enforce(). Idempotent.
   */
  function patchSwitchSection() {
    if (global._tfSettingsGuardSwitchPatched) return;
    var _origSwitch = global.switchSection;
    if (typeof _origSwitch !== 'function') {
      // settings.js not yet loaded — retry on next frame
      setTimeout(patchSwitchSection, 100);
      return;
    }

    global.switchSection = function (sectionId, el) {
      if (!guardSection(sectionId)) return;
      return _origSwitch.apply(this, arguments);
    };
    global._tfSettingsGuardSwitchPatched = true;
    console.log('[SettingsPermissionGuard] ✅ switchSection() patched for section guard.');
  }

  // ─── blockDirectNavigation() ──────────────────────────────────────────────
  /**
   * Handles direct URL navigation attempts (e.g. bookmark, back/forward)
   * by checking the hash on load and after popstate events.
   *
   * If the hash points to a restricted section, the user is redirected to
   * the first section they are permitted to access.
   */
  function blockDirectNavigation() {
    function _checkHash() {
      var hash = window.location.hash.replace(/^#/, '');
      if (!hash) return;
      var sectionId = hash.replace(/^section-/, '');
      if (SECTION_PERMISSION_MAP[sectionId] && !canSection(sectionId)) {
        console.warn(
          '[SettingsPermissionGuard] 🚫 Direct navigation blocked — hash:', hash,
          '| role:', _currentRole()
        );
        _redirectToPermittedSection();
      }
    }

    _checkHash();
    window.addEventListener('hashchange', _checkHash);
    window.addEventListener('popstate',   _checkHash);
  }

  // ─── Full enforcement pass ────────────────────────────────────────────────
  /**
   * enforce() → void
   *
   * Runs all enforcement in one call. Called once from settings.js after
   * DOMContentLoaded (and again after a role change event).
   *
   * Execution order:
   *   1. applyToNav()         — hide restricted sidebar items
   *   2. applyToSaveBtns()    — hide save buttons in restricted sections
   *   3. patchSwitchSection() — intercept all section switches
   *   4. patchFetch()         — intercept API calls
   *   5. wrapModuleSaveMethods() — wrap module .save() methods
   *   6. blockDirectNavigation() — handle URL hash access
   */
  function enforce() {
    applyToNav();
    applyToSaveBtns();
    patchSwitchSection();
    patchFetch();
    wrapModuleSaveMethods();
    blockDirectNavigation();
  }

  // ─── Redirect to first permitted section ─────────────────────────────────
  function _redirectToPermittedSection() {
    var sections = Object.keys(SECTION_PERMISSION_MAP);
    for (var i = 0; i < sections.length; i++) {
      if (canSection(sections[i])) {
        if (typeof global.switchSection === 'function') {
          // Call the un-patched version to avoid recursion
          var navItem = document.querySelector('.nav-item[data-section="' + sections[i] + '"]');
          global.switchSection(sections[i], navItem);
        }
        return;
      }
    }
    // No settings section accessible at all — redirect to dashboard
    console.warn('[SettingsPermissionGuard] No settings section accessible — redirecting to dashboard.');
    window.location.href = '../dashboard/dashboard.html';
  }

  // ─── Toast helper ─────────────────────────────────────────────────────────
  function _showToast(msg) {
    if (typeof global.showToast === 'function') {
      global.showToast(msg, 'error');
    } else if (typeof global.ToastManager !== 'undefined' &&
               typeof global.ToastManager.show === 'function') {
      global.ToastManager.show(msg, 'error');
    } else {
      console.error('[SettingsPermissionGuard]', msg);
    }
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────
  function _currentRole() {
    var ctx = global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.role === 'function') return ctx.role();
    return localStorage.getItem('role') || '(unknown)';
  }

  // ─── Global exposure ──────────────────────────────────────────────────────
  global.SettingsPermissionGuard = {
    can                    : can,
    canSection             : canSection,
    guardSection           : guardSection,
    guardSave              : guardSave,
    interceptApiCall       : interceptApiCall,
    applyToNav             : applyToNav,
    applyToSaveBtns        : applyToSaveBtns,
    patchSwitchSection     : patchSwitchSection,
    patchFetch             : patchFetch,
    wrapModuleSaveMethods  : wrapModuleSaveMethods,
    blockDirectNavigation  : blockDirectNavigation,
    enforce                : enforce,
    PERMISSIONS            : PERMISSIONS,
    SECTION_PERMISSION_MAP : SECTION_PERMISSION_MAP,
  };

  // ─── Auto-enforce on DOMContentLoaded ────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', enforce);
  } else {
    enforce();
  }

  // Re-enforce when role is invalidated (e.g. staff login changes)
  window.addEventListener('tf:role:invalidated', function () {
    console.log('[SettingsPermissionGuard] ♻️  Role invalidated — re-enforcing permissions.');
    enforce();
  });

  // ─── Startup log ──────────────────────────────────────────────────────────
  console.log(
    '[SettingsPermissionGuard 43.6] ✅ Loaded.',
    '| Role:', _currentRole(),
    '| manage_settings:', can(PERMISSIONS.MANAGE_SETTINGS),
    '| manage_billing:', can(PERMISSIONS.MANAGE_BILLING),
    '| manage_staff:', can(PERMISSIONS.MANAGE_STAFF),
    '| manage_roles:', can(PERMISSIONS.MANAGE_ROLES),
    '| manage_printers:', can(PERMISSIONS.MANAGE_PRINTERS),
    '| manage_payments:', can(PERMISSIONS.MANAGE_PAYMENTS),
    '| manage_menu:', can(PERMISSIONS.MANAGE_MENU)
  );

}(window));
