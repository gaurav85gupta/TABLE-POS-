// ═══════════════════════════════════════════════════════════════════════════
//  shared/ui-visibility.js — NextGenAutomations POS
//  Phase 7F.3.2.4 — Role-Based UI Visibility Engine
//  Phase 7F.3.2.5 — Hierarchy sourced from RolePriority
//  Phase 7F.4.5   — Permission-Driven Runtime Feature Visibility
//
//  WHAT THIS FILE IS:
//    A soft UI visibility layer. Controls which interface sections, buttons,
//    and panels are shown, hidden, or disabled based on the active staff role.
//    Phase 7F.4.5 upgrades: when PermissionEngine is linked, visibility checks
//    delegate to PermissionEngine.canRole() for consistency with enforcement.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a security layer
//    ✗ Not a permission enforcement system
//    ✗ Does not block API calls or backend actions
//    ✗ Does not modify auth or login flow
//    A hidden button is NOT security. Real enforcement is in PermissionEngine.
//
//  LOAD ORDER (Phase 7F.4):
//    1. permissions.js     (TF_PERMISSIONS — optional but recommended)
//    2. role-registry.js   (role metadata, icons, colors)
//    3. role-priority.js   (hierarchy comparisons — RolePriority)
//    4. permission-engine.js (PermissionEngine — setPermissionEngine links them)
//    5. ui-visibility.js   ← this file
//    6. settings.js / counter.js / etc.
//
//  HOW IT WORKS (7F.4.5 upgraded):
//    1. FEATURE_MAP defines which roles OR permission keys can see each feature.
//    2. When PermissionEngine is linked (via setPermissionEngine):
//       → UIVisibility.can(roleId, feature) delegates to PermissionEngine.canRole()
//         using the feature's permissionKey (if defined).
//    3. When PermissionEngine is absent: falls back to hierarchy-based check.
//    4. UIVisibility.applyToPage(roleId) scans DOM for [data-feature] attrs.
//
//  DATA ATTRIBUTES (HTML):
//    data-feature="settlement"       → element hidden if role can't see it
//    data-feature-mode="disable"     → element disabled instead of hidden
//    data-feature-mode="collapse"    → element collapses (height:0, overflow:hidden)
//    data-feature-min-hierarchy="90" → shorthand: visible only if hierarchy ≥ N
//    data-permission="settle_payment"→ 7F.4.5: direct permission key override
//
//  PUBLIC API:
//    UIVisibility.can(roleId, feature)       → boolean
//    UIVisibility.canPermission(roleId, perm) → boolean  (7F.4.5 — direct perm check)
//    UIVisibility.setRole(roleId)            → applies visibility to current page
//    UIVisibility.applyToPage(roleId)        → scan DOM and apply
//    UIVisibility.applyToElement(el, roleId) → apply to a single element subtree
//    UIVisibility.getRoleId()                → currently active role id
//    UIVisibility.getFeatures()              → copy of FEATURE_MAP
//    UIVisibility.MODES                      → { HIDE, DISABLE, COLLAPSE }
//    UIVisibility.setPermissionEngine(engine)→ link PermissionEngine (7F.4.5)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Visibility Modes ─────────────────────────────────────────────────────
  var MODES = {
    HIDE    : 'hide',      // display:none  (default)
    DISABLE : 'disable',   // disabled attr + aria-disabled + opacity
    COLLAPSE: 'collapse'   // height:0 + overflow:hidden + pointer-events:none
  };

  // ─── Hierarchy Fallback ───────────────────────────────────────────────────
  // Used only if RoleRegistry is not loaded on the page.
  var HIERARCHY_FALLBACK = {
    admin  : 100,
    manager:  90,
    cashier:  70,
    kitchen:  50,
    waiter :  40
  };

  // ─── 7F.4.5 — Feature Map (with permission key links) ────────────────────
  //
  // Each key is a feature ID used in data-feature="…" HTML attributes.
  // Value has:
  //   roles         : array of role IDs that CAN see this feature (hierarchy-based)
  //   permissionKey : canonical TF_PERMISSIONS key for PermissionEngine delegation
  //   description   : documentation
  //
  // When PermissionEngine is linked, the permissionKey is used for the check.
  // When absent, the roles array + hierarchy comparison is used (fallback).
  //
  // Hierarchy inheritance: if a role with hierarchy 90 (manager) is listed,
  // all roles with hierarchy > 90 (admin) also see it automatically.
  //
  // ─── Current Feature Registry (7F.4.5 upgraded) ──────────────────────────
  var FEATURE_MAP = {

    // ── System / Settings ──────────────────────────────────────────────────
    settings        : { roles: ['admin', 'manager'],            permissionKey: 'access_settings',     description: 'Access to Settings page'             },
    settingsStaff   : { roles: ['admin'],                       permissionKey: 'manage_staff',         description: 'Staff management section'            },
    settingsBilling : { roles: ['admin', 'manager'],            permissionKey: 'manage_settings',      description: 'Billing settings section'            },
    settingsBranding: { roles: ['admin'],                       permissionKey: 'manage_settings',      description: 'Branding / logo section'             },
    settingsTables  : { roles: ['admin', 'manager'],            permissionKey: 'manage_tables',        description: 'Table configuration section'         },

    // ── Reports / Dashboard ────────────────────────────────────────────────
    reports         : { roles: ['admin', 'manager'],            permissionKey: 'view_reports',         description: 'View reports and analytics'          },
    intelligence    : { roles: ['admin'],                       permissionKey: 'view_intelligence',    description: 'Intelligence analytics panel'        },
    dailySummary    : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'view_reports',         description: 'Daily sales summary'                 },

    // ── Settlement / Billing ───────────────────────────────────────────────
    settlement      : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'settle_payment',       description: 'Settle and close bills'              },
    discount        : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'apply_discount',       description: 'Apply discounts to orders'           },
    discountOverride: { roles: ['admin', 'manager'],            permissionKey: 'high_discount_override',description: 'Override discount limits (PIN gate)' },
    refund          : { roles: ['admin', 'manager'],            permissionKey: 'refund',               description: 'Issue refunds'                       },
    voidOrder       : { roles: ['admin', 'manager'],            permissionKey: 'void_bill',            description: 'Void/cancel orders'                  },
    reopenBill      : { roles: ['admin', 'manager'],            permissionKey: 'reopen_bill',          description: 'Reopen a settled bill'               },
    printBill       : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'print_bill',           description: 'Print bill / receipt'                },

    // ── Table Management ───────────────────────────────────────────────────
    tableManage     : { roles: ['admin', 'manager'],            permissionKey: 'manage_tables',        description: 'Add/edit/delete tables'              },
    tableTransfer   : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'transfer_table',       description: 'Transfer orders between tables'      },
    tableMerge      : { roles: ['admin', 'manager'],            permissionKey: 'merge_table',          description: 'Merge tables'                        },
    tableView       : { roles: ['admin', 'manager', 'cashier', 'waiter', 'kitchen'], permissionKey: 'table_access', description: 'View table layout' },

    // ── Kitchen ────────────────────────────────────────────────────────────
    kitchenPanel    : { roles: ['admin', 'manager', 'kitchen'], permissionKey: 'kitchen_actions',      description: 'Kitchen display system (KDS)'        },
    kotActions      : { roles: ['admin', 'manager', 'kitchen', 'cashier', 'waiter'], permissionKey: 'print_kot', description: 'Send/view KOTs' },

    // ── Counter / Orders ───────────────────────────────────────────────────
    counterOrder    : { roles: ['admin', 'manager', 'cashier', 'waiter'], permissionKey: 'place_orders', description: 'Place and manage orders' },
    editOrder       : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'edit_order',           description: 'Edit items in placed orders'         },
    deleteOrderItem : { roles: ['admin', 'manager'],            permissionKey: 'delete_order_item',    description: 'Delete items from placed orders'     },
    cancelOrder     : { roles: ['admin', 'manager'],            permissionKey: 'cancel_order',         description: 'Cancel an entire order'              },

    // ── Staff ──────────────────────────────────────────────────────────────
    staffManage     : { roles: ['admin'],                       permissionKey: 'manage_staff',         description: 'Add/edit/delete staff members'       },
    staffView       : { roles: ['admin', 'manager'],            permissionKey: 'manage_staff',         description: 'View staff list'                     },

    // ── Menu ───────────────────────────────────────────────────────────────
    menuManage      : { roles: ['admin', 'manager'],            permissionKey: 'manage_menu',          description: 'Add/edit/delete menu items'           },
  };

  // ─── Internal State ───────────────────────────────────────────────────────
  var _currentRoleId = '';

  // ─── Hierarchy resolution ─────────────────────────────────────────────────
  // Priority: RolePriority (Phase 7F.3.2.5) → RoleRegistry → fallback map.
  function _getHierarchy(roleId) {
    if (typeof RolePriority !== 'undefined') {
      return RolePriority.getPriority(roleId);
    }
    if (typeof RoleRegistry !== 'undefined') {
      return RoleRegistry.getRoleHierarchy(roleId);
    }
    return HIERARCHY_FALLBACK[roleId] || 0;
  }

  // ─── Core visibility check ────────────────────────────────────────────────

  /**
   * can(roleId, feature) → boolean
   *
   * 7F.4.5 — When PermissionEngine is linked AND the feature has a permissionKey,
   * delegates to PermissionEngine.canRole(roleId, permissionKey) for a consistent
   * single source of truth.
   *
   * Falls back to hierarchy-based check when PermissionEngine is absent.
   *
   * Unknown feature → false (safe default: hide unknown features).
   * Unknown role    → false (minimal visibility for unknown roles).
   * Empty roleId    → false.
   *
   * @param {string} roleId
   * @param {string} feature
   * @returns {boolean}
   */
  function can(roleId, feature) {
    if (!roleId || !feature) return false;

    var def = FEATURE_MAP[feature];
    if (!def) {
      console.warn('[UIVisibility] Unknown feature: "' + feature + '"');
      return false;
    }

    // 7F.4.5 — Delegate to PermissionEngine when linked and permissionKey exists
    if (_permissionEngine && def.permissionKey) {
      var result = _permissionEngine.canRole(roleId, def.permissionKey);
      console.log(
        '[UIVisibility 7F.4.5] role=' + roleId + ' feature=' + feature
        + ' permKey=' + def.permissionKey
        + ' → ' + (result ? '✅ VISIBLE (PermissionEngine)' : '🚫 HIDDEN (PermissionEngine)')
      );
      return result;
    }

    // Fallback: hierarchy-based check using roles array
    var roleHierarchy = _getHierarchy(roleId);

    // Find the minimum hierarchy required to access this feature
    // (= the lowest hierarchy among the listed allowed roles)
    var minRequired = Infinity;
    var allowedRoles = def.roles || [];
    for (var i = 0; i < allowedRoles.length; i++) {
      var h = _getHierarchy(allowedRoles[i]);
      if (h < minRequired) minRequired = h;
    }

    var result = roleHierarchy >= minRequired;

    console.log(
      '[UIVisibility ROLE CHECK] role=' + roleId + ' (' + roleHierarchy + ')'
      + ' feature=' + feature
      + ' minHierarchy=' + minRequired
      + ' → ' + (result ? '✅ VISIBLE' : '🚫 HIDDEN')
    );

    return result;
  }

  /**
   * canPermission(roleId, permissionKey) → boolean
   * 7F.4.5 — Direct permission check bypassing the feature map.
   * Use when you have a TF_PERMISSIONS key and want visibility gating.
   *
   * @param {string} roleId
   * @param {string} permissionKey
   * @returns {boolean}
   */
  function canPermission(roleId, permissionKey) {
    if (!roleId || !permissionKey) return false;
    if (_permissionEngine) {
      return _permissionEngine.canRole(roleId, permissionKey);
    }
    // No engine: unknown — default visible for safe degradation
    console.warn('[UIVisibility] canPermission called without PermissionEngine — returning false (safe).');
    return false;
  }

  // ─── Apply visibility to a single element ─────────────────────────────────

  /**
   * applyToElement(el, roleId)
   * Reads data-feature, data-permission, and data-feature-mode from el.
   * Applies visibility based on feature map or direct permission key.
   *
   * 7F.4.5 — data-permission="settle_payment" takes priority over data-feature.
   *
   * @param {Element} el
   * @param {string}  roleId
   */
  function applyToElement(el, roleId) {
    var directPerm = el.getAttribute('data-permission');  // 7F.4.5
    var feature    = el.getAttribute('data-feature');
    var minH       = el.getAttribute('data-feature-min-hierarchy');
    var mode       = (el.getAttribute('data-feature-mode') || MODES.HIDE).toLowerCase();

    var visible = true;

    if (directPerm) {
      // 7F.4.5 — Direct permission key: delegate to PermissionEngine
      visible = canPermission(roleId, directPerm);
    } else if (feature) {
      visible = can(roleId, feature);
    } else if (minH !== null) {
      visible = _getHierarchy(roleId) >= parseInt(minH, 10);
    }

    _applyMode(el, visible, mode);
  }

  function _applyMode(el, visible, mode) {
    if (visible) {
      // Restore visibility
      el.removeAttribute('data-uv-hidden');
      if (mode === MODES.DISABLE) {
        el.removeAttribute('disabled');
        el.removeAttribute('aria-disabled');
        el.style.opacity  = '';
        el.style.cursor   = '';
        el.style.pointerEvents = '';
      } else if (mode === MODES.COLLAPSE) {
        el.style.maxHeight     = '';
        el.style.overflow      = '';
        el.style.pointerEvents = '';
        el.style.opacity       = '';
      } else {
        // HIDE
        el.style.display = '';
      }
      console.log('[UIVisibility FEATURE ENABLED] mode=' + mode + ' el=' + (el.id || el.className.split(' ')[0] || el.tagName));
    } else {
      // Apply hidden state
      el.setAttribute('data-uv-hidden', '1');
      if (mode === MODES.DISABLE) {
        el.setAttribute('disabled', '');
        el.setAttribute('aria-disabled', 'true');
        el.style.opacity       = '0.35';
        el.style.cursor        = 'not-allowed';
        el.style.pointerEvents = 'none';
      } else if (mode === MODES.COLLAPSE) {
        el.style.maxHeight     = '0';
        el.style.overflow      = 'hidden';
        el.style.pointerEvents = 'none';
        el.style.opacity       = '0';
      } else {
        // HIDE (default)
        el.style.display = 'none';
      }
      console.log('[UIVisibility FEATURE HIDDEN] mode=' + mode + ' el=' + (el.id || el.className.split(' ')[0] || el.tagName));
    }
  }

  // ─── Apply visibility to the whole page ───────────────────────────────────

  /**
   * applyToPage(roleId)
   * Scans the DOM for all [data-feature] and [data-feature-min-hierarchy]
   * elements and applies visibility. Safe to call multiple times.
   *
   * @param {string} roleId
   */
  function applyToPage(roleId) {
    if (!roleId) {
      console.warn('[UIVisibility] applyToPage called with empty roleId — skipping.');
      return;
    }

    console.log('[UIVisibility] Applying visibility for role: ' + roleId);

    var elements = document.querySelectorAll('[data-feature], [data-feature-min-hierarchy]');
    console.log('[UIVisibility] Found ' + elements.length + ' controlled elements.');

    for (var i = 0; i < elements.length; i++) {
      applyToElement(elements[i], roleId);
    }
  }

  // ─── Set active role + apply ───────────────────────────────────────────────

  /**
   * setRole(roleId)
   * Update the active role and immediately re-apply visibility to the page.
   * Use this for live role switching.
   *
   * @param {string} roleId
   */
  function setRole(roleId) {
    _currentRoleId = roleId || '';
    applyToPage(_currentRoleId);
  }

  /** Returns the currently active role ID. */
  function getRoleId() {
    return _currentRoleId;
  }

  /** Returns a shallow copy of the FEATURE_MAP for inspection/debugging. */
  function getFeatures() {
    var copy = {};
    for (var k in FEATURE_MAP) {
      if (Object.prototype.hasOwnProperty.call(FEATURE_MAP, k)) {
        copy[k] = {
          roles      : FEATURE_MAP[k].roles.slice(),
          description: FEATURE_MAP[k].description
        };
      }
    }
    return copy;
  }

  // ─── 7F.1D.3 — Permission Engine integration ─────────────────────────────
  //
  // PermissionEngine calls this after load so UIVisibility can delegate
  // enforcement decisions to the engine without coupling the two modules.

  var _permissionEngine = null;

  function setPermissionEngine(engine) {
    _permissionEngine = engine;
    console.log('[UIVisibility] PermissionEngine linked (7F.1D.3).');
    // Re-apply with fresh permission context if a role is already set
    if (_currentRoleId) applyToPage(_currentRoleId);
  }

  // ─── 7F.1D.2 — Route-Guard reapply hook ──────────────────────────────────
  //
  // When RuntimeRouteGuard updates the active role or the session changes,
  // UIVisibility re-scans the page automatically.

  global.addEventListener('tf:role:invalidated', function () {
    var newRole = (typeof getRole === 'function')
      ? (getRole() || '').toLowerCase().trim()
      : localStorage.getItem('role') || '';
    if (newRole && newRole !== _currentRoleId) {
      console.log('[UIVisibility] Role changed after invalidation — reapplying for:', newRole);
      setRole(newRole);
    }
  });

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.UIVisibility = {
    // Core check
    can               : can,
    // 7F.4.5 — Direct permission key check
    canPermission     : canPermission,
    // Apply to DOM
    setRole           : setRole,
    applyToPage       : applyToPage,
    applyToElement    : applyToElement,
    // Introspection
    getRoleId         : getRoleId,
    getFeatures       : getFeatures,
    // 7F.4.5 — PermissionEngine integration
    setPermissionEngine: setPermissionEngine,
    // Constants
    MODES             : MODES
  };

  console.log(
    '[UIVisibility] ✅ Phase 7F.3.2.4/7F.3.2.5/7F.4.5 — UI Visibility Engine loaded. '
    + Object.keys(FEATURE_MAP).length + ' features registered. '
    + 'Hierarchy source: '
    + (typeof RolePriority  !== 'undefined' ? 'RolePriority ✅'  :
       typeof RoleRegistry  !== 'undefined' ? 'RoleRegistry ⚠️'  : 'fallback map ⚠️')
    + '. PermissionEngine: '
    + (_permissionEngine ? 'linked ✅' : 'not yet linked (call setPermissionEngine)')
    + '. Call UIVisibility.setRole(roleId) to apply.'
  );

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — UIVisibility Discount Settings Runtime Sync
//  7F.DISCOUNT.1.2 — Settings must immediately affect runtime UI:
//    • "Enable Discounts" OFF → discount button hidden + shortcut disabled
//    • "Bill-Level Discount" OFF → bill discount hidden
//    • role permission OFF → discount UI hidden for that role
// ═══════════════════════════════════════════════════════════════════════════

