// ═══════════════════════════════════════════════════════════════════════════
//  shared/current-staff.js — NextGenAutomations POS
//  Phase 7F.3.3 — Runtime Operator Identity
//
//  WHAT THIS FILE IS:
//    The single source of truth for the currently logged-in operator's
//    identity at runtime. Reads from the active session (auth.js / localStorage)
//    and exposes a stable, null-safe operator object to every POS module.
//
//    Consumed by:
//      • operator-chip.js  — navbar identity chip
//      • activity-logger.js— audit log operator injection
//      • permission-engine.js — current-user permission resolution
//      • login.js          — post-login operator mapping
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an auth layer — does not perform logins or verify tokens
//    ✗ Not a permission engine — use PermissionEngine.can() for access checks
//    ✗ Does not write to localStorage — read-only view of the active session
//
//  LOAD ORDER:
//    1. auth.js                (creates TF_ROLE_CONTEXT, saveSession)
//    2. role-registry.js       (role metadata, RoleRegistry)
//    3. current-staff.js       ← this file
//    4. operator-chip.js / activity-logger.js / permission-engine.js
//
//  OPERATOR OBJECT SHAPE:
//    {
//      id         : string   — userId from the POS session
//      name       : string   — fullName or userId (display name)
//      role       : string   — normalized role id ('cashier', 'manager', …)
//      avatar     : string   — profile image URL or '' (future)
//      source     : string   — where the identity was resolved from
//      mapped     : boolean  — true when a StaffManager record was matched
//      restaurantId: string  — restaurant scope of the session
//    }
//
//  PUBLIC API:
//    CurrentStaff.get()           → operator object | null
//    CurrentStaff.resolve(force)  → operator object | null  (re-read from session)
//    CurrentStaff.isLoggedIn()    → boolean
//    CurrentStaff.onReady(fn)     → call fn when operator resolves; immediate if already ready
//    CurrentStaff.invalidate()    → clear cached operator (e.g. after role change)
//
//  STABILITY (Phase 7F.3.8):
//    • Listens for tf:role:invalidated to auto-refresh operator context
//    • Listens for storage events (cross-tab session changes)
//    • onReady callbacks are flushed once and never leak
//    • Returns null for guests / unauthenticated sessions — never throws
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Internal state ───────────────────────────────────────────────────────
  var _operator   = null;   // cached operator object
  var _ready      = false;  // true once first resolve completes
  var _callbacks  = [];     // onReady queue

  // ─── Safe localStorage reader ─────────────────────────────────────────────
  function _ls(key) {
    try { return localStorage.getItem(key) || ''; } catch (_) { return ''; }
  }
  function _lsJson(key) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (_) { return null; }
  }

  // ─── Normalize role ───────────────────────────────────────────────────────
  function _normRole(r) {
    if (typeof normalizeRole === 'function') return normalizeRole(r);
    return String(r || '').toLowerCase().trim();
  }

  // ─── Build operator from session ─────────────────────────────────────────
  function _buildFromSession() {
    // Prefer TF_ROLE_CONTEXT when auth.js is on the page
    var ctx = global.TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.isLoggedIn === 'function' && ctx.isLoggedIn()) {
      var role = ctx.role ? ctx.role() : '';
      if (!role) return null;

      // Try to get display name from tf_user
      var u     = _lsJson('tf_user');
      var name  = (u && (u.fullName || u.name || u.userId)) || _ls('tf_user_id') || role;
      var id    = (u && (u.userId || u.id))                 || _ls('tf_user_id') || '';

      // Try to match a StaffManager record for richer display data
      var mapped = false;
      if (typeof StaffManager !== 'undefined') {
        var staffRecord = StaffManager.getById(id);
        if (staffRecord) {
          name   = staffRecord.name || name;
          mapped = true;
        }
      }

      return {
        id          : id,
        name        : name,
        role        : _normRole(role),
        avatar      : (u && u.avatar) || '',
        source      : 'session',
        mapped      : mapped,
        restaurantId: ctx.restaurantId ? ctx.restaurantId() : (_ls('tf_restaurant_id') || ''),
      };
    }

    // Fallback: read raw localStorage (when auth.js is absent)
    var rawRole = _normRole(_ls('role') || ((_lsJson('tf_user') || {}).role || ''));
    var token   = _ls('tf_token') || _ls('authToken');
    if (!rawRole || !token) return null;

    var u2    = _lsJson('tf_user');
    var name2 = (u2 && (u2.fullName || u2.name || u2.userId)) || _ls('tf_user_id') || rawRole;
    var id2   = (u2 && (u2.userId || u2.id))                  || _ls('tf_user_id') || '';

    return {
      id          : id2,
      name        : name2,
      role        : rawRole,
      avatar      : (u2 && u2.avatar) || '',
      source      : 'localStorage',
      mapped      : false,
      restaurantId: _ls('tf_restaurant_id'),
    };
  }

  // ─── Mark ready and flush callbacks ──────────────────────────────────────
  function _markReady() {
    _ready = true;
    var cbs = _callbacks.slice();
    _callbacks = [];
    cbs.forEach(function (fn) { try { fn(_operator); } catch (e) {} });
  }

  // ─── Public: resolve ─────────────────────────────────────────────────────

  /**
   * resolve(force)
   * Re-reads the operator from the active session.
   * force=true always re-reads; false uses cached value when ready.
   * Returns the operator object or null.
   */
  function resolve(force) {
    if (!force && _ready && _operator !== undefined) {
      return _operator;
    }
    _operator = _buildFromSession();
    _markReady();
    if (_operator) {
      console.log(
        '[CurrentStaff] ✅ Operator resolved — ' + _operator.name
        + ' (' + _operator.role + ')'
        + ' | mapped=' + _operator.mapped
        + ' | source=' + _operator.source
      );
    } else {
      console.log('[CurrentStaff] No active session — operator=null.');
    }
    return _operator;
  }

  /**
   * get()
   * Returns the currently cached operator object, or null if not logged in.
   * Safe to call at any time — never throws.
   */
  function get() {
    return _operator;
  }

  /**
   * isLoggedIn()
   * True when an operator has been resolved from an active session.
   */
  function isLoggedIn() {
    return !!_operator;
  }

  /**
   * onReady(fn)
   * Calls fn(operator) immediately if already resolved; otherwise queues it.
   * fn may receive null when the session is unauthenticated.
   */
  function onReady(fn) {
    if (_ready) { try { fn(_operator); } catch (e) {} }
    else         { _callbacks.push(fn); }
  }

  /**
   * invalidate()
   * 7F.3.8 — Clears the cached operator so the next get()/resolve() re-reads
   * from the session. Call after logout, role change, or session restoration.
   */
  function invalidate() {
    _operator = null;
    _ready    = false;
    console.log('[CurrentStaff] ♻️  Operator cache invalidated.');
  }

  // ─── 7F.3.8 — Stability hooks ─────────────────────────────────────────────

  // Re-resolve when auth.js signals a role change
  global.addEventListener('tf:role:invalidated', function () {
    console.log('[CurrentStaff] tf:role:invalidated — re-resolving operator.');
    invalidate();
    resolve(true);
  });

  // Re-resolve on cross-tab session changes (login / logout / role update)
  global.addEventListener('storage', function (e) {
    var watchKeys = ['tf_token', 'authToken', 'role', 'tf_user', 'tf_role'];
    if (watchKeys.indexOf(e.key) !== -1) {
      console.log('[CurrentStaff] Storage change detected (' + e.key + ') — re-resolving.');
      invalidate();
      resolve(true);
      if (typeof OperatorChip !== 'undefined') {
        OperatorChip.render();
      }
    }
  });

  // ─── Auto-resolve on DOMContentLoaded ────────────────────────────────────
  function _init() {
    resolve(true);
    // Notify OperatorChip if it's waiting
    if (typeof OperatorChip !== 'undefined') {
      OperatorChip.render();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    _init();
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.CurrentStaff = {
    get       : get,
    resolve   : resolve,
    isLoggedIn: isLoggedIn,
    onReady   : onReady,
    invalidate: invalidate,
  };

  console.log('[CurrentStaff] ✅ Phase 7F.3.3 — Runtime Operator Identity module loaded.');

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — Current Staff Runtime Stabilization
//  7F.DISCOUNT.1.6 — Add getRole() for PermissionEngine compatibility
//                    Add refreshDiscountRuntime() for session sync
// ═══════════════════════════════════════════════════════════════════════════

(function _patchCurrentStaff() {
  'use strict';

  var CS = window.CurrentStaff;
  if (!CS) {
    console.warn('[CurrentStaff 7F.DISCOUNT.1] Not found — patch aborted.');
    return;
  }

  // ── 7F.DISCOUNT.1.6 — Add getRole() convenience method ──────────────────
  // PermissionEngine._getCurrentRole() checks for CurrentStaff.getRole().
  // current-staff.js only had get(). Bridge the gap.
  CS.getRole = function () {
    var op = CS.get();
    return (op && op.role) ? op.role : '';
  };

  // ── 7F.DISCOUNT.1.6 — refreshDiscountRuntime() ───────────────────────────
  // Called after login / role-switch to sync the discount engine with the
  // newly resolved operator role — prevents wrong-role discount behavior.
  CS.refreshDiscountRuntime = function () {
    var op = CS.get();
    if (!op) { CS.resolve(true); op = CS.get(); }
    if (!op) return;

    // Sync PermissionEngine
    if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine._reResolve === 'function') {
      PermissionEngine._reResolve();
    }

    // Sync UIVisibility
    if (typeof UIVisibility !== 'undefined' && typeof UIVisibility.setRole === 'function') {
      UIVisibility.setRole(op.role);
    }

    // Reload DiscountPermissions config (in case settings changed)
    if (typeof DiscountPermissions !== 'undefined' && typeof DiscountPermissions.reload === 'function') {
      DiscountPermissions.reload();
    }

    console.log('[CurrentStaff 7F.DISCOUNT.1.6] Discount runtime synced for role:', op.role);
  };

  // ── 7F.DISCOUNT.1.6 — Auto-sync discount runtime on operator resolution ──
  var _originalMarkReady = CS.onReady;
  CS.onReady(function (operator) {
    if (operator) {
      // Defer slightly so all dependent modules are initialized
      setTimeout(function () {
        if (typeof CS.refreshDiscountRuntime === 'function') {
          CS.refreshDiscountRuntime();
        }
      }, 0);
    }
  });

  console.log('[CurrentStaff 7F.DISCOUNT.1] ✅ getRole() + refreshDiscountRuntime() added.');

}());