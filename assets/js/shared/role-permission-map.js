// ═══════════════════════════════════════════════════════════════════════════
//  shared/role-permission-map.js — NextGenAutomations POS
//  Phase 7F.5 — Role-Permission Mapping System
//
//  7F.5.1 — Central Role-Permission Registry
//  7F.5.2 — Dynamic Permission Assignment
//  7F.5.3 — Runtime Permission Resolution
//  7F.5.4 — Hierarchical Permission Inheritance
//  7F.5.5 — Sensitive Permission Restrictions
//  7F.5.6 — Future Custom Role Mapping
//  7F.5.7 — Existing Runtime Compatibility
//  7F.5.8 — Mapping Stability Pass
//
//  WHAT THIS FILE IS:
//    The SINGLE CONNECTOR between the Role Engine (role-registry.js,
//    role-priority.js, auth.js) and the Permission Engine (permissions.js,
//    permission-engine.js).
//
//    It is the authoritative runtime role → permission resolver.
//    All runtime modules must call RolePermissionMap.resolve(roleId)
//    to get the live, inherited permission set for any role.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a duplicate of permissions.js (that is the registry)
//    ✗ Not a duplicate of permission-engine.js (that is the enforcer)
//    ✗ Not an auth layer — does not verify tokens
//    ✗ Does not render UI
//
//  LOAD ORDER:
//    1. permissions.js          ← TF_PERMISSIONS, TF_ROLE_PERMISSION_MAP
//    2. auth.js                 ← TF_ROLE_METADATA, TF_ROLE_HIERARCHY
//    3. role-registry.js        ← RoleRegistry
//    4. role-priority.js        ← RolePriority
//    5. role-permission-map.js  ← this file  (connects them all)
//    6. permission-engine.js    ← consumes resolved map
//    7. runtime-route-guard.js
//    8. page scripts
//
//  ARCHITECTURE POSITION:
//
//    auth.js (TF_ROLE_METADATA)
//      ↓
//    role-registry.js (RoleRegistry)   role-priority.js (hierarchy)
//      ↓                                     ↓
//    permissions.js (TF_ROLE_PERMISSION_MAP)
//      ↓
//    role-permission-map.js  ← YOU ARE HERE (connects + resolves)
//      ↓
//    permission-engine.js (enforces)
//      ↓
//    counter.js / table.js / kitchen.js / settings.js (consume)
//
//  INHERITANCE MODEL (7F.5.4):
//
//    platform scope (isolated — no restaurant permissions):
//      superadmin(200) > platform_admin(150) > platform_staff(120)
//
//    restaurant scope (main chain — each role inherits all below it):
//      owner(100) = admin(100) = restaurant(100)
//        ↓ inherits ↓
//      manager(90)
//        ↓ inherits ↓
//      cashier(70)
//        ↓ inherits ↓
//      kitchen(50)  [isolated branch — no billing inheritance]
//      waiter(40) = staff(40)
//
//  SENSITIVE PERMISSIONS (7F.5.5 — always requires requirePermission() guard):
//    settle_payment, void_bill, reopen_bill, high_discount_override,
//    refund, manage_staff, manage_settings, manage_platform,
//    delete_order_item, cancel_order
//
//  FUTURE CUSTOM ROLES (7F.5.6):
//    Add to CUSTOM_ROLE_MAP below. Works without ANY other file changes.
//    Example future roles: inventory_manager, delivery_staff,
//    branch_admin, support_user, franchise_admin
//
//  PUBLIC API:
//    RolePermissionMap.resolve(roleId)         → string[]  (full inherited perms)
//    RolePermissionMap.resolveAsObject(roleId) → { perm: true, … }
//    RolePermissionMap.can(roleId, permission) → boolean
//    RolePermissionMap.getSensitive()          → string[]  (sensitive perm keys)
//    RolePermissionMap.isSensitive(key)        → boolean
//    RolePermissionMap.getInheritanceChain(roleId) → roleId[] (from lowest to highest)
//    RolePermissionMap.getCustomRoles()        → string[]
//    RolePermissionMap.addCustomRole(roleId, config) → void
//    RolePermissionMap.reResolve()             → void  (stability pass after restore)
//    RolePermissionMap.ROLES                   → role id constants
//    RolePermissionMap.PERMISSIONS             → permission key constants
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.5.1 — Role ID Constants ──────────────────────────────────────────
  //
  // Mirrors TF_ROLES in auth.js for forward-reference safety.
  // Consuming code should use these instead of raw strings.

  var ROLES = {
    // Platform scope
    SUPERADMIN     : 'superadmin',
    PLATFORM_ADMIN : 'platform_admin',
    PLATFORM_STAFF : 'platform_staff',
    // Restaurant scope
    OWNER          : 'owner',
    ADMIN          : 'admin',
    RESTAURANT     : 'restaurant',
    MANAGER        : 'manager',
    CASHIER        : 'cashier',
    KITCHEN        : 'kitchen',
    WAITER         : 'waiter',
    STAFF          : 'staff',  // legacy alias
  };

  // ─── Permission key alias (from permissions.js when loaded) ──────────────
  var P = (typeof TF_PERMISSIONS !== 'undefined') ? TF_PERMISSIONS : {
    SETTLE_PAYMENT        : 'settle_payment',
    SPLIT_BILL            : 'split_bill',
    VOID_BILL             : 'void_bill',
    REOPEN_BILL           : 'reopen_bill',
    APPLY_DISCOUNT        : 'apply_discount',
    HIGH_DISCOUNT_OVERRIDE: 'high_discount_override',
    REFUND                : 'refund',
    PRINT_BILL            : 'print_bill',
    KITCHEN_ACTIONS       : 'kitchen_actions',
    PRINT_KOT             : 'print_kot',
    // Phase 43.5 — KOT action granularity
    SEND_KOT              : 'send_kot',
    MODIFY_KOT            : 'modify_kot',
    CANCEL_KOT            : 'cancel_kot',
    PLACE_ORDERS          : 'place_orders',
    EDIT_ORDER            : 'edit_order',
    DELETE_ORDER_ITEM     : 'delete_order_item',
    CANCEL_ORDER          : 'cancel_order',
    // Phase 43.2 — Counter cart-level action permissions
    MODIFY_QUANTITY       : 'modify_quantity',   // +/− qty on cart items
    CANCEL_ITEM           : 'cancel_item',        // ✕ remove an item from cart
    // Phase 43.3 — Dashboard action permissions
    REPRINT_BILL          : 'reprint_bill',       // reprint finalized invoice from dashboard
    VIEW_SENSITIVE_DATA   : 'view_sensitive_data',// view PII / sensitive order fields
    TABLE_ACCESS          : 'table_access',
    TRANSFER_TABLE        : 'transfer_table',
    MERGE_TABLE           : 'merge_table',
    MANAGE_TABLES         : 'manage_tables',
    VIEW_REPORTS          : 'view_reports',
    VIEW_INTELLIGENCE     : 'view_intelligence',
    ACCESS_SETTINGS       : 'access_settings',
    MANAGE_STAFF          : 'manage_staff',
    MANAGE_MENU           : 'manage_menu',
    MANAGE_SETTINGS       : 'manage_settings',
    MANAGE_PLATFORM       : 'manage_platform',
    VIEW_PLATFORM         : 'view_platform',
  };

  // ─── 7F.5.5 — Sensitive Permissions ──────────────────────────────────────
  //
  // These permissions MUST be checked via PermissionEngine.requirePermission()
  // or PermissionEngine.requireOverride() before the action executes.
  // Never use a simple boolean check for these — always enforce with UI denial.
  //
  // Adding a future sensitive permission: add its key here only.

  var SENSITIVE_PERMISSIONS = new Set([
    P.SETTLE_PAYMENT,
    P.VOID_BILL,
    P.REOPEN_BILL,
    P.HIGH_DISCOUNT_OVERRIDE,
    P.REFUND,
    P.MANAGE_STAFF,
    P.MANAGE_SETTINGS,
    P.MANAGE_PLATFORM,
    P.DELETE_ORDER_ITEM,
    P.CANCEL_ORDER,
    // Phase 43.3 — Dashboard action permissions
    P.REPRINT_BILL,
    P.VIEW_SENSITIVE_DATA,
    // Phase 43.5 — KOT action permissions
    P.CANCEL_KOT,   // cancel requires manager override
  ]);

  // ─── 7F.5.1 — Hierarchy Map ───────────────────────────────────────────────
  //
  // Authoritative hierarchy for inheritance resolution.
  // Prefers RolePriority / RoleRegistry when loaded (single source of truth).
  // This fallback ensures RolePermissionMap works standalone.

  var _HIERARCHY_FALLBACK = {
    superadmin:     200,
    platform_admin: 150,
    platform_staff: 120,
    owner:          100,
    admin:          100,
    restaurant:     100,
    manager:         90,
    cashier:         70,
    kitchen:         50,
    waiter:          40,
    staff:           40,
  };

  function _getHierarchy(roleId) {
    if (typeof RolePriority !== 'undefined') return RolePriority.getPriority(roleId);
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleHierarchy(roleId);
    return _HIERARCHY_FALLBACK[roleId] || 0;
  }

  // ─── 7F.5.1/7F.5.2 — Base Role-Permission Map ────────────────────────────
  //
  // Each role lists ONLY the permissions it uniquely owns at its hierarchy level.
  // Inheritance (7F.5.4) adds permissions from all lower roles in the chain.
  //
  // Source priority:
  //   1. TF_ROLE_PERMISSION_MAP from permissions.js  (preferred — single source)
  //   2. Inline map below                             (fallback for standalone)
  //
  // DO NOT add permissions here that already exist in TF_ROLE_PERMISSION_MAP.
  // This map is only consulted when permissions.js is not loaded.

  function _getBaseMap() {
    if (typeof TF_ROLE_PERMISSION_MAP !== 'undefined') {
      return TF_ROLE_PERMISSION_MAP;
    }
    // Fallback inline map (mirrors TF_ROLE_PERMISSION_MAP in permissions.js)
    return {
      // ── Platform scope — NO restaurant permissions ──────────────────────
      superadmin    : [P.MANAGE_PLATFORM, P.VIEW_PLATFORM],
      platform_admin: [P.MANAGE_PLATFORM, P.VIEW_PLATFORM],
      platform_staff: [P.VIEW_PLATFORM],

      // ── Restaurant scope — main hierarchy chain ─────────────────────────
      owner: [
        P.ACCESS_SETTINGS, P.MANAGE_SETTINGS, P.MANAGE_STAFF,
        P.MANAGE_TABLES, P.HIGH_DISCOUNT_OVERRIDE,
        P.VIEW_INTELLIGENCE, P.MANAGE_MENU,
      ],
      admin: [
        P.ACCESS_SETTINGS, P.MANAGE_SETTINGS, P.MANAGE_STAFF,
        P.MANAGE_TABLES, P.HIGH_DISCOUNT_OVERRIDE,
        P.VIEW_INTELLIGENCE, P.MANAGE_MENU,
      ],
      restaurant: [
        P.ACCESS_SETTINGS, P.MANAGE_SETTINGS, P.MANAGE_STAFF,
        P.MANAGE_TABLES, P.HIGH_DISCOUNT_OVERRIDE,
        P.VIEW_INTELLIGENCE, P.MANAGE_MENU,
      ],
      manager: [
        P.VIEW_REPORTS, P.VOID_BILL, P.REOPEN_BILL,
        P.REFUND, P.APPLY_DISCOUNT, P.MERGE_TABLE,
        P.DELETE_ORDER_ITEM, P.CANCEL_ORDER, P.EDIT_ORDER,
        P.CANCEL_KOT, P.MODIFY_KOT,  // Phase 43.5
      ],
      cashier: [
        P.SETTLE_PAYMENT, P.APPLY_DISCOUNT, P.SPLIT_BILL, P.PRINT_BILL,
        P.PRINT_KOT, P.PLACE_ORDERS, P.TRANSFER_TABLE,
        P.MODIFY_QUANTITY, P.CANCEL_ITEM,  // Phase 43.2 — cart item controls
        P.REPRINT_BILL, P.VIEW_SENSITIVE_DATA,  // Phase 43.3 — dashboard action permissions
        P.MODIFY_KOT,  // Phase 43.5 — cashier+ can modify KOTs
      ],
      waiter: [
        P.TABLE_ACCESS, P.TRANSFER_TABLE,
        P.SPLIT_BILL, P.PRINT_KOT, P.SEND_KOT, P.PLACE_ORDERS,  // Phase 43.5
      ],
      staff: [
        P.TABLE_ACCESS, P.TRANSFER_TABLE,
        P.SPLIT_BILL, P.PRINT_KOT, P.SEND_KOT, P.PLACE_ORDERS,  // Phase 43.5
      ],
      // ── Isolated branch — no inheritance from main chain ────────────────
      kitchen: [P.KITCHEN_ACTIONS, P.PRINT_KOT, P.SEND_KOT],  // Phase 43.5
    };
  }

  // ─── 7F.5.6 — Custom Role Map ─────────────────────────────────────────────
  //
  // Future / franchise-specific roles are registered here without touching
  // any other file. Each entry specifies:
  //   permissions : string[]   own permissions (not inherited unless you set inherit)
  //   inherit     : string     roleId to inherit permissions from (optional)
  //   hierarchy   : number     for override comparisons
  //   isolated    : boolean    true = no automatic inheritance from main chain
  //   runtimeTarget: string   'counter'|'table'|'kitchen'|'services' (optional)
  //
  // EXAMPLE FUTURE ROLES:
  //
  //   inventory_manager: {
  //     permissions: ['inventory_access', 'view_reports'],
  //     inherit: 'cashier',   // inherits cashier's permissions too
  //     hierarchy: 65,
  //     isolated: false,
  //     runtimeTarget: 'services',
  //   },
  //
  //   delivery_staff: {
  //     permissions: ['delivery_access', 'place_orders', 'print_kot'],
  //     isolated: true,       // no main-chain inheritance
  //     hierarchy: 35,
  //     runtimeTarget: 'services',
  //   },
  //
  //   branch_admin: {
  //     permissions: [],      // inherits everything from admin
  //     inherit: 'admin',
  //     hierarchy: 98,
  //     isolated: false,
  //   },

  var CUSTOM_ROLE_MAP = {
    // Add future roles here — zero other files need changes.
    // See examples above.
  };

  // ─── 7F.5.4 — Inheritance Resolver ───────────────────────────────────────
  //
  // Builds the FULL resolved permission set for every role by walking up the
  // hierarchy chain. A role inherits all permissions from every role below it
  // (strictly lower hierarchy value) in the SAME scope chain.
  //
  // ISOLATED BRANCHES (no inheritance from main chain):
  //   kitchen   — KDS only; must NOT inherit billing/settlement
  //   platform  — platform_admin/platform_staff — never get restaurant perms
  //
  // Custom roles with isolated:true also skip main-chain inheritance.
  // Custom roles with inherit:'<roleId>' bootstrap from that role's resolved set.

  var _resolved = null;  // { roleId: { permKey: true } }

  function _resolveAll() {
    var baseMap = _getBaseMap();
    var allRoles = Object.keys(baseMap);

    // Merge custom roles into base map
    for (var cr in CUSTOM_ROLE_MAP) {
      if (!baseMap[cr]) {
        var cfg = CUSTOM_ROLE_MAP[cr];
        baseMap[cr] = (cfg.permissions || []).slice();
        allRoles.push(cr);
      }
    }

    // Categorize roles
    var PLATFORM_ISOLATED = ['superadmin', 'platform_admin', 'platform_staff'];
    var KITCHEN_ISOLATED  = ['kitchen'];
    var CUSTOM_ISOLATED   = Object.keys(CUSTOM_ROLE_MAP).filter(function (r) {
      return CUSTOM_ROLE_MAP[r] && CUSTOM_ROLE_MAP[r].isolated === true;
    });

    var ISOLATED = PLATFORM_ISOLATED.concat(KITCHEN_ISOLATED, CUSTOM_ISOLATED);
    var MAIN_CHAIN = allRoles.filter(function (r) {
      return ISOLATED.indexOf(r) === -1;
    });

    // Sort main chain ascending by hierarchy (lowest first → accumulate upward)
    MAIN_CHAIN.sort(function (a, b) {
      return _getHierarchy(a) - _getHierarchy(b);
    });

    var finalMap = {};

    // ── Main chain: each role gets its own + all below ──────────────────────
    var accumulated = [];
    for (var i = 0; i < MAIN_CHAIN.length; i++) {
      var role    = MAIN_CHAIN[i];
      var ownPerms = (baseMap[role] || []).filter(_isActivePermission);
      // Deduplicate accumulation
      for (var j = 0; j < ownPerms.length; j++) {
        if (accumulated.indexOf(ownPerms[j]) === -1) {
          accumulated.push(ownPerms[j]);
        }
      }
      finalMap[role] = accumulated.slice();
    }

    // ── Isolated branches: own permissions only ─────────────────────────────
    for (var k = 0; k < ISOLATED.length; k++) {
      var iRole = ISOLATED[k];
      finalMap[iRole] = (baseMap[iRole] || []).filter(_isActivePermission);
    }

    // ── Custom roles with inherit: seed from inherited role, add own ────────
    for (var custRole in CUSTOM_ROLE_MAP) {
      var cfg = CUSTOM_ROLE_MAP[custRole];
      if (!cfg.inherit) continue;
      var parentPerms = (finalMap[cfg.inherit] || []).slice();
      var ownCustPerms = (cfg.permissions || []).filter(_isActivePermission);
      var merged = parentPerms.slice();
      for (var pi = 0; pi < ownCustPerms.length; pi++) {
        if (merged.indexOf(ownCustPerms[pi]) === -1) {
          merged.push(ownCustPerms[pi]);
        }
      }
      finalMap[custRole] = merged;
    }

    // ── Convert arrays to lookup objects for O(1) can() checks ─────────────
    var objectMap = {};
    for (var rk in finalMap) {
      var permObj = {};
      var perms   = finalMap[rk];
      for (var pi2 = 0; pi2 < perms.length; pi2++) {
        permObj[perms[pi2]] = true;
      }
      objectMap[rk] = permObj;
    }

    return objectMap;
  }

  function _isActivePermission(permKey) {
    // Delegate to PermissionRegistry when available (7F.4.2 active flag)
    if (typeof PermissionRegistry !== 'undefined') {
      return PermissionRegistry.isActive(permKey);
    }
    return true;  // assume active when registry not loaded
  }

  // Initialize on load
  _resolved = _resolveAll();

  // ─── 7F.5.3 — Runtime Permission Resolution ──────────────────────────────
  //
  // At login/runtime: roleId → permissions.
  // Consumed by auth.js saveSession(), permission-engine.js, and runtime pages.

  /**
   * resolve(roleId) → string[]
   * Returns the full resolved (inherited) permission list for a role.
   * Returns [] for unknown roles — safe minimum (never fail-open).
   *
   * @param {string} roleId
   * @returns {string[]}
   */
  function resolve(roleId) {
    var r = (roleId || '').toLowerCase().trim();
    var perms = _resolved[r];
    if (!perms) return [];
    return Object.keys(perms);
  }

  /**
   * resolveAsObject(roleId) → { permissionKey: true, … }
   * Returns O(1) lookup map for hot-path can() checks.
   *
   * @param {string} roleId
   * @returns {Object}
   */
  function resolveAsObject(roleId) {
    var r = (roleId || '').toLowerCase().trim();
    return _resolved[r] ? Object.assign({}, _resolved[r]) : {};
  }

  /**
   * can(roleId, permission) → boolean
   * Check if a role has a specific permission (resolved, including inherited).
   * Bridge: transparently resolves legacy auth.js camelCase keys.
   *
   * @param {string} roleId
   * @param {string} permission
   * @returns {boolean}
   */
  function can(roleId, permission) {
    if (!roleId || !permission) return false;
    var r = (roleId || '').toLowerCase().trim();

    // Bridge legacy camelCase keys → canonical keys
    var resolvedPerm = _bridgePermKey(permission);

    var perms = _resolved[r];
    if (!perms) return false;
    return !!perms[resolvedPerm];
  }

  /**
   * _bridgePermKey(key) → canonical key
   * Translates auth.js legacy permission keys to canonical TF_PERMISSIONS keys.
   * Falls back to PermissionRegistry.bridgeKey() when available.
   * @private
   */
  var _BRIDGE = {
    'settlement'       : 'settle_payment',
    'discount'         : 'apply_discount',
    'discountOverride' : 'high_discount_override',
    'refund'           : 'refund',
    'voidOrder'        : 'void_bill',
    'placeOrders'      : 'place_orders',
    'viewKitchen'      : 'kitchen_actions',
    'viewReports'      : 'view_reports',
    'viewIntelligence' : 'view_intelligence',
    'manageStaff'      : 'manage_staff',
    'manageSettings'   : 'manage_settings',
    'manageMenu'       : 'manage_menu',
    'managePlatform'   : 'manage_platform',
    'viewPlatform'     : 'view_platform',
  };

  function _bridgePermKey(key) {
    if (typeof PermissionRegistry !== 'undefined') {
      var bridged = PermissionRegistry.bridgeKey(key);
      if (bridged) return bridged;
    }
    return _BRIDGE[key] || key;
  }

  // ─── 7F.5.4 — Inheritance Chain Inspector ────────────────────────────────

  /**
   * getInheritanceChain(roleId) → roleId[]
   * Returns the list of roles whose permissions are inherited by roleId,
   * ordered from lowest hierarchy to highest (i.e. lowest to roleId).
   * Useful for debugging and admin UI "this role inherits from…" display.
   *
   * @param {string} roleId
   * @returns {string[]}
   */
  function getInheritanceChain(roleId) {
    var r = (roleId || '').toLowerCase().trim();
    var h = _getHierarchy(r);
    if (!h) return [];

    // Platform and isolated roles have no main-chain inheritance
    var ISOLATED = ['superadmin', 'platform_admin', 'platform_staff', 'kitchen'];
    for (var custRole in CUSTOM_ROLE_MAP) {
      if (CUSTOM_ROLE_MAP[custRole] && CUSTOM_ROLE_MAP[custRole].isolated) {
        ISOLATED.push(custRole);
      }
    }
    if (ISOLATED.indexOf(r) !== -1) return [r];

    var baseMap = _getBaseMap();
    var chain   = Object.keys(baseMap).filter(function (id) {
      return ISOLATED.indexOf(id) === -1 && _getHierarchy(id) <= h;
    });
    chain.sort(function (a, b) { return _getHierarchy(a) - _getHierarchy(b); });
    return chain;
  }

  // ─── 7F.5.5 — Sensitive Permission Helpers ───────────────────────────────

  /**
   * isSensitive(permissionKey) → boolean
   * Returns true if this permission requires requirePermission() enforcement.
   * Delegates to PermissionRegistry.isSensitive() when available.
   *
   * @param {string} permissionKey
   * @returns {boolean}
   */
  function isSensitive(permissionKey) {
    if (typeof PermissionRegistry !== 'undefined') {
      return PermissionRegistry.isSensitive(permissionKey);
    }
    return SENSITIVE_PERMISSIONS.has(_bridgePermKey(permissionKey));
  }

  /**
   * getSensitive() → string[]
   * Returns all sensitive permission keys.
   */
  function getSensitive() {
    return Array.from(SENSITIVE_PERMISSIONS);
  }

  // ─── 7F.5.6 — Custom Role Registration ───────────────────────────────────

  /**
   * addCustomRole(roleId, config)
   * Register a future/franchise role at runtime without modifying any other file.
   *
   * config shape:
   *   {
   *     permissions  : string[]   (own permissions at this role's level)
   *     inherit      : string     (optional — bootstrap from this role's resolved set)
   *     hierarchy    : number     (for override comparisons)
   *     isolated     : boolean    (true = no main-chain inheritance)
   *     runtimeTarget: string     (optional — 'counter'|'table'|'kitchen'|'services')
   *     label        : string     (optional — display label)
   *   }
   *
   * After calling addCustomRole(), call RolePermissionMap.reResolve() to apply.
   *
   * @param {string} roleId
   * @param {Object} config
   */
  function addCustomRole(roleId, config) {
    if (!roleId || !config) return;
    var r = roleId.toLowerCase().trim();
    CUSTOM_ROLE_MAP[r] = config;
    console.log('[RolePermissionMap 7F.5.6] Custom role registered:', r, '| config:', JSON.stringify(config));
    // Re-resolve immediately so the new role is available
    _resolved = _resolveAll();
    console.log('[RolePermissionMap 7F.5.6] Permissions re-resolved after custom role registration.');
  }

  /**
   * getCustomRoles() → string[]
   * Returns all registered custom role IDs.
   */
  function getCustomRoles() {
    return Object.keys(CUSTOM_ROLE_MAP);
  }

  // ─── 7F.5.8 — Stability Pass ─────────────────────────────────────────────

  /**
   * reResolve()
   * Force a full permission re-resolution.
   * Call after:
   *   - session restore (Electron restart)
   *   - cross-tab storage changes
   *   - operator/role switch
   *   - tf:role:invalidated event
   *
   * Also called automatically on the storage event and tf:role:invalidated.
   */
  function reResolve() {
    _resolved = _resolveAll();
    // Notify PermissionEngine to sync
    if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine._reResolve === 'function') {
      PermissionEngine._reResolve();
    }
    console.log('[RolePermissionMap 7F.5.8] Full permission re-resolution complete.');
  }

  // ─── 7F.5.7 — Runtime Compatibility Integration ───────────────────────────
  //
  // Integrate with existing systems without breaking them:
  //   • auth.js saveSession() → inject resolved permissions into tf_permissions
  //   • permission-engine.js  → feed resolved map on load
  //   • tf:role:invalidated   → trigger reResolve()
  //   • storage event         → trigger reResolve() on cross-tab role change

  /**
   * getPermissionsForSession(roleId) → object
   * Returns the resolved permission object shaped for auth.js / TF_ROLE_METADATA.permissions.
   * This is the object saved to tf_permissions in localStorage by saveSession().
   *
   * The returned object uses the LEGACY camelCase key format that auth.js, TF_AUTH.can(),
   * and TF_ROLE_CONTEXT.can() expect — so existing runtime pages continue to work.
   *
   * Additionally includes canonical snake_case keys for PermissionEngine.
   *
   * @param {string} roleId
   * @returns {Object}  { settlement: true, viewReports: true, settle_payment: true, … }
   */
  function getPermissionsForSession(roleId) {
    var resolved = resolveAsObject(roleId);

    // Also emit legacy camelCase keys expected by auth.js TF_ROLE_METADATA consumers
    var legacyMap = {
      settle_payment        : 'settlement',
      apply_discount        : 'discount',
      high_discount_override: 'discountOverride',
      refund                : 'refund',
      void_bill             : 'voidOrder',
      place_orders          : 'placeOrders',
      kitchen_actions       : 'viewKitchen',
      view_reports          : 'viewReports',
      view_intelligence     : 'viewIntelligence',
      manage_staff          : 'manageStaff',
      manage_settings       : 'manageSettings',
      manage_menu           : 'manageMenu',
      manage_platform       : 'managePlatform',
      view_platform         : 'viewPlatform',
    };

    var combined = {};
    // Write canonical keys
    for (var k in resolved) {
      combined[k] = true;
    }
    // Write legacy camelCase equivalents for backward compat
    for (var canonical in legacyMap) {
      if (resolved[canonical]) {
        combined[legacyMap[canonical]] = true;
      }
    }

    // Extra: handle auth.js-specific boolean flags
    combined.settlement        = !!resolved['settle_payment'];
    combined.discount          = !!resolved['apply_discount'];
    combined.discountOverride  = !!resolved['high_discount_override'];
    combined.voidOrder         = !!resolved['void_bill'];
    combined.placeOrders       = !!resolved['place_orders'];
    combined.viewKitchen       = !!resolved['kitchen_actions'];
    combined.viewReports       = !!resolved['view_reports'];
    combined.viewIntelligence  = !!resolved['view_intelligence'];
    combined.manageStaff       = !!resolved['manage_staff'];
    combined.manageSettings    = !!resolved['manage_settings'];
    combined.manageMenu        = !!resolved['manage_menu'];
    combined.managePlatform    = !!resolved['manage_platform'];
    combined.viewPlatform      = !!resolved['view_platform'];

    return combined;
  }

  // ─── 7F.5.8 — Stability: auto-reResolve on events ───────────────────────

  // Re-resolve on session role invalidation (e.g. logout, role switch)
  global.addEventListener('tf:role:invalidated', function () {
    _resolved = _resolveAll();
    console.log('[RolePermissionMap 7F.5.8] Re-resolved after tf:role:invalidated.');
  });

  // Re-resolve on cross-tab storage changes to role / token keys
  global.addEventListener('storage', function (e) {
    var watchKeys = ['role', 'tf_token', 'authToken', 'tf_user', 'tf_permissions'];
    if (watchKeys.indexOf(e.key) !== -1) {
      _resolved = _resolveAll();
      console.log('[RolePermissionMap 7F.5.8] Re-resolved after storage change:', e.key);
    }
  });

  // ─── Public API ───────────────────────────────────────────────────────────

  var RolePermissionMap = {
    // Resolution
    resolve              : resolve,
    resolveAsObject      : resolveAsObject,
    can                  : can,
    getPermissionsForSession : getPermissionsForSession,

    // Sensitive permission helpers (7F.5.5)
    isSensitive          : isSensitive,
    getSensitive         : getSensitive,

    // Inheritance inspection (7F.5.4)
    getInheritanceChain  : getInheritanceChain,

    // Custom role registration (7F.5.6)
    addCustomRole        : addCustomRole,
    getCustomRoles       : getCustomRoles,

    // Stability pass (7F.5.8)
    reResolve            : reResolve,

    // Constants
    ROLES                : ROLES,
    PERMISSIONS          : P,

    // Internal map (for debugging / testing — do not mutate directly)
    _resolved            : function () { return _resolved; },
    _customRoleMap       : CUSTOM_ROLE_MAP,
  };

  global.RolePermissionMap = RolePermissionMap;

  // ─── Init log ─────────────────────────────────────────────────────────────

  var _roleCount = Object.keys(_resolved).length;
  var _source    = (typeof TF_ROLE_PERMISSION_MAP !== 'undefined')
    ? 'permissions.js TF_ROLE_PERMISSION_MAP ✅'
    : 'inline fallback map ⚠️ (load permissions.js first)';

  console.log(
    '[RolePermissionMap] ✅ Phase 7F.5 — Role-Permission Mapping System loaded.\n'
    + '  Source: ' + _source + '\n'
    + '  Roles resolved: ' + _roleCount + '\n'
    + '  Resolved map:\n'
    + Object.keys(_resolved).map(function (r) {
        var keys = Object.keys(_resolved[r]);
        return '    ' + r + ' (' + _getHierarchy(r) + '): ['
          + (keys.length > 6 ? keys.slice(0,6).join(', ') + '… +' + (keys.length-6) + ' more' : keys.join(', '))
          + ']';
      }).join('\n')
    + '\n  Sensitive permissions: ' + Array.from(SENSITIVE_PERMISSIONS).join(', ')
    + '\n  Custom roles registered: ' + Object.keys(CUSTOM_ROLE_MAP).length
    + '\n  ✔ 7F.5.3 Runtime resolution: RolePermissionMap.resolve(roleId)'
    + '\n  ✔ 7F.5.4 Hierarchical inheritance: main chain + isolated branches'
    + '\n  ✔ 7F.5.5 Sensitive protection: isSensitive() / getSensitive()'
    + '\n  ✔ 7F.5.6 Future roles: addCustomRole() — metadata-driven, zero rewrites'
    + '\n  ✔ 7F.5.7 Backward compat: getPermissionsForSession() bridges auth.js keys'
    + '\n  ✔ 7F.5.8 Stability: auto-reResolve on tf:role:invalidated + storage events'
  );

}(window));