(function _patchUIVisibility() {
  'use strict';

  var UV = window.UIVisibility;
  if (!UV) {
    console.warn('[UIVisibility 7F.DISCOUNT.1] Not found — patch aborted.');
    return;
  }

  // ── 7F.DISCOUNT.1.2 — Wrap can() to layer settings runtime config ─────────
  var _originalCan = UV.can;
  UV.can = function (roleId, feature) {
    var baseResult = _originalCan.call(UV, roleId, feature);
    if (!baseResult) return false; // already denied by role

    // Apply settings runtime gates for discount features
    var rt = window._DP_RUNTIME_CONFIG || {};

    if (feature === 'discount' || feature === 'discountOverride') {
      if (rt.systemEnabled === false) return false;
    }
    if (feature === 'discount') {
      // Hide if both item and bill discounts are off
      if (rt.allowItemDiscount === false && rt.allowBillDiscount === false) return false;
    }

    return true;
  };

  // ── 7F.DISCOUNT.1.2 — Re-apply page visibility on settings change ─────────
  function _reApplyAfterSettingsChange() {
    var role = UV.getRoleId();
    if (role) {
      setTimeout(function () { UV.applyToPage(role); }, 50); // let reload() finish first
    }
  }

  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      _reApplyAfterSettingsChange();
    }
  });

  if (typeof eventBus !== 'undefined' && typeof eventBus.on === 'function') {
    eventBus.on('DISCOUNT_RULES_UPDATED', _reApplyAfterSettingsChange);
  }

  console.log('[UIVisibility 7F.DISCOUNT.1] ✅ Settings-driven discount visibility applied.');

}());