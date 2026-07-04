// ═══════════════════════════════════════════════════════════════════════════
//  shared/permission-engine.js — NextGenAutomations POS
//  Phase 7F.3.4 — Centralized Permission Engine
//  Phase 7F.4.3 — Permission-Based Runtime Access (registry-driven)
//  Phase 7F.4.4 — Sensitive Action Protection
//  Phase 7F.4.7 — Existing Runtime Compatibility
//  Phase 7F.4.8 — Permission Engine Stability Pass
//
//  WHAT THIS FILE IS:
//    The runtime enforcement engine for all permission decisions in the POS.
//    Reads role → permission mappings from permissions.js (single source of
//    truth) and enforces them before any sensitive action is executed.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a permission registry — that is permissions.js
//    ✗ Not a backend auth / RBAC system
//    ✗ Not a JWT validator
//    ✗ Does not replace auth.js token validation
//    Frontend enforcement only — real security lives on the backend.
//
//  LOAD ORDER (Phase 7F.4):
//    1. permissions.js        (TF_PERMISSIONS, TF_ROLE_PERMISSION_MAP, PermissionRegistry)
//    2. role-registry.js      (provides role metadata)
//    3. role-priority.js      (provides hierarchy values)
//    4. staff-manager.js      (staff records)
//    5. current-staff.js      (CurrentStaff.get(), getRole())
//    6. ui-visibility.js      (UIVisibility layer — SEPARATE from enforcement)
//    7. permission-engine.js  ← this file
//    8. page scripts (counter.js, table.js, settings.js, kitchen.js, …)
//
//  PERMISSION TARGETS (from TF_PERMISSIONS in permissions.js):
//    settle_payment        view_reports          access_settings
//    apply_discount        high_discount_override void_bill
//    reopen_bill           transfer_table         merge_table
//    split_bill            manage_staff           manage_tables
//    kitchen_actions       print_bill             print_kot
//    place_orders          edit_order             cancel_order
//    view_intelligence     manage_settings        manage_menu
//
//  ROLE → PERMISSION MAPPING:
//    admin    → ALL permissions
//    manager  → all except manage_staff, manage_tables (can be extended)
//    cashier  → settle_payment, apply_discount, split_bill, print_bill, print_kot, view_reports
//    kitchen  → kitchen_actions, print_kot
//    waiter   → print_kot, split_bill, transfer_table
//    unknown  → [] (empty — safe minimum)
//
//  HIERARCHY INHERITANCE:
//    Higher-priority roles automatically inherit all permissions of lower roles.
//    Order: admin(100) ⊃ manager(90) ⊃ cashier(70) ⊃ waiter(40) / kitchen(50)
//
//  KEY DESIGN RULES:
//    1. NEVER write `if (role === 'admin')` in page code — use PermissionEngine.can()
//    2. Permission visibility (UIVisibility) ≠ Permission enforcement (this file)
//    3. All sensitive actions MUST call PermissionEngine.requirePermission() before executing
//    4. Unknown roles get empty permissions — safe minimum, never fail open
//
//  PUBLIC API:
//    PermissionEngine.can(permission)                → boolean  (current user)
//    PermissionEngine.canRole(role, permission)      → boolean  (any role)
//    PermissionEngine.requirePermission(permission)  → boolean | shows ⛔ UI
//    PermissionEngine.getPermissions(role)           → string[] (all for a role)
//    PermissionEngine.getCurrentPermissions()        → string[] (current user)
//    PermissionEngine.addPermission(role, perm)      → void     (runtime customisation)
//    PermissionEngine.removePermission(role, perm)   → void
//    PermissionEngine.setRolePermissions(role, perms)→ void     (replace entire set)
//    PermissionEngine.PERMISSIONS                    → { ... }  (permission name constants)
//
//  MANAGER OVERRIDE PREPARATION:
//    PermissionEngine.requireOverride(permission, callback)
//    Sensitive actions that will need manager PIN approval call this.
//    Currently falls through to requirePermission(); override modal hooks in future.
//
//  DEBUG LOGGING:
//    [PERMISSION CHECK]   — every permission evaluation
//    [ACCESS GRANTED]     — permission allowed
//    [ACCESS DENIED]      — permission denied
//    [PERMISSION ENGINE]  — lifecycle events
//
//  FUTURE-PROOFING:
//    • custom permissions per franchise/branch: addPermission()
//    • cloud sync:        setRolePermissions() from API response
//    • branch-level:      override role maps per branch at init
//    • manager override:  requireOverride() modal hooks ready
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.4.3 — Permission Name Constants (from Central Registry) ──────────
  //
  // Prefer TF_PERMISSIONS from permissions.js when it is loaded.
  // This engine-local alias is kept for backward-compat and standalone operation.
  //
  // ADDING A NEW PERMISSION: add to permissions.js TF_PERMISSION_REGISTRY
  // + TF_ROLE_PERMISSION_MAP.  No changes needed here.

  var PERMISSIONS = (typeof TF_PERMISSIONS !== 'undefined')
    ? TF_PERMISSIONS
    : {
        ACCESS_SETTINGS       : 'access_settings',
        MANAGE_SETTINGS       : 'manage_settings',
        VIEW_REPORTS          : 'view_reports',
        VIEW_INTELLIGENCE     : 'view_intelligence',
        SETTLE_PAYMENT        : 'settle_payment',
        APPLY_DISCOUNT        : 'apply_discount',
        HIGH_DISCOUNT_OVERRIDE: 'high_discount_override',
        REFUND                : 'refund',
        VOID_BILL             : 'void_bill',
        REOPEN_BILL           : 'reopen_bill',
        TRANSFER_TABLE        : 'transfer_table',
        MERGE_TABLE           : 'merge_table',
        SPLIT_BILL            : 'split_bill',
        MANAGE_STAFF          : 'manage_staff',
        MANAGE_TABLES         : 'manage_tables',
        MANAGE_MENU           : 'manage_menu',
        KITCHEN_ACTIONS       : 'kitchen_actions',
        PRINT_BILL            : 'print_bill',
        PRINT_KOT             : 'print_kot',
        PLACE_ORDERS          : 'place_orders',
        EDIT_ORDER            : 'edit_order',
        DELETE_ORDER_ITEM     : 'delete_order_item',
        CANCEL_ORDER          : 'cancel_order',
        TABLE_ACCESS          : 'table_access',
        MANAGE_PLATFORM       : 'manage_platform',
        VIEW_PLATFORM         : 'view_platform',
      };

  // ─── 7F.4.3 — Base Role Permission Map (Registry-Driven) ─────────────────
  //
  // When permissions.js is loaded, _basePermissions is populated from
  // TF_ROLE_PERMISSION_MAP — the single authoritative source.
  // When permissions.js is absent (standalone / fallback), the local map
  // below is used for backward-compat.
  //
  // DO NOT hardcode permissions in page code. Use PermissionEngine.can().

  var _basePermissions;

  if (typeof TF_ROLE_PERMISSION_MAP !== 'undefined') {
    // 7F.4.3 — Use centralized registry from permissions.js
    _basePermissions = TF_ROLE_PERMISSION_MAP;
    console.log('[PERMISSION ENGINE] 7F.4.3 — Using centralized TF_ROLE_PERMISSION_MAP from permissions.js.');
  } else {
    // Fallback: inline map for backward-compat (when permissions.js not loaded)
    console.warn('[PERMISSION ENGINE] permissions.js not loaded — using inline fallback map. Load permissions.js before permission-engine.js for full 7F.4 features.');
    _basePermissions = {

      // 7F.3.1 — owner: restaurant owner — identical capability set to admin
      owner: [
        'access_settings', 'manage_settings', 'manage_staff', 'manage_tables',
        'high_discount_override', 'view_intelligence', 'manage_menu',
      ],

      admin: [
        'access_settings', 'manage_settings', 'manage_staff', 'manage_tables',
        'high_discount_override', 'view_intelligence', 'manage_menu',
      ],

      restaurant: [
        'access_settings', 'manage_settings', 'manage_staff', 'manage_tables',
        'high_discount_override', 'view_intelligence', 'manage_menu',
      ],

      manager: [
        'view_reports', 'void_bill', 'reopen_bill', 'refund',
        'apply_discount', 'merge_table', 'delete_order_item',
        'cancel_order', 'edit_order',
      ],

      cashier: [
        'settle_payment', 'apply_discount', 'split_bill', 'print_bill', 'print_kot',
        'place_orders', 'transfer_table',
      ],

      // Kitchen branch: no inheritance from main chain
      kitchen: [
        'kitchen_actions', 'print_kot',
      ],

      waiter: [
        'table_access', 'transfer_table', 'split_bill', 'print_kot', 'place_orders',
      ],

      staff: [
        'table_access', 'transfer_table', 'split_bill', 'print_kot', 'place_orders',
      ],
    };
  }

  // ─── 7F.4.3 — Hierarchy-aware permission resolver ────────────────────────
  //
  // Builds the FULL resolved permission set for each role by walking up the
  // hierarchy. A role inherits all permissions from every role below it
  // (strictly lower hierarchy value).
  //
  // ISOLATED BRANCHES (no inheritance from main chain):
  //   kitchen  — KDS only; must NOT inherit billing/settlement
  //   platform — superadmin/platform_admin/platform_staff SaaS-only scope
  //
  // The resolved map is computed once at load time and cached.
  // Re-resolved on tf:role:invalidated (7F.4.8 stability).

  var _resolvedPermissions = {};  // { roleId: { permKey: true } }

  function _getHierarchy(roleId) {
    if (typeof RolePriority !== 'undefined') return RolePriority.getPriority(roleId);
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleHierarchy(roleId);
    // Extended fallback including owner, restaurant, staff
    var fallback = {
      admin: 100, restaurant: 100, owner: 100,
      manager: 90, cashier: 70, kitchen: 50, waiter: 40, staff: 40,
    };
    return fallback[roleId] || 0;
  }

  // 7F.4.2 — Filter inactive permissions via PermissionRegistry
  function _isActive(permKey) {
    if (typeof PermissionRegistry !== 'undefined') {
      return PermissionRegistry.isActive(permKey);
    }
    return true; // assume active when registry not loaded
  }

  function _resolveWithInheritance() {
    var allRoles = Object.keys(_basePermissions);
    var resolved = {};

    // 7F.4.3 — Isolated branches: roles that do NOT inherit from the main chain
    var ISOLATED_BRANCHES = ['kitchen', 'superadmin', 'platform_admin', 'platform_staff'];
    var MAIN_CHAIN = allRoles.filter(function (r) {
      return ISOLATED_BRANCHES.indexOf(r) === -1;
    });

    // Sort main chain by hierarchy ascending so we accumulate upward
    MAIN_CHAIN.sort(function (a, b) { return _getHierarchy(a) - _getHierarchy(b); });

    // Build main chain with inheritance: each role gets its own + all below it
    var accumulated = [];
    for (var i = 0; i < MAIN_CHAIN.length; i++) {
      var role = MAIN_CHAIN[i];
      // Only accumulate active permissions (7F.4.2)
      var ownPerms = (_basePermissions[role] || []).filter(_isActive);
      accumulated = accumulated.concat(ownPerms);
      // Deduplicate
      var seen = {};
      var deduped = [];
      for (var j = 0; j < accumulated.length; j++) {
        if (!seen[accumulated[j]]) {
          seen[accumulated[j]] = true;
          deduped.push(accumulated[j]);
        }
      }
      accumulated = deduped;
      resolved[role] = accumulated.slice();
    }

    // Isolated branches: only their own permissions, no inheritance
    for (var k = 0; k < ISOLATED_BRANCHES.length; k++) {
      var bRole = ISOLATED_BRANCHES[k];
      if (_basePermissions[bRole]) {
        resolved[bRole] = (_basePermissions[bRole] || []).filter(_isActive);
      }
    }

    // Convert to objects for O(1) lookup
    var final = {};
    for (var roleKey in resolved) {
      var permObj = {};
      var perms   = resolved[roleKey];
      for (var p = 0; p < perms.length; p++) {
        permObj[perms[p]] = true;
      }
      final[roleKey] = permObj;
    }

    return final;
  }

  // Compute on load
  _resolvedPermissions = _resolveWithInheritance();

  // ─── Phase 43.1 — MongoDB Permission Cache ───────────────────────────────
  //
  // _mongoCache holds per-role permission objects loaded from MongoDB via
  // GET /api/roles-permissions.  It OVERLAYS the static _resolvedPermissions:
  //   • If MongoDB has an entry for role+permission → that boolean wins.
  //   • Otherwise the static inherited baseline (_resolvedPermissions) applies.
  //
  // This means:
  //   • Unconfigured roles keep safe defaults from the static map.
  //   • A single Settings UI toggle (e.g. cashier.settle_payment=false) overrides
  //     only that key without touching anything else.
  //   • PermissionEngine.can() is the single call-site — callers need no changes.

  var _mongoCache    = {};    // { roleId: { permKey: boolean } }  — from MongoDB
  var _p43Ready      = false; // true after first load (or fallback)
  var _p43Source     = 'static'; // 'mongodb' | 'static'
  var _p43Callbacks  = [];    // queued onReady() handlers

  function _p43BaseUrl() {
    if (typeof tfApiBase === 'function') return tfApiBase();
    var h = window.location.hostname;
    if (h === 'localhost' || h === '127.0.0.1') return 'http://localhost:3000';
    return window.location.origin;
  }

  function _p43Token() {
    if (typeof getToken === 'function') return getToken();
    return (
      localStorage.getItem('tf_token') ||
      localStorage.getItem('authToken') ||
      localStorage.getItem('token') || ''
    );
  }

  /**
   * _p43BuildCache(rolesPermissions)
   * Stores MongoDB role→permission overrides in _mongoCache.
   * @param {Object} rolesPermissions  { cashier: { print_bill: true, … }, … }
   */
  function _p43BuildCache(rolesPermissions) {
    var cache = {};
    var mongoData = (rolesPermissions && typeof rolesPermissions === 'object') ? rolesPermissions : {};
    Object.keys(mongoData).forEach(function (roleId) {
      var roleOverrides = mongoData[roleId];
      if (typeof roleOverrides !== 'object' || !roleOverrides) return;
      cache[roleId] = {};
      Object.keys(roleOverrides).forEach(function (perm) {
        if (typeof roleOverrides[perm] === 'boolean') {
          cache[roleId][perm] = roleOverrides[perm];
        }
      });
    });
    _mongoCache = cache;

    var rolesConfigured = Object.keys(_mongoCache).length;
    console.log(
      '[PERMISSION ENGINE 43.1] ✅ MongoDB cache built.'
      + ' Source: ' + _p43Source
      + ' | Roles with MongoDB overrides: ' + rolesConfigured
      + (rolesConfigured > 0 ? ' — ' + Object.keys(_mongoCache).join(', ') : ' (static baseline applies for all roles)')
    );
  }

  /**
   * _p43Load()
   * Fetches GET /api/roles-permissions and rebuilds the MongoDB cache.
   * Falls back to an empty cache (pure static baseline) on any failure.
   * @returns {Promise<void>}
   */
  function _p43Load() {
    var token = _p43Token();
    if (!token) {
      console.log('[PERMISSION ENGINE 43.1] No auth token — MongoDB load skipped; static baseline active.');
      _p43BuildCache({});
      _p43Source = 'static';
      _p43MarkReady();
      return Promise.resolve();
    }

    return fetch(_p43BaseUrl() + '/api/roles-permissions', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      _p43Source = 'mongodb';
      _p43BuildCache(data && data.rolesPermissions ? data.rolesPermissions : {});
      _p43MarkReady();
    })
    .catch(function (err) {
      console.warn(
        '[PERMISSION ENGINE 43.1] ⚠️  MongoDB permission load failed:', err.message,
        '— static baseline active. POS will continue normally.'
      );
      _p43Source = 'static';
      _p43BuildCache({});
      _p43MarkReady();
    });
  }

  function _p43MarkReady() {
    _p43Ready = true;
    while (_p43Callbacks.length > 0) {
      try { _p43Callbacks.shift()(); } catch (_) {}
    }
    try {
      global.dispatchEvent(new CustomEvent('tf:permissions:ready', { detail: { source: _p43Source } }));
    } catch (_) {}
  }

  /**
   * _p43Lookup(roleId, canonicalKey) → boolean
   * Checks MongoDB cache first; falls back to static _resolvedPermissions.
   * This is the single lookup used by both can() and canRole().
   * @private
   */
  function _p43Lookup(roleId, canonicalKey) {
    if (!roleId || !canonicalKey) return false;
    // MongoDB override takes precedence
    if (_mongoCache[roleId] && canonicalKey in _mongoCache[roleId]) {
      return _mongoCache[roleId][canonicalKey] === true;
    }
    // Static inherited baseline
    var staticPerms = _resolvedPermissions[roleId];
    if (!staticPerms) return false;
    return staticPerms[canonicalKey] === true;
  }

  // Kick off initial MongoDB load immediately (handles page-refresh case)
  _p43Load();

  // ─── Internal: get current operator role ──────────────────────────────────

  function _getCurrentRole() {
    // 7F.1H — If there is no active session token, return empty string regardless
    // of what localStorage.role may contain (stale data after logout).
    // This prevents permission-engine from granting access based on a dead session.
    const _isLoggedInFn = (typeof isLoggedIn === 'function') ? isLoggedIn : null;
    if (_isLoggedInFn && !_isLoggedInFn()) return '';

    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.getRole === 'function') {
      return CurrentStaff.getRole() || '';
    }
    // Fallback to auth.js
    if (typeof getRole === 'function') return getRole() || '';
    return localStorage.getItem('role') || '';
  }

  /**
   * _isPlatformRole(role) → boolean
   * 7F.1G.5 — Returns true if the role belongs to the platform runtime.
   * Platform roles have NO POS permissions — they operate exclusively on the
   * superadmin panel and must never receive restaurant operational capabilities.
   * @private
   */
  function _isPlatformRole(role) {
    if (typeof isPlatformRuntime === 'function') return isPlatformRuntime(role);
    // Fallback set when auth.js is not loaded
    var PLATFORM = new Set(['superadmin', 'platform_admin', 'platform_staff']);
    return PLATFORM.has((role || '').toLowerCase().trim());
  }

  // ─── Core Permission Check ────────────────────────────────────────────────

  /**
   * canRole(role, permission) → boolean
   * Check if a specific role has a permission.
   * Does NOT depend on the current logged-in user.
   *
   * @param {string} role
   * @param {string} permission
   * @returns {boolean}
   */
  function canRole(role, permission) {
    if (!role || !permission) {
      console.log('[PERMISSION CHECK] canRole called with empty role or permission → denied');
      return false;
    }

    // 7F.1G.5 — Platform roles (superadmin, platform_admin, platform_staff) have
    // zero POS permissions. They are not in _resolvedPermissions by design — the
    // permission engine covers only restaurant operational roles. Return false
    // immediately without logging a misleading "unknown role" message.
    if (_isPlatformRole(role)) {
      console.log(
        '[PERMISSION CHECK] role="' + role + '" perm="' + permission + '"'
        + ' → [ACCESS DENIED] Platform role has no POS permissions (7F.1G.5).'
      );
      return false;
    }

    // Phase 43.1 — use _p43Lookup: checks MongoDB cache first, then static baseline.
    // Unknown roles return false from _p43Lookup (safe minimum, never fail-open).
    var result = _p43Lookup(role, permission);

    if (result) {
      console.log('[ACCESS GRANTED] role="' + role + '" has permission="' + permission + '"');
    } else {
      console.log('[ACCESS DENIED]  role="' + role + '" lacks permission="' + permission + '"');
    }

    return result;
  }

  /**
   * can(permission) → boolean
   * Check if the CURRENT logged-in operator has a permission.
   * This is the primary method for in-page permission checks.
   *
   * 7F.4.3 — Accepts BOTH canonical keys (settle_payment) AND legacy auth.js
   * keys (settlement, discount). Bridge is transparent to the caller.
   *
   * @param {string} permission
   * @returns {boolean}
   *
   * Example:
   *   if (!PermissionEngine.can('settle_payment')) { showDenied(); return; }
   *   if (!PermissionEngine.can('settlement')) { ... }  // legacy key also works
   */
  function can(permission) {
    // 7F.4.3 — Transparent bridge: translate auth.js legacy key if needed
    var resolvedPerm = permission;
    if (typeof PermissionRegistry !== 'undefined') {
      var bridged = PermissionRegistry.bridgeKey(permission);
      if (bridged) {
        console.log('[PERMISSION ENGINE 7F.4.3] Bridge: "' + permission + '" → "' + bridged + '"');
        resolvedPerm = bridged;
      }
    } else if (typeof TF_PERMISSION_BRIDGE !== 'undefined' && TF_PERMISSION_BRIDGE[permission]) {
      resolvedPerm = TF_PERMISSION_BRIDGE[permission];
    }

    var role = _getCurrentRole();

    if (!role) {
      console.log(
        '[PERMISSION CHECK] perm="' + permission + '"'
        + ' → [ACCESS DENIED] No current role resolved.'
      );
      return false;
    }

    // 7F.1G.5 — Scoped Permission Validation.
    // Platform-only roles (superadmin) cannot exercise restaurant operational
    // permissions via this engine.  Restaurant permissions like settle_payment,
    // apply_discount etc. are restaurant-runtime only.
    // Superadmin DOES retain their full permission set for platform purposes —
    // this check only blocks them from receiving restaurant-runtime action perms.
    if (typeof isPlatformRuntime === 'function' && isPlatformRuntime(role)) {
      // Platform users may not exercise restaurant operational permissions
      // (settle_payment, apply_discount, kitchen_actions, etc.) through the
      // operational PermissionEngine. They manage restaurants at the platform
      // level, not by operating the POS.
      var RESTAURANT_ONLY_PERMS = [
        'settle_payment', 'apply_discount', 'high_discount_override',
        'void_bill', 'reopen_bill', 'transfer_table', 'merge_table',
        'split_bill', 'kitchen_actions', 'print_bill', 'print_kot',
        'manage_tables', 'place_orders', 'edit_order', 'cancel_order',
        'table_access', 'delete_order_item',
      ];
      if (RESTAURANT_ONLY_PERMS.indexOf(resolvedPerm) !== -1) {
        console.log(
          '[PERMISSION CHECK 7F.1G.5] perm="' + permission + '"'
          + ' → [ACCESS DENIED] Platform role "' + role + '" cannot exercise restaurant-runtime permission.'
        );
        return false;
      }
    }

    // 7F.4.2 — Active check: disabled permissions are always denied
    if (typeof PermissionRegistry !== 'undefined' && !PermissionRegistry.isActive(resolvedPerm)) {
      console.log('[PERMISSION CHECK] perm="' + resolvedPerm + '" is inactive — denied.');
      return false;
    }

    console.log('[PERMISSION CHECK] current role="' + role + '" checking permission="' + resolvedPerm + '"');
    return canRole(role, resolvedPerm);
  }

  // ─── Permission Enforcement ───────────────────────────────────────────────

  /**
   * requirePermission(permission) → boolean
   * Check the current user's permission AND show ⛔ UI if denied.
   * Call this BEFORE executing any sensitive action.
   *
   * Returns true  → permission granted, action may proceed.
   * Returns false → permission denied, UI shown, action must be aborted.
   *
   * @param {string} permission
   * @param {string} [actionLabel]  Human-readable action name for the denial message
   * @returns {boolean}
   *
   * Example:
   *   if (!PermissionEngine.requirePermission('void_bill', 'Void Bill')) return;
   *   // ... proceed with void
   */
  function requirePermission(permission, actionLabel) {
    var granted = can(permission);

    if (!granted) {
      var label = actionLabel || permission;
      _showAccessDenied(label);
    }

    return granted;
  }

  /**
   * requireOverride(permission, callback, actionLabel)
   *
   * For sensitive actions that will eventually need manager PIN approval.
   * Currently: checks permission + executes callback if granted.
   * Future: if denied, launches manager override PIN modal instead of hard-blocking.
   *
   * @param {string}   permission
   * @param {function} callback     executed if permission granted
   * @param {string}   [actionLabel]
   */
  function requireOverride(permission, callback, actionLabel) {
    var granted = can(permission);

    if (granted) {
      console.log('[ACCESS GRANTED] requireOverride: "' + permission + '" granted — executing action.');
      if (typeof callback === 'function') callback();
      return;
    }

    // Future: check if a higher-authority user can approve via PIN here
    // For now: check if current user could get an override from a manager
    var role = _getCurrentRole();
    var canBeOverridden = (
      typeof RolePriority !== 'undefined'
        ? RolePriority.getOverrideChain(role).length > 0
        : false
    );

    if (canBeOverridden) {
      console.log(
        '[PERMISSION CHECK] perm="' + permission + '" — denied for role="' + role + '"'
        + ' but override eligible. (Manager override modal — coming soon.)'
      );
      // FUTURE HOOK: launch manager PIN approval modal here
      // ManagerOverrideModal.show({ permission, role, callback });
      _showAccessDenied(actionLabel || permission, true /* overridePending */);
    } else {
      console.log('[ACCESS DENIED] requireOverride: "' + permission + '" — no override path available.');
      _showAccessDenied(actionLabel || permission);
    }
  }

  // ─── Permission Queries ───────────────────────────────────────────────────

  /**
   * getPermissions(role) → string[]
   * Returns the full resolved permission list for a role.
   *
   * @param {string} role
   * @returns {string[]}
   */
  function getPermissions(role) {
    var rolePerms = _resolvedPermissions[role];
    if (!rolePerms) return [];
    return Object.keys(rolePerms);
  }

  /**
   * getCurrentPermissions() → string[]
   * Returns all permissions for the currently logged-in operator.
   */
  function getCurrentPermissions() {
    return getPermissions(_getCurrentRole());
  }

  // ─── Runtime Customisation ────────────────────────────────────────────────
  //
  // These methods allow franchise/branch-level customisation at runtime.
  // Example: load custom permissions from cloud config and call setRolePermissions().

  /**
   * addPermission(role, permission)
   * Grant an additional permission to a role at runtime.
   * Useful for custom franchise roles or branch-level access.
   *
   * @param {string} role
   * @param {string} permission
   */
  function addPermission(role, permission) {
    if (!role || !permission) return;
    if (!_resolvedPermissions[role]) _resolvedPermissions[role] = {};
    _resolvedPermissions[role][permission] = true;
    console.log('[PERMISSION ENGINE] addPermission: role="' + role + '" + "' + permission + '"');
  }

  /**
   * removePermission(role, permission)
   * Revoke a permission from a role at runtime.
   *
   * @param {string} role
   * @param {string} permission
   */
  function removePermission(role, permission) {
    if (!role || !permission) return;
    if (_resolvedPermissions[role]) {
      delete _resolvedPermissions[role][permission];
      console.log('[PERMISSION ENGINE] removePermission: role="' + role + '" - "' + permission + '"');
    }
  }

  /**
   * setRolePermissions(role, permissionsArray)
   * Replace the entire permission set for a role.
   * Useful for syncing permissions from a cloud config.
   *
   * @param {string}   role
   * @param {string[]} permissionsArray
   */
  function setRolePermissions(role, permissionsArray) {
    if (!role || !Array.isArray(permissionsArray)) return;
    var permObj = {};
    for (var i = 0; i < permissionsArray.length; i++) {
      permObj[permissionsArray[i]] = true;
    }
    _resolvedPermissions[role] = permObj;
    console.log(
      '[PERMISSION ENGINE] setRolePermissions: role="' + role + '" '
      + 'set to [' + permissionsArray.join(', ') + ']'
    );
  }

  // ─── UI: Access Denied Display ────────────────────────────────────────────
  //
  // Shows a non-silent, clean "⛔ Access Denied" message.
  // Tries multiple UI approaches: toast → alert fallback.
  // Consuming pages can override _showAccessDenied by setting
  //   PermissionEngine._onDenied = function(label, overridePending) { ... }

  function _showAccessDenied(actionLabel, overridePending) {
    var msg = overridePending
      ? '⛔ Access Denied — Manager approval required for: ' + actionLabel
      : '⛔ Access Denied — You don\'t have permission to: ' + actionLabel;

    console.log('[ACCESS DENIED] UI shown:', msg);

    // Allow page-level override of the denial UI
    if (typeof PermissionEngine._onDenied === 'function') {
      PermissionEngine._onDenied(actionLabel, overridePending);
      return;
    }

    // Try showToast (common in this codebase)
    if (typeof showToast === 'function') {
      showToast(msg, 'error');
      return;
    }

    // Try a notification bar pattern (like error-bar in kitchen.html)
    var errorBar = document.getElementById('error-bar');
    if (errorBar) {
      errorBar.textContent = msg;
      errorBar.style.display = 'flex';
      setTimeout(function () { errorBar.style.display = 'none'; }, 4000);
      return;
    }

    // Generic inline toast fallback — creates a temporary element
    _injectDeniedToast(msg);
  }

  function _injectDeniedToast(msg) {
    var el = document.createElement('div');
    el.textContent = msg;
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.style.cssText = [
      'position:fixed',
      'bottom:24px',
      'left:50%',
      'transform:translateX(-50%)',
      'background:#1e1e2e',
      'color:#f87171',
      'border:1px solid #f8717155',
      'border-radius:10px',
      'padding:12px 24px',
      'font-size:14px',
      'font-weight:600',
      'z-index:99999',
      'box-shadow:0 4px 24px rgba(0,0,0,0.4)',
      'pointer-events:none',
      'white-space:nowrap',
    ].join(';');
    document.body.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3500);
  }

  // ─── UIVisibility integration ─────────────────────────────────────────────
  //
  // NOTE: Visibility ≠ Enforcement.
  //
  // UIVisibility controls WHAT IS SHOWN in the UI (hides buttons for roles
  // that don't need them). PermissionEngine controls WHAT IS ALLOWED when
  // an action is actually triggered (guards the execution, not just the display).
  //
  // Both layers are necessary:
  //   UIVisibility  → "manager sees void button; waiter doesn't" (UX)
  //   PermissionEngine → "void_bill action is blocked unless permitted" (enforcement)
  //
  // If UIVisibility is loaded, PermissionEngine syncs permission awareness to it.
  // Pages should NOT duplicate permission logic in UIVisibility.

  function _syncWithUIVisibility() {
    if (typeof UIVisibility === 'undefined') return;
    // If UIVisibility exposes a method to receive permission state, use it.
    // This is a one-way push — UIVisibility reads from PermissionEngine,
    // not the other way around.
    if (typeof UIVisibility.setPermissionEngine === 'function') {
      UIVisibility.setPermissionEngine(PermissionEngine);
      console.log('[PERMISSION ENGINE] Synced with UIVisibility layer.');
    }
  }

  // ─── 7F.4.4 — Enforcement Integration Helpers ────────────────────────────
  //
  // Ready-made wrappers for the most common action-level checks.
  // Import these into counter.js / table.js / settings.js instead of writing
  // can() calls inline — keeps action code clean.
  //
  // SENSITIVE ACTIONS (7F.4.4): requirePermission() shows ⛔ UI on denial.
  // These are the single enforcement layer between the user and the action.
  // Backend validates again — this is defense-in-depth.

  var Actions = {

    /**
     * beforeSettle()
     * Call before any payment settlement action.
     * Returns true if allowed, false + shows denial if not.
     */
    beforeSettle: function () {
      return requirePermission(PERMISSIONS.SETTLE_PAYMENT, 'Settle Payment');
    },

    /**
     * beforeDiscount(isHighDiscount)
     * @param {boolean} isHighDiscount — true if discount % exceeds normal threshold
     */
    beforeDiscount: function (isHighDiscount) {
      var perm = isHighDiscount
        ? PERMISSIONS.HIGH_DISCOUNT_OVERRIDE
        : PERMISSIONS.APPLY_DISCOUNT;
      return requirePermission(perm, isHighDiscount ? 'High Discount Override' : 'Apply Discount');
    },

    /** beforeVoidBill() — sensitive: uses requireOverride (manager approval in future) */
    beforeVoidBill: function () {
      return requireOverride(PERMISSIONS.VOID_BILL, null, 'Void Bill');
    },

    beforeReopenBill: function () {
      return requireOverride(PERMISSIONS.REOPEN_BILL, null, 'Reopen Bill');
    },

    beforeRefund: function () {
      return requireOverride(PERMISSIONS.REFUND, null, 'Issue Refund');
    },

    beforeTransferTable: function () {
      return requirePermission(PERMISSIONS.TRANSFER_TABLE, 'Transfer Table');
    },

    beforeMergeTable: function () {
      return requirePermission(PERMISSIONS.MERGE_TABLE, 'Merge Table');
    },

    beforeSplitBill: function () {
      return requirePermission(PERMISSIONS.SPLIT_BILL, 'Split Bill');
    },

    beforePrintBill: function () {
      return requirePermission(PERMISSIONS.PRINT_BILL, 'Print Bill');
    },

    beforePrintKot: function () {
      return requirePermission(PERMISSIONS.PRINT_KOT, 'Print KOT');
    },

    beforeKitchenAction: function () {
      return requirePermission(PERMISSIONS.KITCHEN_ACTIONS, 'Kitchen Action');
    },

    beforePlaceOrder: function () {
      return requirePermission(PERMISSIONS.PLACE_ORDERS, 'Place Order');
    },

    beforeEditOrder: function () {
      return requirePermission(PERMISSIONS.EDIT_ORDER, 'Edit Order');
    },

    beforeDeleteOrderItem: function () {
      return requireOverride(PERMISSIONS.DELETE_ORDER_ITEM, null, 'Delete Order Item');
    },

    beforeCancelOrder: function () {
      return requireOverride(PERMISSIONS.CANCEL_ORDER, null, 'Cancel Order');
    },

    beforeAccessSettings: function () {
      return requirePermission(PERMISSIONS.ACCESS_SETTINGS, 'Settings');
    },

    beforeManageSettings: function () {
      return requirePermission(PERMISSIONS.MANAGE_SETTINGS, 'Manage Settings');
    },

    beforeViewReports: function () {
      return requirePermission(PERMISSIONS.VIEW_REPORTS, 'View Reports');
    },

    beforeViewIntelligence: function () {
      return requirePermission(PERMISSIONS.VIEW_INTELLIGENCE, 'Intelligence Panel');
    },

    beforeManageStaff: function () {
      return requirePermission(PERMISSIONS.MANAGE_STAFF, 'Manage Staff');
    },

    beforeManageTables: function () {
      return requirePermission(PERMISSIONS.MANAGE_TABLES, 'Manage Tables');
    },

    beforeManageMenu: function () {
      return requirePermission(PERMISSIONS.MANAGE_MENU, 'Manage Menu');
    },
  };

  // ─── Expose globally ──────────────────────────────────────────────────────

  var PermissionEngine = {
    // Permission name constants (from registry when available, else local)
    PERMISSIONS          : PERMISSIONS,

    // 7F.4.1 — Reference to centralized registry
    registry             : (typeof PermissionRegistry !== 'undefined') ? PermissionRegistry : null,

    // Core check methods
    can                  : can,
    canRole              : canRole,

    // Enforcement
    requirePermission    : requirePermission,
    requireOverride      : requireOverride,

    // Query helpers
    getPermissions       : getPermissions,
    getCurrentPermissions: getCurrentPermissions,

    // Runtime customisation (franchise / cloud sync)
    addPermission        : addPermission,
    removePermission     : removePermission,
    setRolePermissions   : setRolePermissions,

    // Pre-built action enforcement helpers (7F.4.4)
    Actions              : Actions,

    // Override the denial UI (set this on your page to customise)
    _onDenied            : null,

    // Internals exposed for testing / debugging
    _resolvedPermissions : _resolvedPermissions,
    _getCurrentRole      : _getCurrentRole,

    // 7F.4.8 — Stability: force re-resolve (call after session restore)
    // Phase 43.1 — also triggers MongoDB reload so cache stays in sync.
    _reResolve: function () {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
      console.log('[PERMISSION ENGINE 7F.4.8] Permissions re-resolved.');
      // 43.1 — refresh MongoDB cache after static re-resolve
      _p43Load();
    },

    // ── Phase 43.1 — MongoDB integration public API ───────────────────────

    /**
     * reload() → Promise<void>
     * Re-fetch permissions from MongoDB and rebuild the cache.
     * Call after: Settings UI saves new permissions, operator switch,
     * cross-device update notification.
     */
    reload: function () {
      console.log('[PERMISSION ENGINE 43.1] reload() called.');
      _p43Ready = false;
      return _p43Load();
    },

    /**
     * isReady() → boolean
     * Returns true once the initial MongoDB load (or fallback) has completed.
     */
    isReady: function () {
      return _p43Ready;
    },

    /**
     * onReady(fn)
     * Calls fn() once permissions are loaded. If already ready, calls immediately.
     * @param {Function} fn
     */
    onReady: function (fn) {
      if (typeof fn !== 'function') return;
      if (_p43Ready) { fn(); } else { _p43Callbacks.push(fn); }
    },
  };

  global.PermissionEngine = PermissionEngine;

  // ─── Post-load setup ──────────────────────────────────────────────────────

  // Sync with UIVisibility once everything has loaded
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _syncWithUIVisibility);
  } else {
    setTimeout(_syncWithUIVisibility, 0);
  }

  // Re-resolve when operator changes (cross-tab or PIN login)
  if (typeof eventBus !== 'undefined') {
    eventBus.on('OPERATOR_CHANGED', function () {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
      console.log('[PERMISSION ENGINE] Operator changed — permissions re-resolved.');
    });
  }

  // 7F.4.8 — Re-resolve permissions on session invalidation.
  // Prevents stale permission state after logout/role-switch/Electron restart.
  // Phase 43.1 — also reload MongoDB cache so new role’s overrides are fetched.
  global.addEventListener('tf:role:invalidated', function () {
    _resolvedPermissions = _resolveWithInheritance();
    PermissionEngine._resolvedPermissions = _resolvedPermissions;
    console.log('[PERMISSION ENGINE 7F.4.8] Permissions re-resolved after role invalidation.');
    _p43Load();  // 43.1 — refresh MongoDB cache for the new role
  });

  // Phase 43.1 — Reload MongoDB cache after login (auth.js dispatches this
  // at the end of saveSession() once the token is in localStorage).
  global.addEventListener('tf:permissions:load', function () {
    console.log('[PERMISSION ENGINE 43.1] tf:permissions:load → reloading from MongoDB...');
    _p43Load();
  });

  // 7F.4.8 — Re-resolve on cross-tab session changes.
  global.addEventListener('storage', function (e) {
    var watchKeys = ['tf_token', 'authToken', 'role', 'tf_user', 'tf_role'];
    if (watchKeys.indexOf(e.key) !== -1) {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
      console.log('[PERMISSION ENGINE 7F.4.8] Storage change (' + e.key + ') — permissions re-resolved.');
    }
  });

  // ─── Init log ─────────────────────────────────────────────────────────────

  var _roleCount   = Object.keys(_resolvedPermissions).length;
  var _totalPerms  = Object.keys(PERMISSIONS).length;

  console.log(
    '[PERMISSION ENGINE] ✅ Phase 7F.4.3/7F.4.4/7F.4.8 — Permission Engine loaded.\n'
    + '  Registry source: ' + (typeof TF_ROLE_PERMISSION_MAP !== 'undefined' ? 'permissions.js ✅' : 'inline fallback ⚠️') + '\n'
    + '  Roles: ' + Object.keys(_resolvedPermissions).join(', ') + '\n'
    + '  Permissions: ' + _totalPerms + ' constants defined\n'
    + '  Resolved maps:\n'
    + Object.keys(_resolvedPermissions).map(function (r) {
        return '    ' + r + ': [' + Object.keys(_resolvedPermissions[r]).join(', ') + ']';
      }).join('\n')
  );

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — Permission Engine Stabilization
//  7F.DISCOUNT.1.4 — Remove admin-only legacy hardcoding (already none found)
//  7F.DISCOUNT.1.3 — Fix CurrentStaff.getRole() missing method (current-staff
//                    only exposes get(); _getCurrentRole() was broken)
//  7F.DISCOUNT.1.6 — Session role synchronization with discount runtime
// ═══════════════════════════════════════════════════════════════════════════

