// ═══════════════════════════════════════════════════════════════════════════
//  shared/runtime-role-context.js — TableFlow / NextGenAutomations POS
//  Phase 7F.1B.5 — Runtime Role Context
//
//  WHAT THIS FILE IS:
//    A thin accessor module. Provides TF_ROLE_CONTEXT to any runtime page
//    (table, counter, kitchen, services) without requiring a full auth.js import.
//
//    When auth.js is loaded on the same page, this file simply re-exports the
//    already-created window.TF_ROLE_CONTEXT.  When auth.js is absent (e.g.
//    lightweight embedded pages), it builds a minimal read-only context from
//    localStorage so the runtime still works.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an auth layer  ✗ Does not perform logins  ✗ Does not modify sessions
//
//  LOAD ORDER:
//    1. auth.js           ← creates window.TF_ROLE_CONTEXT (preferred)
//    2. runtime-role-context.js  ← this file (ensures TF_ROLE_CONTEXT exists)
//    3. counter.js / table.js / kitchen.js / etc.
//
//  USAGE IN RUNTIME MODULES:
//    // Replace ALL hardcoded role checks with:
//    const ctx = window.TF_ROLE_CONTEXT;
//
//    if (ctx.can('settlement'))     { renderSettleButton(); }
//    if (ctx.can('discount'))       { renderDiscountSection(); }
//    if (ctx.can('viewKitchen'))    { initKDS(); }
//    if (ctx.can('placeOrders'))    { enableOrderFlow(); }
//    if (ctx.can('manageStaff'))    { showStaffTab(); }
//
//    console.log(ctx.role());          // 'cashier'
//    console.log(ctx.label());         // 'Cashier'
//    console.log(ctx.runtimeTarget()); // 'counter'
//    console.log(ctx.hierarchy());     // 70
//
//  ADDING FUTURE ROLES:
//    Edit auth.js → TF_ROLE_METADATA only. This file needs no changes.
//
//  PUBLIC API (same as window.TF_ROLE_CONTEXT from auth.js):
//    TF_ROLE_CONTEXT.role()            → string  'cashier' | 'waiter' | …
//    TF_ROLE_CONTEXT.label()           → string  'Cashier'
//    TF_ROLE_CONTEXT.runtimeTarget()   → string  'counter' | 'table' | 'kitchen' | …
//    TF_ROLE_CONTEXT.can(permission)   → boolean
//    TF_ROLE_CONTEXT.permissions()     → object  { settlement: true, … }
//    TF_ROLE_CONTEXT.hierarchy()       → number  70
//    TF_ROLE_CONTEXT.isLoggedIn()      → boolean
//    TF_ROLE_CONTEXT.restaurantId()    → string
//    TF_ROLE_CONTEXT.sessionId()       → string
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // If auth.js already created TF_ROLE_CONTEXT, nothing to do.
  if (global.TF_ROLE_CONTEXT) {
    console.log('[RuntimeRoleContext] TF_ROLE_CONTEXT already present (auth.js loaded). ✅');
    return;
  }

  // ─── Minimal fallback hierarchy ───────────────────────────────────────────
  var _HIERARCHY = {
    superadmin:     200,
    // ── 7F.3.1 — owner added to fallback hierarchy ────────────────────────
    owner:          100,
    platform_admin: 150,  // 7F.1G.2 — SaaS administrator (platform scope only)
    platform_staff: 120,  // 7F.1G.2 — SaaS support (platform scope only)
    admin:          100,
    restaurant:     100,
    manager:         90,
    cashier:         70,
    kitchen:         50,
    waiter:          40,
    staff:           40,
  };

  // ─── Minimal fallback metadata ────────────────────────────────────────────
  // Used only when auth.js is not on the page. Mirrors TF_ROLE_METADATA in auth.js.
  var _METADATA = {
    superadmin    : { label: 'Super Admin',       runtimeTarget: 'superadmin', permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true, managePlatform:true, viewPlatform:true  } },
    // 7F.1G.2 — Platform runtime roles: always land on superadmin panel, no POS permissions
    platform_admin: { label: 'Platform Admin',    runtimeTarget: 'superadmin', permissions: { viewReports:true,  manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false, refund:false, voidOrder:false, placeOrders:false, viewKitchen:false, manageMenu:false, viewIntelligence:false, managePlatform:true, viewPlatform:true  } },
    platform_staff: { label: 'Platform Staff',    runtimeTarget: 'superadmin', permissions: { viewReports:true,  manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false, refund:false, voidOrder:false, placeOrders:false, viewKitchen:false, manageMenu:false, viewIntelligence:false, managePlatform:false, viewPlatform:true  } },
    owner          : { label: 'Owner',            runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true  } },
    admin          : { label: 'Admin',             runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true  } },
    restaurant     : { label: 'Restaurant Owner',  runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true  } },
    manager        : { label: 'Manager',           runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:false, manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:false } },
    cashier        : { label: 'Cashier',           runtimeTarget: 'counter',    permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:true,  discount:true,  discountOverride:false,refund:false,voidOrder:false,placeOrders:true, viewKitchen:false,manageMenu:false,viewIntelligence:false } },
    kitchen        : { label: 'Kitchen',           runtimeTarget: 'kitchen',    permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false,refund:false,voidOrder:false,placeOrders:false,viewKitchen:true, manageMenu:false,viewIntelligence:false } },
    waiter         : { label: 'Waiter',            runtimeTarget: 'table',      permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false,refund:false,voidOrder:false,placeOrders:true, viewKitchen:false,manageMenu:false,viewIntelligence:false } },
    staff          : { label: 'Staff',             runtimeTarget: 'table',      permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false,refund:false,voidOrder:false,placeOrders:true, viewKitchen:false,manageMenu:false,viewIntelligence:false } },
  };

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function _norm(r) { return String(r || '').toLowerCase().trim(); }

  function _getRole() {
    var raw = localStorage.getItem('role') || '';
    if (!raw) {
      try {
        var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
        raw = (u && u.role) || '';
      } catch (_) {}
    }
    return _norm(raw);
  }

  function _getPerms(roleId) {
    // Try cached permissions first (written by auth.js saveSession)
    try {
      var cached = localStorage.getItem('tf_permissions');
      if (cached) return JSON.parse(cached);
    } catch (_) {}
    var meta = _METADATA[roleId] || _METADATA['staff'] || {};
    return meta.permissions || {};
  }

  function _getMeta(roleId) {
    return _METADATA[_norm(roleId || _getRole())] || null;
  }

  // ─── Build minimal fallback context ───────────────────────────────────────
  var _ctx = {
    role: function () { return _getRole(); },

    label: function () {
      var m = _getMeta();
      return (m && m.label) || _getRole();
    },

    runtimeTarget: function () {
      var m = _getMeta();
      return (m && m.runtimeTarget) || 'services';
    },

    can: function (permission) {
      return _getPerms(_getRole())[permission] === true;
    },

    permissions: function () {
      return _getPerms(_getRole());
    },

    hierarchy: function () {
      return _HIERARCHY[_getRole()] || 0;
    },

    isLoggedIn: function () {
      return !!(localStorage.getItem('tf_token') || localStorage.getItem('authToken'));
    },

    restaurantId: function () {
      try {
        var cached = localStorage.getItem('tf_restaurant_id');
        if (cached) return cached;
        var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
        return (u && (u.restaurant_id || u.restaurantId)) || '';
      } catch (_) { return ''; }
    },

    // 7F.1C.3 — restaurant name for fallback context
    restaurantName: function () {
      return localStorage.getItem('tf_restaurant_name') || '';
    },

    // 7F.1C.3 — full restaurant context object
    restaurantContext: function () {
      try {
        var raw = localStorage.getItem('tf_restaurant_ctx');
        if (raw) return JSON.parse(raw);
      } catch (_) {}
      var id   = this.restaurantId();
      var name = this.restaurantName();
      return id ? { id: id, name: name } : null;
    },

    // 7F.1C.4 — runtime restaurant scope validation (fallback)
    validateScope: function (restaurantId) {
      if (!restaurantId) return false;
      var role = _getRole();
      if (role === 'superadmin') return true;
      return this.restaurantId() === restaurantId;
    },

    sessionId: function () {
      return localStorage.getItem('tf_session_id') || '';
    },

    // 7F.1G.1 — Runtime scope accessor (fallback: derive from role)
    runtimeScope: function () {
      const stored = localStorage.getItem('tf_runtime_scope');
      if (stored === 'platform' || stored === 'restaurant') return stored;
      // Derive from role when not stored
      const PLATFORM = new Set(['superadmin', 'platform_admin', 'platform_staff']);
      return PLATFORM.has(_getRole()) ? 'platform' : 'restaurant';
    },

    // 7F.1G.2/7F.1G.3 — Scope predicates
    isPlatform: function () { return this.runtimeScope() === 'platform'; },
    isRestaurant: function () { return this.runtimeScope() === 'restaurant'; },

    /** 7F.1B.8 — stale-state invalidation hook */
    _invalidate: function () {
      console.log('[RuntimeRoleContext] ♻️  Role context invalidated.');
      if (typeof global.dispatchEvent === 'function') {
        global.dispatchEvent(new CustomEvent('tf:role:invalidated'));
        global.dispatchEvent(new CustomEvent('tf:route:logout'));
      }
    },
  };

  global.TF_ROLE_CONTEXT  = _ctx;
  global._TF_ROLE_CONTEXT = _ctx;

  console.log(
    '[RuntimeRoleContext 7F.1G] ✅ Fallback TF_ROLE_CONTEXT built (auth.js not present).',
    'Role:', _getRole() || '(none)',
    '| Scope:', _ctx.runtimeScope(),
    '| Restaurant:', _ctx.restaurantId() || '(none)',
    '| Runtime:', _ctx.runtimeTarget()
  );

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — RuntimeRoleContext Discount Runtime Sync
//  7F.DISCOUNT.1.6 — When fallback context is used, ensure discount runtime
//                    is synchronized with the resolved role.
// ═══════════════════════════════════════════════════════════════════════════

(function _patchRuntimeRoleContext() {
  'use strict';

  // Only applies if this file built the fallback TF_ROLE_CONTEXT
  // (i.e., auth.js was not present). If auth.js built it, no patch needed.
  var ctx = window.TF_ROLE_CONTEXT;
  if (!ctx) return;

  // Wrap _invalidate to also sync discount runtime
  var _origInvalidate = ctx._invalidate;
  ctx._invalidate = function () {
    _origInvalidate && _origInvalidate.call(ctx);
    setTimeout(function () {
      if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.resolve === 'function') {
        CurrentStaff.resolve(true);
      }
      if (typeof DiscountPermissions !== 'undefined' && typeof DiscountPermissions.reload === 'function') {
        DiscountPermissions.reload();
      }
    }, 0);
  };

  console.log('[RuntimeRoleContext 7F.DISCOUNT.1] ✅ Discount runtime sync on invalidation applied.');

}());