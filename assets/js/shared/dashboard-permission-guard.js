// ═══════════════════════════════════════════════════════════════════════════
//  shared/dashboard-permission-guard.js — TableFlow / NextGenAutomations POS
//  Phase 43.3 — Dashboard Permission Enforcement
//
//  WHAT THIS FILE IS:
//    The single enforcement layer for all permission-gated dashboard actions.
//    Wraps every action call site with a fast, unified can-check that:
//      1. Hides/disables the button in the rendered UI
//      2. Blocks the JS function body (console-triggered calls included)
//      3. Surfaces a consistent toast so the user understands why it failed
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a billing or settlement engine
//    ✗ Does not modify invoice numbers, payment logic, or order workflows
//    ✗ Does not replace backend middleware (server-side enforcement runs independently)
//
//  LOAD ORDER:
//    1. auth.js / session-manager.js
//    2. role-permission-map.js      (RolePermissionMap)
//    3. runtime-role-context.js     (TF_ROLE_CONTEXT)
//    4. permission-engine.js        (PermissionEngine — preferred checker)
//    5. dashboard-permission-guard.js  ← this file
//    6. dashboard.js                (consumes DashboardPermissionGuard)
//
//  PROTECTED DASHBOARD ACTIONS (Phase 43.3):
//    Action                 Permission key        Min hierarchy
//    ─────────────────────  ────────────────────  ─────────────
//    Reprint Bill           reprint_bill          70  (cashier+)
//    Edit Order             edit_order            90  (manager+)
//    Cancel Order           cancel_order          90  (manager+)
//    Mark Paid              settle_payment        70  (cashier+)
//    Print & Settle         settle_payment        70  (cashier+)
//    View Sensitive Data    view_sensitive_data   70  (cashier+)
//
//  PUBLIC API:
//    DashboardPermissionGuard.can(permission)          → boolean
//    DashboardPermissionGuard.guard(permission, fn)    → void  (blocks if denied)
//    DashboardPermissionGuard.applyToButtons()         → void  (hide/disable on render)
//    DashboardPermissionGuard.PERMISSIONS              → { KEY: 'snake_key', … }
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Permission key constants ─────────────────────────────────────────────
  // snake_case keys that align with RolePermissionMap / TF_PERMISSIONS.
  var PERMISSIONS = {
    REPRINT_BILL        : 'reprint_bill',
    EDIT_ORDER          : 'edit_order',
    CANCEL_ORDER        : 'cancel_order',
    SETTLE_PAYMENT      : 'settle_payment',
    VIEW_SENSITIVE_DATA : 'view_sensitive_data',
    // Phase 43.4 — Settlement workflow permissions
    MARK_PAID           : 'mark_paid',
    SPLIT_PAYMENT       : 'split_payment',
    CONFIRM_SETTLEMENT  : 'settle_payment',  // confirm action maps to settle_payment
  };

  // ─── Denial messages ──────────────────────────────────────────────────────
  var DENIAL_MESSAGES = {
    reprint_bill        : '🚫 You do not have permission to reprint bills.',
    edit_order          : '🚫 Manager or above required to edit orders.',
    cancel_order        : '🚫 Manager or above required to cancel orders.',
    settle_payment      : '🚫 You do not have permission to settle payments.',
    view_sensitive_data : '🚫 You do not have permission to view sensitive order details.',
    // Phase 43.4
    mark_paid           : '🚫 You do not have permission to mark orders as paid.',
    split_payment       : '🚫 Cashier or above required to process split payments.',
  };

  // ─── Button selector map ──────────────────────────────────────────────────
  // Maps permission keys to CSS selectors for rendered dashboard buttons.
  // Applied during applyToButtons() after each render cycle.
  var BUTTON_SELECTORS = {
    reprint_bill        : '.tbl-btn-bill[onclick*="reprintOrderFromDashboard"], .btn-reprint',
    edit_order          : '.tbl-btn-edit[onclick*="editOrder"], .btn-edit-order',
    cancel_order        : '.tbl-btn-cancel[onclick*="cancelOrder"], .btn-cancel[onclick*="cancelOrder"]',
    // Phase 43.4: settle_payment covers Print & Settle, Mark Paid entry points AND the confirm button
    settle_payment      : '.tbl-btn-print-settle[onclick*="openTakeawaySettleModal"], .btn-print-settle[onclick*="openTakeawaySettleModal"], .btn-paid[onclick*="markPaid"], .tbl-btn-paid[onclick*="markPaid"], #settle-confirm-btn, .btn-settle-confirm',
    view_sensitive_data : '.od-sensitive, [data-sensitive="true"]',
    // Phase 43.4 — granular settlement action buttons
    mark_paid           : '.btn-paid[onclick*="markPaid"], .tbl-btn-paid[onclick*="markPaid"], .btn-mark-paid',
    split_payment       : '.btn-split-settle[onclick*="openSplitSettleModal"], #split-settle-confirm-btn, .btn-split-confirm',
  };

  // ─── Core permission checker ──────────────────────────────────────────────
  /**
   * can(permission) → boolean
   *
   * Resolution order (matches runtime-route-guard.js 7F.4.3 pattern):
   *   1. PermissionEngine.can()        — preferred, canonical
   *   2. TF_ROLE_CONTEXT.can()         — auth.js context
   *   3. RolePermissionMap.can()       — fallback map
   *   4. false                         — fail closed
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
      // TF_ROLE_CONTEXT uses camelCase legacy keys in its permissions map.
      // Try direct first, then try camelCase bridge.
      var direct = ctx.can(permission);
      if (direct) return true;
      // Try via RolePermissionMap for snake_case keys
      if (typeof global.RolePermissionMap !== 'undefined' &&
          typeof global.RolePermissionMap.can === 'function') {
        var role = (typeof ctx.role === 'function') ? ctx.role() : '';
        return global.RolePermissionMap.can(role, permission);
      }
      return false;
    }

    // 3. RolePermissionMap direct
    if (typeof global.RolePermissionMap !== 'undefined' &&
        typeof global.RolePermissionMap.can === 'function') {
      var rawRole = localStorage.getItem('role') || '';
      return global.RolePermissionMap.can(rawRole, permission);
    }

    // 4. Fail closed
    console.warn('[DashboardPermissionGuard] ⚠️ No permission engine found — denying:', permission);
    return false;
  }

  // ─── Guard wrapper ────────────────────────────────────────────────────────
  /**
   * guard(permission, fn, args) → void
   *
   * Checks permission. If granted, calls fn(...args).
   * If denied, shows a toast and logs the block — fn is never called.
   *
   * This is the ONLY function dashboard action wrappers should call.
   * It blocks console-triggered calls identically to UI-triggered ones.
   *
   * @param {string}   permission   — PERMISSIONS constant value
   * @param {Function} fn           — the original action function
   * @param {Array}    [args]       — arguments to forward to fn
   */
  function guard(permission, fn, args) {
    if (can(permission)) {
      fn.apply(null, args || []);
    } else {
      var msg = DENIAL_MESSAGES[permission] || ('🚫 Permission denied: ' + permission);
      console.warn('[DashboardPermissionGuard] 🚫 BLOCKED action — permission:', permission,
        '| role:', _currentRole());
      if (typeof global.showToast === 'function') {
        global.showToast(msg, 'error');
      }
    }
  }

  // ─── UI enforcement — hide / disable buttons ──────────────────────────────
  /**
   * applyToButtons() → void
   *
   * Called after every render cycle (loadOrders, filterOrders, openOrderDrawer).
   * For each permission, finds matching buttons and either:
   *   - removes them from the DOM  (hidden mode — default)
   *   - disables + dims them       (disabled mode — for audit visibility)
   *
   * Currently uses hidden mode so unauthorized users see no affordance at all.
   */
  function applyToButtons() {
    var keys = Object.keys(BUTTON_SELECTORS);
    for (var i = 0; i < keys.length; i++) {
      var perm = keys[i];
      var selector = BUTTON_SELECTORS[perm];
      if (!selector) continue;

      var granted = can(perm);
      try {
        var btns = document.querySelectorAll(selector);
        for (var j = 0; j < btns.length; j++) {
          var btn = btns[j];
          if (!granted) {
            // Hide the button entirely — no affordance for unauthorized users
            btn.style.display = 'none';
            btn.setAttribute('data-perm-blocked', perm);
            btn.setAttribute('aria-hidden', 'true');
          } else {
            // Re-enable if it was previously blocked (e.g. after role change)
            if (btn.getAttribute('data-perm-blocked') === perm) {
              btn.style.display = '';
              btn.removeAttribute('data-perm-blocked');
              btn.removeAttribute('aria-hidden');
            }
          }
        }
      } catch (selErr) {
        console.warn('[DashboardPermissionGuard] Selector error for', perm, ':', selErr.message);
      }
    }
  }

  // ─── Sensitive field enforcement ─────────────────────────────────────────
  /**
   * applyToSensitiveFields() → void
   *
   * Masks phone numbers, customer names, and other PII in the order drawer
   * and order list when view_sensitive_data is not granted.
   */
  function applyToSensitiveFields() {
    var hasAccess = can(PERMISSIONS.VIEW_SENSITIVE_DATA);
    // Order drawer phone field
    var phoneEl = document.getElementById('od-phone');
    if (phoneEl) {
      if (!hasAccess) {
        if (!phoneEl.getAttribute('data-original')) {
          phoneEl.setAttribute('data-original', phoneEl.textContent);
        }
        phoneEl.textContent = '••••••••••';
        phoneEl.title = 'Insufficient permissions to view contact details';
      } else if (phoneEl.getAttribute('data-original')) {
        phoneEl.textContent = phoneEl.getAttribute('data-original');
        phoneEl.removeAttribute('data-original');
        phoneEl.title = '';
      }
    }
    // Any element tagged data-sensitive="true" by rendering code
    var sensitiveEls = document.querySelectorAll('[data-sensitive="true"]');
    for (var i = 0; i < sensitiveEls.length; i++) {
      var el = sensitiveEls[i];
      if (!hasAccess) {
        if (!el.getAttribute('data-original')) {
          el.setAttribute('data-original', el.textContent);
        }
        el.textContent = '••••••';
        el.classList.add('perm-masked');
      } else if (el.getAttribute('data-original')) {
        el.textContent = el.getAttribute('data-original');
        el.removeAttribute('data-original');
        el.classList.remove('perm-masked');
      }
    }
  }

  // ─── Full enforcement pass ────────────────────────────────────────────────
  /**
   * enforce() → void
   *
   * Runs all UI enforcement in one call. Dashboard calls this after every
   * render: loadOrders(), filterOrders(), openOrderDrawer().
   */
  function enforce() {
    applyToButtons();
    applyToSensitiveFields();
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────
  function _currentRole() {
    var ctx = global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.role === 'function') return ctx.role();
    return localStorage.getItem('role') || '(unknown)';
  }

  // ─── Global exposure ──────────────────────────────────────────────────────
  global.DashboardPermissionGuard = {
    can         : can,
    guard       : guard,
    enforce     : enforce,
    applyToButtons        : applyToButtons,
    applyToSensitiveFields: applyToSensitiveFields,
    PERMISSIONS : PERMISSIONS,
  };

  console.log(
    '[DashboardPermissionGuard 43.4] ✅ Loaded.',
    '| Role:', _currentRole(),
    '| reprint_bill:', can(PERMISSIONS.REPRINT_BILL),
    '| cancel_order:', can(PERMISSIONS.CANCEL_ORDER),
    '| settle_payment:', can(PERMISSIONS.SETTLE_PAYMENT),
    '| mark_paid:', can(PERMISSIONS.MARK_PAID),
    '| split_payment:', can(PERMISSIONS.SPLIT_PAYMENT),
    '| edit_order:', can(PERMISSIONS.EDIT_ORDER),
    '| view_sensitive_data:', can(PERMISSIONS.VIEW_SENSITIVE_DATA)
  );

}(window));