(function _patchPermissionEngine() {
  'use strict';

  var PE = window.PermissionEngine;
  if (!PE) {
    console.warn('[PermissionEngine 7F.DISCOUNT.1] Not found — patch aborted.');
    return;
  }

  // ── 7F.DISCOUNT.1.3 / 7F.DISCOUNT.1.6 — Fix _getCurrentRole() ──────────
  // Current-staff.js exposes CurrentStaff.get() → { role, ... }
  // but NOT CurrentStaff.getRole(). The original _getCurrentRole() would always
  // miss CurrentStaff and fall back to getRole() (auth.js), which might not exist
  // on every page. Patch it to use CurrentStaff.get().role when available.

  PE._getCurrentRole = function () {
    // 1. CurrentStaff.get() — preferred (Phase 7F.3.3)
    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
      var op = CurrentStaff.get();
      if (op && op.role) return op.role;
    }

    // 2. TF_ROLE_CONTEXT — fallback
    var ctx = (typeof TF_ROLE_CONTEXT !== 'undefined') ? TF_ROLE_CONTEXT : null;
    if (ctx && typeof ctx.isLoggedIn === 'function' && ctx.isLoggedIn()) {
      if (typeof ctx.role === 'function') return ctx.role() || '';
    }

    // 3. TFSession — session manager
    if (typeof TFSession !== 'undefined' && typeof TFSession.getRole === 'function') {
      var sr = TFSession.getRole();
      if (sr) return sr;
    }

    // 4. auth.js getRole() (legacy)
    if (typeof getRole === 'function') return getRole() || '';

    // 5. localStorage last resort — only if token present
    var token = localStorage.getItem('tf_token') || localStorage.getItem('authToken');
    if (!token) return '';
    return localStorage.getItem('role') || '';
  };

  // ── 7F.DISCOUNT.1.6 — Re-resolve permissions after session restore ───────
  window.addEventListener('tf:session:restored', function () {
    if (typeof PE._reResolve === 'function') {
      PE._reResolve();
      console.log('[PermissionEngine 7F.DISCOUNT.1.6] Re-resolved after session restore.');
    }
  });

  // ── 7F.DISCOUNT.1.6 — Re-resolve when discount rules are updated ─────────
  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      // Settings changed — role permissions may have changed
      if (typeof PE._reResolve === 'function') PE._reResolve();
    }
  });

  console.log('[PermissionEngine 7F.DISCOUNT.1] ✅ _getCurrentRole() patched. CurrentStaff.get() is now primary source.');

}());