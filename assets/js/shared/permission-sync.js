// ═══════════════════════════════════════════════════════════════════════════
//  shared/permission-sync.js — TableFlow / NextGenAutomations POS
//  Phase 43.7-R2 — Permission Sync & Cache Invalidation
//
//  WHAT THIS FILE IS:
//    A lightweight background poller that detects when a manager has changed
//    role permissions in MongoDB and propagates the new config to the current
//    active session — without requiring logout or a full page reload.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a WebSocket / Socket.IO / Redis Pub-Sub implementation
//    ✗ Not an auth layer — does not validate tokens or issue new sessions
//    ✗ Does not touch billing, settlement, KOT, printing, or invoice logic
//    ✗ Does not restart or reload the page — JS-only permission update
//
//  HOW IT WORKS:
//    1. On load: reads current permissions version from the server (primes
//       the local version baseline).
//    2. Every POLL_INTERVAL_MS (45 s by default): calls the lightweight
//       GET /api/roles-permissions/version endpoint (no DB hit, in-memory).
//    3. If server version > local version: fetches full permissions and
//       calls PermissionEngine.reload() to re-apply server toggles.
//    4. Force-sync hooks: call PermissionSync.forceSync() immediately after
//       login, logout, role change, or permission save — no wait for the
//       next poll cycle.
//
//  LOAD ORDER:
//    1. auth.js / session-manager.js
//    2. api.js                      (tfApiBase, tfAuthHeaders)
//    3. permission-engine.js        (PermissionEngine.reload, applyServerToggles)
//    4. permission-sync.js          ← this file
//    5. page scripts (dashboard.js, counter.js, settings.js, …)
//
//  FORCE-SYNC INTEGRATION POINTS (call after each of these events):
//    Login completed        → PermissionSync.forceSync()
//    Logout / user-switch   → PermissionSync.stop()  [restart after re-login]
//    Role change            → PermissionSync.forceSync()
//    Permission save (PUT)  → PermissionSync.forceSync()   [settings.js _persist()]
//
//  PUBLIC API:
//    PermissionSync.start()         — begin polling (called automatically on load)
//    PermissionSync.stop()          — stop polling (call on logout)
//    PermissionSync.forceSync()     — immediate version check + refresh if needed
//    PermissionSync.localVersion()  — current client-side cached version number
//    PermissionSync.POLL_INTERVAL   — polling interval in ms (default: 45000)
//
//  FAILURE HANDLING:
//    Any network or parse error → keeps existing permissions, logs a warning,
//    retries on the next poll cycle. The POS never crashes due to sync failure.
//
//  CF-2 CLOSED.
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Configuration ────────────────────────────────────────────────────────
  var POLL_INTERVAL_MS = 45000;          // 45 seconds — safe for POS workload
  var VERSION_STORAGE_KEY = 'tf_permissions_version';

  // ─── Internal state ───────────────────────────────────────────────────────
  var _pollTimer    = null;   // setInterval handle
  var _localVersion = -1;     // -1 = not yet primed from server
  var _running      = false;
  var _inFlight     = false;  // prevent concurrent fetches

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _apiBase() {
    if (typeof global.tfApiBase === 'function') return global.tfApiBase();
    if (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1') {
      return 'http://localhost:3000';
    }
    return global.location.origin;
  }

  function _authHeaders() {
    if (typeof global.tfAuthHeaders === 'function') return global.tfAuthHeaders();
    var token = localStorage.getItem('tf_token') ||
                localStorage.getItem('authToken') ||
                localStorage.getItem('token') || '';
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
  }

  function _isLoggedIn() {
    var token = localStorage.getItem('tf_token') ||
                localStorage.getItem('authToken') ||
                localStorage.getItem('token') || '';
    return !!token;
  }

  function _loadStoredVersion() {
    try {
      var v = parseInt(localStorage.getItem(VERSION_STORAGE_KEY), 10);
      return isNaN(v) ? 0 : v;
    } catch (_) { return 0; }
  }

  function _storeVersion(v) {
    try { localStorage.setItem(VERSION_STORAGE_KEY, String(v)); } catch (_) {}
    _localVersion = v;
  }

  // ─── Core: fetch server version ───────────────────────────────────────────

  /**
   * _checkVersion() → Promise<void>
   * Polls GET /api/roles-permissions/version.
   * If server version > local, triggers a full reload.
   * On any error: keeps current permissions + logs warning.
   */
  function _checkVersion() {
    if (_inFlight) return Promise.resolve();
    if (!_isLoggedIn()) return Promise.resolve();

    _inFlight = true;

    return fetch(_apiBase() + '/api/roles-permissions/version', {
      method : 'GET',
      headers: _authHeaders(),
    })
    .then(function (res) {
      if (!res.ok) {
        // 401 = logged out on another device; 503 = DB offline.
        // In both cases keep current permissions and retry next cycle.
        console.warn('[PermissionSync 43.7-R2] Version check returned HTTP', res.status, '— keeping current permissions.');
        return;
      }
      return res.json();
    })
    .then(function (data) {
      if (!data || typeof data.version !== 'number') return;

      var serverVersion = data.version;

      // Prime local version on first successful check
      if (_localVersion === -1) {
        _localVersion = _loadStoredVersion();
      }

      if (serverVersion > _localVersion) {
        console.log(
          '[PermissionSync 43.7-R2] 🔄 Version changed:',
          _localVersion, '→', serverVersion,
          '| Reloading permissions...'
        );
        return _reloadPermissions(serverVersion);
      } else {
        // Versions match — no action needed
        console.log('[PermissionSync 43.7-R2] ✅ Permissions current. Version:', serverVersion);
      }
    })
    .catch(function (err) {
      console.warn('[PermissionSync 43.7-R2] Version check failed (keeping current permissions):', err.message);
    })
    .then(function () {
      _inFlight = false;
    });
  }

  // ─── Core: fetch + apply fresh permissions ────────────────────────────────

  /**
   * _reloadPermissions(newVersion) → Promise<void>
   * Fetches full permissions from /api/roles-permissions and applies them
   * to PermissionEngine. Does NOT reload the page.
   */
  function _reloadPermissions(newVersion) {
    return fetch(_apiBase() + '/api/roles-permissions', {
      method : 'GET',
      headers: _authHeaders(),
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      var rolesPermissions = data.rolesPermissions || {};

      // Apply via PermissionEngine (preferred path)
      if (global.PermissionEngine &&
          typeof global.PermissionEngine.applyServerToggles === 'function') {
        // Re-resolve hierarchy base first so removed toggles revert to defaults
        if (typeof global.PermissionEngine._reResolve === 'function') {
          global.PermissionEngine._reResolve();
        }
        global.PermissionEngine.applyServerToggles(rolesPermissions);
      } else {
        console.warn('[PermissionSync 43.7-R2] PermissionEngine not found — cannot apply toggles.');
      }

      // Re-run all UI enforcement guards
      _notifyGuards();

      // Persist new version
      _storeVersion(newVersion !== undefined ? newVersion : (data.version || 0));

      console.log(
        '[PermissionSync 43.7-R2] ✅ Permissions reloaded and applied.',
        '| New version:', _localVersion,
        '| Roles updated:', Object.keys(rolesPermissions).join(', ') || '(none)'
      );
    })
    .catch(function (err) {
      console.warn('[PermissionSync 43.7-R2] Full reload failed (keeping current permissions):', err.message);
    });
  }

  // ─── UI Guard notification ────────────────────────────────────────────────

  /**
   * _notifyGuards() → void
   * After permissions update, re-run any active permission guard layers
   * so the UI immediately reflects the new state (hide/show buttons etc.).
   */
  function _notifyGuards() {
    // DashboardPermissionGuard
    try {
      if (global.DashboardPermissionGuard &&
          typeof global.DashboardPermissionGuard.enforce === 'function') {
        global.DashboardPermissionGuard.enforce();
      }
    } catch (_) {}

    // SettingsPermissionGuard (if present)
    try {
      if (global.SettingsPermissionGuard &&
          typeof global.SettingsPermissionGuard.enforce === 'function') {
        global.SettingsPermissionGuard.enforce();
      }
    } catch (_) {}

    // Dispatch a DOM event so page-level code can hook in if needed
    try {
      global.dispatchEvent(new CustomEvent('tf:permissions:synced'));
    } catch (_) {}
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * start() — Begin the polling cycle.
   * Safe to call multiple times — only one interval runs at a time.
   * Called automatically at module load time (see bottom of file).
   */
  function start() {
    if (_running) return;
    _running = true;

    // Prime the local version from localStorage so the very first poll
    // has a baseline to compare against (avoids false-positive on first check).
    if (_localVersion === -1) {
      _localVersion = _loadStoredVersion();
    }

    // Initial check immediately (catches changes made while the tab was closed)
    _checkVersion();

    _pollTimer = setInterval(function () {
      _checkVersion();
    }, POLL_INTERVAL_MS);

    console.log(
      '[PermissionSync 43.7-R2] ▶ Polling started.',
      '| Interval:', POLL_INTERVAL_MS / 1000 + 's',
      '| Local version:', _localVersion
    );
  }

  /**
   * stop() — Stop the polling cycle.
   * Call on logout / session teardown.
   * Clears local version so the next start() re-primes cleanly.
   */
  function stop() {
    if (_pollTimer !== null) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
    _running      = false;
    _inFlight     = false;
    _localVersion = -1;
    console.log('[PermissionSync 43.7-R2] ■ Polling stopped.');
  }

  /**
   * forceSync() → void
   * Immediately check the server version and reload permissions if stale.
   * Call after: login, user-switch, role-change, permission save (PUT).
   *
   * This is intentionally fire-and-forget — no return value.
   * The internal _inFlight guard prevents double-fetch if polling and
   * forceSync() fire simultaneously.
   */
  function forceSync() {
    console.log('[PermissionSync 43.7-R2] ⚡ forceSync() triggered.');
    _checkVersion();
  }

  /**
   * localVersion() → number
   * Returns the currently cached permissions version on this client.
   * Useful for debugging.
   */
  function localVersion() {
    return _localVersion;
  }

  // ─── Global exposure ──────────────────────────────────────────────────────

  global.PermissionSync = {
    start        : start,
    stop         : stop,
    forceSync    : forceSync,
    localVersion : localVersion,
    POLL_INTERVAL: POLL_INTERVAL_MS,
  };

  // ─── Auto-start on load ───────────────────────────────────────────────────
  // Start polling as soon as the DOM is ready and the user is logged in.
  // If not logged in at load time, the first poll is a no-op (guarded by
  // _isLoggedIn()) and polling will be started again by the login flow via
  // forceSync().

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (_isLoggedIn()) start();
    });
  } else {
    if (_isLoggedIn()) start();
  }

  // ─── Lifecycle event hooks ────────────────────────────────────────────────
  // React to standard TableFlow session events so permission sync mirrors
  // the session lifecycle automatically.

  // Login → start polling + immediate sync
  global.addEventListener('tf:session:restored', function () {
    if (!_running) start();
    else forceSync();
  });

  // Logout → stop polling + clear version baseline
  global.addEventListener('tf:route:logout', function () {
    stop();
  });

  // Role invalidated (PIN login, staff switch) → immediate sync
  global.addEventListener('tf:role:invalidated', function () {
    forceSync();
  });

  // Permissions saved by settings page → immediate sync on other tabs
  global.addEventListener('storage', function (e) {
    if (e.key === VERSION_STORAGE_KEY && e.newValue) {
      // Another tab persisted a newer version — check and apply
      var remoteVersion = parseInt(e.newValue, 10);
      if (!isNaN(remoteVersion) && remoteVersion > _localVersion) {
        console.log('[PermissionSync 43.7-R2] Cross-tab version change detected —', _localVersion, '→', remoteVersion);
        _reloadPermissions(remoteVersion);
      }
    }
  });

  console.log(
    '[PermissionSync 43.7-R2] ✅ Module loaded.',
    '| Auto-start:', _isLoggedIn() ? 'yes' : 'deferred (not logged in)',
    '| Poll interval:', POLL_INTERVAL_MS / 1000 + 's'
  );

}(window));
