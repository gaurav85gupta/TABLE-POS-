// ═══════════════════════════════════════════════════════════════════════════
//  shared/device-session-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7F.6.2 — Device-Aware Session Tracking
//  Phase 7F.6.3 — Multi-Device Session Control
//
//  WHAT THIS FILE IS:
//    Tracks the current device's identity and session presence.
//    Manages multi-device session state for the active restaurant session.
//
//    Responsibilities:
//      ✅ Assign and persist a stable deviceId per device/browser
//      ✅ Generate a human-readable device label (deviceName)
//      ✅ Track device presence: lastActivity, sessionId, runtimeTarget
//      ✅ Support cross-tab session sync via localStorage storage events
//      ✅ Allow admin-initiated device removal / forced logout
//      ✅ Provide read-only device list for admin dashboards
//      ✅ Restaurant-scoped: device registry keys include restaurantId
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a WebSocket server — peer tracking is localStorage-only (single device)
//    ✗ Not a real-time presence broadcast (Phase 7F.7+ will add WebSocket push)
//    ✗ Not an authentication layer
//    ✗ Does not manage session tokens — auth.js and session-manager.js own that
//
//  LOAD ORDER (must come AFTER session-manager.js):
//    1. auth.js
//    2. session-manager.js
//    3. device-session-manager.js   ← this file
//    4. runtime pages
//
//  DEVICE RECORD STRUCTURE:
//    {
//      deviceId,       — stable unique id for this browser/device
//      deviceName,     — human-readable label (e.g. 'Counter Terminal · Chrome')
//      sessionId,      — current session id from auth.js
//      userId,         — logged-in user id
//      roleId,         — current role
//      restaurantId,   — restaurant this device is scoped to
//      runtimeTarget,  — 'counter' | 'table' | 'kitchen' | 'services' | etc.
//      lastActivity,   — epoch timestamp
//      online,         — boolean (true = last heartbeat within HEARTBEAT_WINDOW)
//      createdAt,      — ISO string (first registration)
//    }
//
//  PUBLIC API:
//    DeviceSessionManager.getDeviceId()          → string — current device id
//    DeviceSessionManager.getDeviceName()        → string — human-readable label
//    DeviceSessionManager.getRecord()            → DeviceRecord for this device
//    DeviceSessionManager.registerPresence()     → write this device to registry
//    DeviceSessionManager.updateActivity()       → update lastActivity timestamp
//    DeviceSessionManager.clearPresence()        → remove this device from registry
//    DeviceSessionManager.getActiveDevices(rid)  → all DeviceRecords for a restaurant
//    DeviceSessionManager.removeDevice(deviceId) → admin: force-remove a device
//    DeviceSessionManager.isOnline(deviceId)     → boolean — within heartbeat window
//    DeviceSessionManager.startHeartbeat()       → begin periodic presence updates
//    DeviceSessionManager.stopHeartbeat()        → stop heartbeat
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Guards ───────────────────────────────────────────────────────────────
  if (global.DeviceSessionManager) {
    console.log('[DeviceSessionManager] Already loaded — skipping re-init. ✅');
    return;
  }

  // ─── Constants ────────────────────────────────────────────────────────────

  // Window of time after which a device is considered "offline" (no heartbeat)
  var HEARTBEAT_WINDOW_MS = 90 * 1000;   // 90 seconds
  var HEARTBEAT_INTERVAL_MS = 45 * 1000; // send heartbeat every 45 seconds

  // Storage key for device id (persists across sessions on this device)
  var DEVICE_ID_KEY = 'tf_device_id';

  // Storage key prefix for device registry entries
  // Full key: 'tf_devices:{restaurantId}:{deviceId}'
  var DEVICE_PREFIX = 'tf_devices:';

  // ─── Internal state ───────────────────────────────────────────────────────
  var _heartbeatTimer = null;
  var _deviceId = null;
  var _deviceName = null;

  // ─── Device identity ──────────────────────────────────────────────────────

  /**
   * _generateDeviceId() → string
   * Create a new stable, random device identifier.
   * Format: 'dev_{timestamp}_{random}'
   */
  function _generateDeviceId() {
    return 'dev_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
  }

  /**
   * _detectDeviceName() → string
   * Build a human-readable label from the user agent.
   * Examples:
   *   'Counter Terminal · Chrome'
   *   'Admin Dashboard · Safari (iPad)'
   *   'Kitchen Display · Firefox'
   */
  function _detectDeviceName() {
    var ua = (global.navigator && global.navigator.userAgent) || '';
    var browser = 'Browser';
    if (/Edg\//i.test(ua))       browser = 'Edge';
    else if (/Chrome\//i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua))  browser = 'Safari';

    var platform = '';
    if (/iPad/i.test(ua))        platform = ' (iPad)';
    else if (/Android/i.test(ua)) platform = ' (Android)';
    else if (/iPhone/i.test(ua))  platform = ' (iPhone)';

    // Try to get a context label from the current page path
    var path = (global.location && global.location.pathname) || '';
    var context = 'Terminal';
    if (/counter/i.test(path))   context = 'Counter Terminal';
    else if (/kitchen/i.test(path))  context = 'Kitchen Display';
    else if (/table/i.test(path))    context = 'Table View';
    else if (/services/i.test(path)) context = 'Dashboard';
    else if (/settings/i.test(path)) context = 'Settings';
    else if (/superadmin/i.test(path)) context = 'Platform Admin';

    return context + ' \u00b7 ' + browser + platform;
  }

  /**
   * getDeviceId() → string
   * Returns the persistent device id for this device.
   * Creates and stores a new one if it doesn't exist yet.
   */
  function getDeviceId() {
    if (_deviceId) return _deviceId;
    var stored = localStorage.getItem(DEVICE_ID_KEY);
    if (stored) {
      _deviceId = stored;
    } else {
      _deviceId = _generateDeviceId();
      localStorage.setItem(DEVICE_ID_KEY, _deviceId);
      console.log('[DeviceSessionManager 7F.6.2] New device registered — id:', _deviceId);
    }
    return _deviceId;
  }

  /**
   * getDeviceName() → string
   * Returns (and caches) the human-readable device label.
   */
  function getDeviceName() {
    if (_deviceName) return _deviceName;
    _deviceName = _detectDeviceName();
    return _deviceName;
  }

  // ─── Registry key helpers ─────────────────────────────────────────────────

  function _registryKey(restaurantId, deviceId) {
    return DEVICE_PREFIX + (restaurantId || 'global') + ':' + deviceId;
  }

  function _listKeysForRestaurant(restaurantId) {
    var prefix = DEVICE_PREFIX + (restaurantId || 'global') + ':';
    var keys = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(prefix) === 0) keys.push(k);
      }
    } catch (_) {}
    return keys;
  }

  // ─── Session context helpers ──────────────────────────────────────────────

  function _getSessionContext() {
    // Prefer TFSession.snapshot() when available (Phase 7F.6.1)
    if (typeof TFSession !== 'undefined' && typeof TFSession.snapshot === 'function') {
      return TFSession.snapshot() || {};
    }
    // Fallback: read directly from localStorage
    try {
      var user = JSON.parse(localStorage.getItem('tf_user') || 'null') || {};
      return {
        sessionId:    localStorage.getItem('tf_session_id') || '',
        userId:       user.userId || user.email || user.restaurant_id || '',
        roleId:       localStorage.getItem('role') || (user && user.role) || '',
        restaurantId: localStorage.getItem('tf_restaurant_id') || (user && (user.restaurant_id || user.restaurantId)) || '',
        scope:        localStorage.getItem('tf_runtime_scope') || 'restaurant',
      };
    } catch (_) { return {}; }
  }

  function _getRuntimeTarget(roleId) {
    // Use TF_ROLE_METADATA from auth.js if available
    if (typeof TF_ROLE_METADATA !== 'undefined' && TF_ROLE_METADATA[roleId]) {
      return TF_ROLE_METADATA[roleId].runtimeTarget || 'services';
    }
    var MAP = { cashier:'counter', kitchen:'kitchen', waiter:'table', staff:'table', manager:'services', admin:'services', owner:'services', restaurant:'services', superadmin:'superadmin' };
    return MAP[roleId] || 'services';
  }

  // ─── Presence management ──────────────────────────────────────────────────

  /**
   * registerPresence()
   * 7F.6.2 — Write this device's session record to the local device registry.
   * Call after login and on each page load (session restore).
   */
  function registerPresence() {
    var ctx = _getSessionContext();
    if (!ctx.sessionId) {
      console.log('[DeviceSessionManager 7F.6.2] No active session — skipping registerPresence.');
      return null;
    }

    var record = {
      deviceId:      getDeviceId(),
      deviceName:    getDeviceName(),
      sessionId:     ctx.sessionId,
      userId:        ctx.userId,
      roleId:        ctx.roleId,
      restaurantId:  ctx.restaurantId,
      runtimeTarget: _getRuntimeTarget(ctx.roleId),
      lastActivity:  Date.now(),
      online:        true,
      createdAt:     new Date().toISOString(),
    };

    try {
      var key = _registryKey(ctx.restaurantId, record.deviceId);
      localStorage.setItem(key, JSON.stringify(record));
    } catch (_) {
      console.warn('[DeviceSessionManager] Failed to write device record to registry.');
    }

    console.log('[DeviceSessionManager 7F.6.2] Presence registered — device:', record.deviceId, '| name:', record.deviceName, '| role:', record.roleId);
    return record;
  }

  /**
   * updateActivity()
   * 7F.6.2 — Update the lastActivity timestamp for this device in the registry.
   * Called on user interaction events (debounced by auth.js touchActivity).
   */
  function updateActivity() {
    var ctx = _getSessionContext();
    if (!ctx.sessionId || !ctx.restaurantId) return;

    var key = _registryKey(ctx.restaurantId, getDeviceId());
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return;
      var record = JSON.parse(raw);
      record.lastActivity = Date.now();
      record.online = true;
      localStorage.setItem(key, JSON.stringify(record));
    } catch (_) {}
  }

  /**
   * clearPresence()
   * 7F.6.5 — Remove this device from the registry (called on logout / session revoke).
   */
  function clearPresence() {
    var ctx = _getSessionContext();
    var rid = ctx.restaurantId || '';
    var key = _registryKey(rid, getDeviceId());
    localStorage.removeItem(key);
    console.log('[DeviceSessionManager 7F.6.5] Presence cleared for device:', getDeviceId());
  }

  /**
   * getRecord() → DeviceRecord | null
   * 7F.6.2 — Returns the current device's full presence record.
   */
  function getRecord() {
    var ctx = _getSessionContext();
    var key = _registryKey(ctx.restaurantId, getDeviceId());
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  // ─── Multi-device registry ────────────────────────────────────────────────

  /**
   * getActiveDevices(restaurantId) → DeviceRecord[]
   * 7F.6.3 — Returns all device records for the given restaurant.
   * Records older than HEARTBEAT_WINDOW_MS are marked online:false.
   *
   * @param {string} [restaurantId]  — defaults to current session's restaurantId
   * @returns {DeviceRecord[]}
   */
  function getActiveDevices(restaurantId) {
    var rid = restaurantId || _getSessionContext().restaurantId || '';
    var keys = _listKeysForRestaurant(rid);
    var now = Date.now();
    var devices = [];

    keys.forEach(function (k) {
      try {
        var record = JSON.parse(localStorage.getItem(k) || 'null');
        if (!record) return;
        record.online = (now - (record.lastActivity || 0)) < HEARTBEAT_WINDOW_MS;
        devices.push(record);
      } catch (_) {}
    });

    return devices.sort(function (a, b) { return (b.lastActivity || 0) - (a.lastActivity || 0); });
  }

  /**
   * removeDevice(deviceId, restaurantId)
   * 7F.6.3 / 7F.6.5 — Admin-initiated: remove a specific device from the registry.
   * If the target device is this device, also revokes the current session.
   *
   * @param {string} deviceId
   * @param {string} [restaurantId]
   */
  function removeDevice(deviceId, restaurantId) {
    var rid = restaurantId || _getSessionContext().restaurantId || '';
    var key = _registryKey(rid, deviceId);
    localStorage.removeItem(key);
    console.warn('[DeviceSessionManager 7F.6.5] Device removed from registry:', deviceId);

    // If this is the current device, revoke the session
    if (deviceId === getDeviceId()) {
      console.warn('[DeviceSessionManager 7F.6.5] Removed device is this device — revoking session.');
      if (typeof TFSession !== 'undefined') {
        TFSession.cleanLogout();
      }
    }
  }

  /**
   * isOnline(deviceId, restaurantId) → boolean
   * 7F.6.3 — Returns true if the device has sent a heartbeat within HEARTBEAT_WINDOW_MS.
   *
   * @param {string} deviceId
   * @param {string} [restaurantId]
   * @returns {boolean}
   */
  function isOnline(deviceId, restaurantId) {
    var rid = restaurantId || _getSessionContext().restaurantId || '';
    var key = _registryKey(rid, deviceId);
    try {
      var record = JSON.parse(localStorage.getItem(key) || 'null');
      if (!record) return false;
      return (Date.now() - (record.lastActivity || 0)) < HEARTBEAT_WINDOW_MS;
    } catch (_) { return false; }
  }

  // ─── Heartbeat ────────────────────────────────────────────────────────────

  /**
   * startHeartbeat()
   * 7F.6.8 — Begin periodic presence updates (updateActivity every HEARTBEAT_INTERVAL_MS).
   * Safe to call multiple times — stops any existing timer first.
   */
  function startHeartbeat() {
    stopHeartbeat();
    _heartbeatTimer = setInterval(function () {
      if (typeof TFSession !== 'undefined' && !TFSession.isActive()) {
        stopHeartbeat();
        return;
      }
      updateActivity();
    }, HEARTBEAT_INTERVAL_MS);
    console.log('[DeviceSessionManager 7F.6.8] Heartbeat started — interval:', HEARTBEAT_INTERVAL_MS / 1000 + 's');
  }

  /**
   * stopHeartbeat()
   * 7F.6.8 — Stop the heartbeat timer.
   */
  function stopHeartbeat() {
    if (_heartbeatTimer) {
      clearInterval(_heartbeatTimer);
      _heartbeatTimer = null;
    }
  }

  // ─── Cross-tab session sync ───────────────────────────────────────────────
  // 7F.6.8 — Listen for localStorage changes from other tabs on the same device.
  // Detects when a session is cleared in another tab (e.g. logout from services tab
  // while counter tab is open) and forces a re-validation.

  global.addEventListener('storage', function (e) {
    if (!e.key) return;

    // Session token was removed in another tab → log out this tab too
    if (e.key === 'tf_token' && !e.newValue) {
      console.warn('[DeviceSessionManager 7F.6.8] Session token removed in another tab — revalidating.');
      if (typeof TFSession !== 'undefined') {
        var active = TFSession.isActive();
        if (!active) {
          console.warn('[DeviceSessionManager 7F.6.8] Session invalidated cross-tab — redirecting to login.');
          if (typeof TFSession.cleanLogout === 'function') {
            // Delay slightly to let the originating tab finish its cleanup
            setTimeout(function () { TFSession.cleanLogout(); }, 500);
          }
        }
      }
    }

    // Another tab updated its device presence — no action needed (getActiveDevices reads live)
  });

  // ─── Auto-init ────────────────────────────────────────────────────────────
  (function _init() {
    // Eagerly resolve device id so it's cached on module load
    getDeviceId();
    getDeviceName();

    // Register presence if a session is active
    var ctx = _getSessionContext();
    if (ctx.sessionId) {
      registerPresence();
      startHeartbeat();
    }

    // Hook into TFSession revoke event to clear presence
    if (typeof TFSession !== 'undefined') {
      TFSession.onRevoke(function () {
        clearPresence();
        stopHeartbeat();
      });
    }

    console.log(
      '[DeviceSessionManager 7F.6.2] ✅ Phase 7F.6.2/7F.6.3 Device Session Manager loaded.',
      '| deviceId:', getDeviceId(),
      '| deviceName:', getDeviceName(),
      '| sessionId:', ctx.sessionId || '(none)',
      '| role:', ctx.roleId || '(none)'
    );
  })();

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.DeviceSessionManager = {
    // Identity
    getDeviceId:      getDeviceId,
    getDeviceName:    getDeviceName,
    getRecord:        getRecord,
    // Presence
    registerPresence: registerPresence,
    updateActivity:   updateActivity,
    clearPresence:    clearPresence,
    // Multi-device
    getActiveDevices: getActiveDevices,
    removeDevice:     removeDevice,
    isOnline:         isOnline,
    // Heartbeat
    startHeartbeat:   startHeartbeat,
    stopHeartbeat:    stopHeartbeat,
    // Constants (exposed for testing / admin UI)
    HEARTBEAT_WINDOW_MS:    HEARTBEAT_WINDOW_MS,
    HEARTBEAT_INTERVAL_MS:  HEARTBEAT_INTERVAL_MS,
  };

}(window));
