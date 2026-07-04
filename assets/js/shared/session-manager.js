// ═══════════════════════════════════════════════════════════════════════════
//  shared/session-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7F.6.1 / 7F.6.4 / 7F.6.5 / 7F.6.6 / 7F.6.7 / 7F.6.8
//
//  WHAT THIS FILE IS:
//    The CENTRALIZED SESSION RUNTIME — single source of truth for active
//    session state, session restore, session expiry, forced logout, and
//    restaurant-scoped session isolation.
//
//    Designed as a pure runtime coordinator that:
//      ✅ Wraps existing auth.js session functions (never replaces them)
//      ✅ Adds multi-device awareness via DeviceSessionManager (if loaded)
//      ✅ Provides refresh-safe, Electron-safe, offline-safe session restore
//      ✅ Supports forced logout and session revocation
//      ✅ Enforces restaurant-scoped session isolation
//      ✅ Emits custom events for any module to react to session changes
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an authentication layer (auth.js owns login/logout/tokens)
//    ✗ Does not bypass or duplicate auth.js — it wraps and extends it
//    ✗ Does not manage routing (RuntimeRouteGuard owns routing)
//    ✗ Does not render any UI
//
//  LOAD ORDER:
//    1. auth.js                   ← required (provides saveSession, clearSession, etc.)
//    2. session-manager.js        ← this file
//    3. device-session-manager.js ← optional, loaded after this file (device tracking)
//    4. runtime-route-guard.js    ← guard pages using TFSession state
//    5. counter.js / table.js / kitchen.js / etc.
//
//  SESSION STRUCTURE (canonical — see 7F.6.1):
//    {
//      sessionId,        — unique 'sess_*' string (from auth.js)
//      userId,           — user identifier
//      restaurantId,     — '' for platform sessions
//      roleId,           — 'cashier' | 'manager' | etc.
//      scope,            — 'platform' | 'restaurant'
//      permissions,      — permission snapshot
//      deviceId,         — current device identifier (from DeviceSessionManager if loaded)
//      deviceName,       — human-readable device label
//      runtimeScope,     — same as scope (alias for legacy callers)
//      active,           — boolean — false = revoked / expired
//      lastActivity,     — epoch timestamp of last interaction
//      createdAt,        — ISO string
//    }
//
//  PUBLIC API:
//    TFSession.current()              → full session snapshot object (or null)
//    TFSession.isActive()             → boolean — session present and not revoked
//    TFSession.isExpired()            → boolean — idle timeout exceeded
//    TFSession.restore()              → restore session from storage (true=ok, false=invalid)
//    TFSession.revoke(reason)         → force-invalidate the session locally
//    TFSession.cleanLogout()          → graceful logout: clear + redirect to login
//    TFSession.assertRestaurant(rid)  → returns false if rid doesn't match session
//    TFSession.getRestaurantId()      → restaurant id from session ('' for platform)
//    TFSession.getUserId()            → user id from session
//    TFSession.getRole()              → role id from session
//    TFSession.getScope()             → 'platform' | 'restaurant'
//    TFSession.can(permission)        → boolean — delegates to auth.js can()
//    TFSession.touch()                → update lastActivity (called by inactivity watcher)
//    TFSession.onRevoke(fn)           → register revoke listener (fn receives reason)
//    TFSession.offRevoke(fn)          → unregister revoke listener
//    TFSession.markRevoked(sessionId) → called by admin-initiated forced logout
//    TFSession.isRevoked(sessionId)   → check if a specific sessionId was revoked
//    TFSession.snapshot()             → JSON-serializable session object
//    TFSession.SESSION_EVENT          → event name constants
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Guards ───────────────────────────────────────────────────────────────
  if (global.TFSession) {
    console.log('[TFSession] Already loaded — skipping re-init. ✅');
    return;
  }

  // ─── Storage keys (must match auth.js TF_KEYS) ───────────────────────────
  var _KEYS = {
    token:        'tf_token',
    user:         'tf_user',
    role:         'role',
    sessionId:    'tf_session_id',
    restaurantId: 'tf_restaurant_id',
    permissions:  'tf_permissions',
    runtimeScope: 'tf_runtime_scope',
    lastActivity: 'tf_last_activity',
    // 7F.6.5 — Revoked session registry (local device)
    revokedSessions: 'tf_revoked_sessions',
  };

  // ─── Event name constants ─────────────────────────────────────────────────
  var SESSION_EVENT = {
    REVOKED:   'tf:session:revoked',    // session was force-invalidated
    EXPIRED:   'tf:session:expired',    // session expired by inactivity
    RESTORED:  'tf:session:restored',   // session successfully restored on page load
    CHANGED:   'tf:session:changed',    // session data changed (role, restaurant, etc.)
    LOGOUT:    'tf:session:logout',     // clean logout initiated
  };

  // ─── Internal state ───────────────────────────────────────────────────────
  var _revokeListeners = [];

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _emit(eventName, detail) {
    try {
      global.dispatchEvent(new CustomEvent(eventName, { detail: detail || {} }));
    } catch (_) {}
  }

  function _safeJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { return null; }
  }

  function _now() { return Date.now(); }

  // ─── 7F.6.5 — Revoked session registry ───────────────────────────────────
  // Tracks sessionIds that have been explicitly revoked on this device.
  // Populated by markRevoked() (admin-initiated forced logout or server push).

  function _getRevokedSet() {
    try {
      var raw = localStorage.getItem(_KEYS.revokedSessions);
      if (raw) return new Set(JSON.parse(raw));
    } catch (_) {}
    return new Set();
  }

  function _saveRevokedSet(set) {
    try {
      // Prune to last 50 entries to prevent unbounded growth
      var arr = Array.from(set).slice(-50);
      localStorage.setItem(_KEYS.revokedSessions, JSON.stringify(arr));
    } catch (_) {}
  }

  // ─── Core session read ────────────────────────────────────────────────────

  /**
   * _readRaw()
   * Assembles a full session snapshot from localStorage.
   * Returns null if no token or no user object is present.
   * Never throws.
   */
  function _readRaw() {
    var token = localStorage.getItem(_KEYS.token) || '';
    if (!token) return null;
    var user = _safeJson(_KEYS.user);
    if (!user) return null;

    var role         = localStorage.getItem(_KEYS.role) || (user && user.role) || '';
    var sessionId    = localStorage.getItem(_KEYS.sessionId) || '';
    var restaurantId = localStorage.getItem(_KEYS.restaurantId) ||
                       (user && (user.restaurant_id || user.restaurantId)) || '';
    var scope        = localStorage.getItem(_KEYS.runtimeScope) || 'restaurant';
    var permissions  = _safeJson(_KEYS.permissions) || {};
    var lastActivity = parseInt(localStorage.getItem(_KEYS.lastActivity) || '0', 10);

    // Device info from DeviceSessionManager if available
    var deviceId   = '';
    var deviceName = '';
    if (typeof DeviceSessionManager !== 'undefined') {
      deviceId   = DeviceSessionManager.getDeviceId();
      deviceName = DeviceSessionManager.getDeviceName();
    }

    return {
      sessionId:    sessionId,
      userId:       user.userId || user.email || user.restaurant_id || '',
      restaurantId: scope === 'restaurant' ? restaurantId : '',
      roleId:       role,
      scope:        scope,
      runtimeScope: scope,          // alias for legacy consumers
      permissions:  permissions,
      deviceId:     deviceId,
      deviceName:   deviceName,
      active:       true,
      lastActivity: lastActivity || _now(),
      createdAt:    (user && user.createdAt) || '',
      token:        '[REDACTED]',   // never expose token in snapshot
    };
  }

  // ─── PUBLIC API ───────────────────────────────────────────────────────────

  /**
   * current() → session snapshot | null
   * 7F.6.1 — Central session accessor. Always reflects live localStorage state.
   */
  function current() {
    return _readRaw();
  }

  /**
   * isActive() → boolean
   * 7F.6.1 — True when a valid, non-revoked session is present.
   */
  function isActive() {
    var raw = _readRaw();
    if (!raw) return false;
    // Check local revocation registry
    if (raw.sessionId && isRevoked(raw.sessionId)) return false;
    return true;
  }

  /**
   * isExpired() → boolean
   * 7F.6.8 — True when inactivity timeout has been exceeded.
   * Delegates to auth.js isSessionExpiredByInactivity() when available.
   */
  function isExpired() {
    if (typeof isSessionExpiredByInactivity === 'function') {
      return isSessionExpiredByInactivity();
    }
    // Fallback calculation (mirrors auth.js SESSION_TIMEOUT_MS)
    var timeout = (typeof SESSION_TIMEOUT_MS !== 'undefined') ? SESSION_TIMEOUT_MS : 8 * 60 * 60 * 1000;
    var last = parseInt(localStorage.getItem(_KEYS.lastActivity) || '0', 10);
    if (!last) return false;
    return (_now() - last) > timeout;
  }

  /**
   * restore() → boolean
   * 7F.6.4 — Attempt to restore a session on page load / Electron restart / reconnect.
   *
   * Steps:
   *   1. Check token + user object are present
   *   2. Validate session is not revoked
   *   3. Validate session is not expired by inactivity
   *   4. Validate restaurant scope isolation (restaurant sessions only)
   *   5. Re-build TF_ROLE_CONTEXT if runtime-role-context.js is loaded
   *   6. Emit tf:session:restored
   *   Returns true on success, false when any check fails (caller should re-login).
   */
  function restore() {
    var raw = _readRaw();
    if (!raw) {
      console.log('[TFSession 7F.6.4] No stored session — restore aborted.');
      return false;
    }

    // Step 2 — revocation check
    if (raw.sessionId && isRevoked(raw.sessionId)) {
      console.warn('[TFSession 7F.6.5] Session', raw.sessionId, 'has been revoked — refusing restore.');
      _emit(SESSION_EVENT.REVOKED, { sessionId: raw.sessionId, reason: 'previously_revoked' });
      return false;
    }

    // Step 3 — inactivity expiry
    if (isExpired()) {
      console.warn('[TFSession 7F.6.8] Session expired by inactivity — refusing restore.');
      _emit(SESSION_EVENT.EXPIRED, { sessionId: raw.sessionId });
      // Don't clear session here — let the caller decide (cleanLogout vs just redirect)
      return false;
    }

    // Step 4 — restaurant scope isolation
    if (raw.scope === 'restaurant' && raw.restaurantId) {
      // Validate the restaurant id in storage is consistent
      var storedRid = localStorage.getItem(_KEYS.restaurantId) || '';
      if (storedRid && storedRid !== raw.restaurantId) {
        console.warn('[TFSession 7F.6.6] Restaurant scope mismatch — stored:', storedRid, '| session:', raw.restaurantId);
        _emit(SESSION_EVENT.REVOKED, { sessionId: raw.sessionId, reason: 'scope_mismatch' });
        return false;
      }
    }

    // Step 5 — refresh TF_ROLE_CONTEXT if present
    // runtime-role-context.js builds TF_ROLE_CONTEXT at load time; if the session
    // was restored after a page reload it's already correct, so this is a no-op
    // safety pass that re-validates the context is aligned with stored state.
    if (global.TF_ROLE_CONTEXT && typeof global.TF_ROLE_CONTEXT.role === 'function') {
      var ctxRole = global.TF_ROLE_CONTEXT.role();
      if (ctxRole && ctxRole !== raw.roleId) {
        console.warn('[TFSession 7F.6.8] TF_ROLE_CONTEXT role mismatch — context:', ctxRole, '| storage:', raw.roleId, '— context may be stale.');
        if (typeof global.TF_ROLE_CONTEXT._invalidate === 'function') {
          global.TF_ROLE_CONTEXT._invalidate();
        }
      }
    }

    // Touch activity so restore itself counts as activity
    touch();

    _emit(SESSION_EVENT.RESTORED, { sessionId: raw.sessionId, roleId: raw.roleId, scope: raw.scope });
    console.log('[TFSession 7F.6.4] ✅ Session restored — sessionId:', raw.sessionId, '| role:', raw.roleId, '| scope:', raw.scope);
    return true;
  }

  /**
   * revoke(reason)
   * 7F.6.5 — Force-invalidate the current session on this device.
   * Records the sessionId in the local revocation registry.
   * Notifies all registered listeners.
   * Does NOT redirect — caller must decide what to do next (usually cleanLogout).
   *
   * @param {string} [reason]  — human-readable reason for logging/audit
   */
  function revoke(reason) {
    var raw = _readRaw();
    var sessionId = (raw && raw.sessionId) || localStorage.getItem(_KEYS.sessionId) || 'unknown';
    reason = reason || 'manual_revoke';

    console.warn('[TFSession 7F.6.5] Session revoked — id:', sessionId, '| reason:', reason);

    // Mark in revocation registry
    markRevoked(sessionId);

    // Notify listeners
    _revokeListeners.forEach(function (fn) {
      try { fn(reason, sessionId); } catch (_) {}
    });

    // Emit event
    _emit(SESSION_EVENT.REVOKED, { sessionId: sessionId, reason: reason });

    // Clear device presence if device manager is loaded
    if (typeof DeviceSessionManager !== 'undefined') {
      try { DeviceSessionManager.clearPresence(); } catch (_) {}
    }
  }

  /**
   * cleanLogout(base)
   * 7F.6.5 — Graceful, safe logout flow.
   *   1. Revoke current session (adds to revocation registry)
   *   2. Clear auth.js session data
   *   3. Redirect to login
   *
   * @param {string} [base='..']
   */
  function cleanLogout(base) {
    base = base || '..';
    revoke('clean_logout');

    // Delegate to auth.js clearSession (single source of truth for clearing)
    if (typeof clearSession === 'function') {
      clearSession();
    } else {
      // Fallback if auth.js isn't loaded (shouldn't happen but belt + suspenders)
      [_KEYS.token, _KEYS.user, _KEYS.role, _KEYS.sessionId, _KEYS.restaurantId, _KEYS.permissions, _KEYS.runtimeScope, _KEYS.lastActivity].forEach(function (k) {
        localStorage.removeItem(k);
      });
    }

    _emit(SESSION_EVENT.LOGOUT, { base: base });
    console.log('[TFSession 7F.6.5] Clean logout — redirecting to login.');

    // Redirect
    global.location.replace(base + '/login/login.html');
  }

  /**
   * assertRestaurant(restaurantId) → boolean
   * 7F.6.6 — Validates that the given restaurantId matches the active session.
   * Returns false (never throws) if there is a scope mismatch.
   *
   * @param {string} restaurantId
   * @returns {boolean}
   */
  function assertRestaurant(restaurantId) {
    if (!restaurantId) return false;
    var raw = _readRaw();
    if (!raw) return false;
    // Platform sessions are not scoped to any restaurant
    if (raw.scope === 'platform') return false;
    // Superadmin bypass
    if (raw.roleId === 'superadmin') return true;
    var matches = (raw.restaurantId === restaurantId);
    if (!matches) {
      console.warn('[TFSession 7F.6.6] assertRestaurant FAILED — session:', raw.restaurantId, '| requested:', restaurantId);
    }
    return matches;
  }

  // ─── Simple accessors ─────────────────────────────────────────────────────

  function getRestaurantId() {
    var raw = _readRaw();
    return (raw && raw.restaurantId) || '';
  }

  function getUserId() {
    var raw = _readRaw();
    return (raw && raw.userId) || '';
  }

  function getRole() {
    var raw = _readRaw();
    return (raw && raw.roleId) || '';
  }

  function getScope() {
    var raw = _readRaw();
    return (raw && raw.scope) || 'restaurant';
  }

  /**
   * can(permission) → boolean
   * Delegates to auth.js can() (which uses cached tf_permissions).
   */
  function can(permission) {
    if (typeof window.can === 'function') return window.can(permission);
    var raw = _readRaw();
    if (!raw || !raw.permissions) return false;
    return raw.permissions[permission] === true;
  }

  // ─── Activity tracking ────────────────────────────────────────────────────

  /**
   * touch()
   * 7F.6.8 — Record current timestamp as last activity.
   * Delegates to auth.js touchActivity() when available.
   */
  function touch() {
    if (typeof touchActivity === 'function') {
      touchActivity();
    } else {
      try { localStorage.setItem(_KEYS.lastActivity, _now().toString()); } catch (_) {}
    }
  }

  // ─── Revocation registry ──────────────────────────────────────────────────

  /**
   * markRevoked(sessionId)
   * 7F.6.5 — Add a sessionId to the local revocation registry.
   * Safe to call for any sessionId — does not require the session to be active.
   */
  function markRevoked(sessionId) {
    if (!sessionId) return;
    var set = _getRevokedSet();
    set.add(sessionId);
    _saveRevokedSet(set);
    console.log('[TFSession 7F.6.5] Marked as revoked:', sessionId);
  }

  /**
   * isRevoked(sessionId) → boolean
   * 7F.6.5 — Returns true if the given sessionId is in the revocation registry.
   */
  function isRevoked(sessionId) {
    if (!sessionId) return false;
    return _getRevokedSet().has(sessionId);
  }

  // ─── Event listener management ────────────────────────────────────────────

  /**
   * onRevoke(fn)
   * Register a listener called when any session revocation happens.
   * fn(reason, sessionId)
   */
  function onRevoke(fn) {
    if (typeof fn === 'function') _revokeListeners.push(fn);
  }

  /**
   * offRevoke(fn)
   * Remove a previously registered revoke listener.
   */
  function offRevoke(fn) {
    _revokeListeners = _revokeListeners.filter(function (l) { return l !== fn; });
  }

  // ─── Snapshot ─────────────────────────────────────────────────────────────

  /**
   * snapshot() → JSON-safe object
   * 7F.6.2 — Returns a serializable session snapshot for logging, debugging,
   * or sending to a device-tracking backend.
   * Token is always redacted.
   */
  function snapshot() {
    var raw = _readRaw();
    if (!raw) return null;
    return {
      sessionId:    raw.sessionId,
      userId:       raw.userId,
      restaurantId: raw.restaurantId,
      roleId:       raw.roleId,
      scope:        raw.scope,
      deviceId:     raw.deviceId,
      deviceName:   raw.deviceName,
      active:       isActive(),
      lastActivity: raw.lastActivity,
      createdAt:    raw.createdAt,
    };
  }

  // ─── Phase 7G.2 — Takeaway Draft Persistence (tf_cart) ───────────────────
  // These methods provide the cart crash-recovery layer for Takeaway orders.
  // Table sessions are managed by TableSessionManager — these are Takeaway-only.
  // Drafts NEVER affect reports, analytics, or revenue; they are runtime
  // persistence only and are cleared when an order is finalized or cleared.

  // Phase 36 FIX: cart keys are now tenant-scoped so that signing out of
  // Restaurant A and into Restaurant B never restores Restaurant A's cart.
  // Key format: tf_cart_{restaurantId}  (falls back to tf_cart for single-tenant)
  function _cartKey() {
    var rid = '';
    try {
      rid = localStorage.getItem('tf_restaurant_id') || '';
      if (!rid) {
        var raw = localStorage.getItem('tf_user');
        if (raw) {
          var u = JSON.parse(raw);
          rid = (u && (u.restaurant_id || u.restaurantId)) || '';
        }
      }
    } catch (e) {}
    return rid ? ('tf_cart_' + rid) : 'tf_cart';
  }

  function _cleanExitKey() {
    return _cartKey() + '_clean_exit';
  }

  /**
   * saveCart(items, meta)
   * Persist Takeaway cart items + meta to localStorage for crash recovery.
   * Called by _persistCartDebounced() in counter.js (debounced, 600ms).
   *
   * @param {Array}  items — selectedItems snapshot
   * @param {Object} [meta]  — POS meta (name, phone, table, payment, etc.)
   */
  function saveCart(items, meta) {
    if (!Array.isArray(items)) return;
    try {
      var payload = {
        items:    items,
        meta:     meta || {},
        savedAt:  Date.now(),
        // Draft state flags — for 7G.2 restore engine
        draft:    true,
        state:    'active_draft',
        // Phase 36 FIX: stamp restaurantId so stale cross-tenant carts can be detected
        restaurantId: (function() { try { return localStorage.getItem('tf_restaurant_id') || ''; } catch(e) { return ''; } }()),
      };
      localStorage.setItem(_cartKey(), JSON.stringify(payload));
    } catch (e) {
      console.warn('[TFSession 7G.2] saveCart error:', e);
    }
  }

  /**
   * getCart() → { items, meta, savedAt, draft, state } | null
   * Read the persisted Takeaway cart from localStorage.
   * Returns null if nothing is stored or storage is corrupt.
   */
  function getCart() {
    try {
      var raw = localStorage.getItem(_cartKey());
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items)) return null;
      return parsed;
    } catch (e) {
      console.warn('[TFSession 7G.2] getCart parse error:', e);
      return null;
    }
  }

  /**
   * clearCart()
   * Remove the persisted Takeaway cart (called after finalization or user clear).
   * Safe to call multiple times.
   */
  function clearCart() {
    try {
      localStorage.removeItem(_cartKey());
    } catch (e) {
      console.warn('[TFSession 7G.2] clearCart error:', e);
    }
  }

  /**
   * recoverAfterCrash() → { hadCrash: boolean }
   * Detect whether the previous session ended abnormally (crash / force close).
   *
   * Detection heuristic:
   *   A draft was saved (tf_cart present) but no clean-exit flag was written.
   *   We set the flag on every clean flow (order placed, clear, settlement).
   *   If the flag is absent but tf_cart has items → crash is inferred.
   *
   * @returns {{ hadCrash: boolean }}
   */
  function recoverAfterCrash() {
    try {
      var cart = getCart();
      if (!cart || !cart.items || !cart.items.length) return { hadCrash: false };
      // If the cart was marked as a crash (state !== 'active_draft' or flag absent),
      // treat it as a crash recovery. We flag clean exits by calling clearCart().
      // So presence of items at startup with no clean-exit = inferred crash.
      var cleanExit = localStorage.getItem(_cleanExitKey());
      if (cleanExit) {
        // Previous session exited cleanly; remove the flag for next run
        localStorage.removeItem(_cleanExitKey());
        return { hadCrash: false };
      }
      // Cart present, no clean-exit flag → crashed
      return { hadCrash: true };
    } catch (e) {
      return { hadCrash: false };
    }
  }

  /**
   * markCleanExit()
   * Write a flag before finalizing/clearing so recoverAfterCrash() knows
   * the next load is intentional (not a crash). Called internally by clearCart
   * callers that represent intentional order completion.
   * counter.js calls TFSession.clearCart() on order complete — this is enough.
   */
  function markCleanExit() {
    try {
      localStorage.setItem(_cleanExitKey(), '1');
    } catch (e) {}
  }


  // If startInactivityWatcher is available (auth.js loaded), start it
  // automatically with TFSession.cleanLogout as the expiry callback.
  // Pages that manage their own watcher (counter.js etc.) take precedence —
  // only start here if no watcher has already been started on this page.

  function _autoStartWatcher() {
    if (typeof startInactivityWatcher !== 'function') return;
    // Only start if this page hasn't already started one
    if (global._TF_INACTIVITY_WATCHER_STARTED) return;
    global._TF_INACTIVITY_WATCHER_STARTED = true;
    startInactivityWatcher(function () {
      console.warn('[TFSession 7F.6.8] Inactivity timeout — initiating clean logout.');
      _emit(SESSION_EVENT.EXPIRED, { sessionId: (current() || {}).sessionId || 'unknown' });
      cleanLogout();
    });
  }

  // ─── Listen for forced-logout events from other modules ──────────────────
  // Backend-initiated forced logout can be pushed via a custom event.
  // e.g. from a WebSocket handler: window.dispatchEvent(new CustomEvent('tf:force:logout', { detail: { sessionId: '...' } }))

  global.addEventListener('tf:force:logout', function (e) {
    var targetSession = e && e.detail && e.detail.sessionId;
    var currentSession = localStorage.getItem(_KEYS.sessionId);
    // Only react if this device's session matches the target
    if (targetSession && currentSession && targetSession !== currentSession) return;
    console.warn('[TFSession 7F.6.5] Force-logout event received — revoking session.');
    cleanLogout();
  });

  // Also listen to the existing tf:route:logout event from runtime-role-context.js
  global.addEventListener('tf:route:logout', function () {
    console.warn('[TFSession 7F.6.5] tf:route:logout received — initiating clean logout.');
    cleanLogout();
  });

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.TFSession = {
    // Core state
    current:         current,
    isActive:        isActive,
    isExpired:       isExpired,
    // Lifecycle
    restore:         restore,
    revoke:          revoke,
    cleanLogout:     cleanLogout,
    // Validation
    assertRestaurant: assertRestaurant,
    // Accessors
    getRestaurantId: getRestaurantId,
    getUserId:       getUserId,
    getRole:         getRole,
    getScope:        getScope,
    can:             can,
    // Activity
    touch:           touch,
    // Revocation registry
    markRevoked:     markRevoked,
    isRevoked:       isRevoked,
    // Listeners
    onRevoke:        onRevoke,
    offRevoke:       offRevoke,
    // Snapshot
    snapshot:        snapshot,
    // Phase 7G.2 — Draft cart persistence (Takeaway crash recovery)
    saveCart:           saveCart,
    getCart:            getCart,
    clearCart:          clearCart,
    recoverAfterCrash:  recoverAfterCrash,
    markCleanExit:      markCleanExit,
    // Constants
    SESSION_EVENT:   SESSION_EVENT,
    // Internal (for testing/debug)
    _autoStartWatcher: _autoStartWatcher,
  };

  // ─── Auto-init ────────────────────────────────────────────────────────────
  // Attempt session restore on script load.
  // This is safe to call multiple times — returns false without side-effects
  // when no session is present (e.g. on the login page itself).
  (function _init() {
    var restored = restore();
    if (restored) {
      // Lazily start inactivity watcher for pages that don't manage it themselves.
      // Use setTimeout(0) so other scripts on the page can load first.
      setTimeout(_autoStartWatcher, 0);
    }

    // ── 7F.DISCOUNT.8.7 — Electron minimize/restore + tab visibility ─────
    // When the Electron window or browser tab becomes visible again after being
    // hidden (minimize, Alt+Tab, background tab), re-validate the session so
    // expired or revoked sessions are caught immediately without waiting for
    // the next user action.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;

      // If the session was previously active but is now expired/revoked,
      // fire the appropriate events so UI can react (redirect to login, etc.)
      if (!isActive()) return;                // already gone — nothing to do
      if (isExpired()) {
        console.warn('[TFSession 7F.8.7] Session expired while page was hidden — revoking.');
        revoke('idle_timeout_on_restore');
        return;
      }

      // Session still valid — touch activity so the inactivity counter resets
      touch();
      console.log('[TFSession 7F.8.7] Visibility restored — session valid. role:', getRole());
    });

    // ── 7F.DISCOUNT.8.7 — Cross-tab token removal (fast logout path) ─────
    // If another tab clears the token (e.g. another window's logout), revoke
    // this tab's session immediately rather than waiting for next action.
    window.addEventListener('storage', function (e) {
      if ((e.key === _KEYS.token || e.key === 'authToken') && !e.newValue) {
        if (isActive()) {
          console.warn('[TFSession 7F.8.7] Token removed from another tab — revoking session.');
          revoke('cross_tab_logout');
        }
      }
    });

    console.log(
      '[TFSession 7F.6.1] ✅ Phase 7F.6 Session Manager loaded.',
      '| active:', isActive(),
      '| sessionId:', localStorage.getItem(_KEYS.sessionId) || '(none)',
      '| role:', getRole() || '(none)',
      '| scope:', getScope(),
      '| restaurantId:', getRestaurantId() || 'N/A'
    );
  })();

}(window));