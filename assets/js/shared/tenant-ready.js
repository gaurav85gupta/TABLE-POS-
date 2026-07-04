// ═══════════════════════════════════════════════════════════════════════════
//  shared/tenant-ready.js — Phase 36.2
//  Restaurant Context Ready Utility
//
//  PROBLEM THIS SOLVES:
//    invoice-lifecycle-manager, billing-config-manager, invoice-ledger-manager
//    all load before auth.js has written tf_restaurant_id to localStorage.
//    The old version only polled for tf_restaurant_id — but getRestaurantId()
//    in auth.js ALSO reads from the tf_user object (restaurant_id / restaurantId
//    field on the user JSON). tf_user is written BEFORE tf_restaurant_id during
//    saveSession(), so we must check both sources.
//
//  FIX (Phase 36.2):
//    _getStoredRid() now mirrors getRestaurantId() exactly:
//      1. tf_restaurant_id  (written by setRestaurantContext)
//      2. tf_user.restaurant_id / tf_user.restaurantId  (written by saveSession)
//    This means _tfWhenRestaurantReady fires as soon as EITHER key is present,
//    which is always synchronous on a returning session (keys are already there).
//
//  LOAD ORDER:
//    1. shared/auth.js
//    2. shared/tenant-ready.js   ← this file (immediately after auth.js)
//    3. shared/billing-config-manager.js
//    4. shared/invoice-lifecycle-manager.js
//    5. shared/invoice-ledger-manager.js
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  var TF_RID_KEY  = 'tf_restaurant_id';
  var TF_USER_KEY = 'tf_user';

  var _fired     = false;
  var _callbacks = [];
  var _timer     = null;

  // ── Mirrors getRestaurantId() from auth.js exactly ──────────────────────
  // Checks tf_restaurant_id first, then falls back to the restaurant_id /
  // restaurantId field inside the tf_user JSON object.
  function _getStoredRid() {
    try {
      var direct = localStorage.getItem(TF_RID_KEY);
      if (direct) return direct;

      var raw = localStorage.getItem(TF_USER_KEY);
      if (raw) {
        var u = JSON.parse(raw);
        if (u && (u.restaurant_id || u.restaurantId)) {
          return u.restaurant_id || u.restaurantId;
        }
      }
    } catch (e) {}
    return '';
  }

  function _dispatch(rid) {
    if (_fired) return;
    _fired = true;
    if (_timer) { clearInterval(_timer); _timer = null; }
    console.log('[TenantReady] ✅ Phase 36.2 — Restaurant context ready — rid:', rid);
    for (var i = 0; i < _callbacks.length; i++) {
      try { _callbacks[i](rid); } catch (e) {
        console.warn('[TenantReady] callback error', e);
      }
    }
    _callbacks = [];
  }

  function _tfWhenRestaurantReady(cb) {
    if (typeof cb !== 'function') return;

    // Check immediately — on a returning session the keys are already present
    var rid = _getStoredRid();
    if (rid) {
      // Fire after current call stack so module init order is stable
      setTimeout(function () { cb(rid); }, 0);
      return;
    }

    _callbacks.push(cb);
    if (_callbacks.length > 1) return;  // polling already started

    // Poll every 50ms — faster than before since tf_user arrives very quickly
    var attempts = 0;
    _timer = setInterval(function () {
      attempts++;
      var r = _getStoredRid();
      if (r) {
        _dispatch(r);
      } else if (attempts >= 200) {   // 10s max (200 × 50ms)
        console.warn('[TenantReady] ⚠️ restaurantId not found after 10s — DEFAULT fallback.');
        _dispatch('DEFAULT');
      }
    }, 50);

    // Also respond instantly to storage events (cross-tab login / session restore)
    try {
      window.addEventListener('storage', function onStorage(evt) {
        if ((evt.key === TF_RID_KEY || evt.key === TF_USER_KEY) && evt.newValue) {
          var r2 = _getStoredRid();
          if (r2) {
            window.removeEventListener('storage', onStorage);
            _dispatch(r2);
          }
        }
      });
    } catch (e) {}
  }

  // Call this on logout / restaurant switch so next login gets a fresh dispatch
  function _tfResetTenantReady() {
    _fired     = false;
    _callbacks = [];
    if (_timer) { clearInterval(_timer); _timer = null; }
    console.log('[TenantReady] Reset — ready for next tenant context.');
  }

  global._tfWhenRestaurantReady = _tfWhenRestaurantReady;
  global._tfResetTenantReady    = _tfResetTenantReady;

  // ── Auto-fire if restaurantId is already present at script-load time ─────
  // This covers pages where auth.js has already run and the session is live.
  (function () {
    var rid = _getStoredRid();
    if (rid) {
      // Already have it — all future _tfWhenRestaurantReady calls will fire
      // immediately via the fast-path in the function above.
      console.log('[TenantReady] ✅ Phase 36.2 — restaurantId already present at load: ' + rid);
    } else {
      console.log('[TenantReady] Phase 36.2 — restaurantId not yet in storage, will poll.');
    }
  }());

  console.log('[TenantReady] ✅ Phase 36.2 — Tenant-ready utility loaded.');

}(window));