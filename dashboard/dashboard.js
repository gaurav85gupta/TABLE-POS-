// ═══════════════════════════════════════════════════════
//  COUNTER — REMOVED (Phase 7B cleanup)
//  All POS / billing logic lives in counter/counter.js.
//  Dashboard is now a pure operational monitoring screen.
//  Navigation to counter is via the top-nav button which
//  opens counter.html in its own page context.
// ═══════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════
//  PHASE 4A — SESSION RECOVERY + CART RESTORE
//  Runs once on page load:
//    1. Crash detection (via TFSession)
//    2. Cart restore if previous session crashed or was abandoned
//    3. Workspace (page) restore
//    4. Token re-validation (background, non-blocking)
// ═══════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════
//  PHASE 4A — SESSION RECOVERY + CART RESTORE
//  Deferred to DOMContentLoaded so ALL showPage() patches (bill-settings
//  at ~line 4478, counter-mode at ~line 4874) are already applied before
//  we try to call showPage().
//
//  Execution order guaranteed:
//    1. Script parse → _renderSummary() runs, cart items restored into
//       selectedItems immediately (no DOM needed for that).
//    2. DOMContentLoaded → tab switch + form field restoration runs with
//       all DOM elements and all showPage patches in place.
// ═══════════════════════════════════════════════════════════════

// Cart restore removed — counter is now a standalone page.

// ── Step 2 (DOMContentLoaded): apply form fields + tab restore ──────────────
// All showPage patches have run by this point.
document.addEventListener('DOMContentLoaded', function _phase4aDOMRestore() {
  if (typeof TFSession === 'undefined') {

    return;
  }


  // ── Workspace (tab) restore ─────────────────────────────────────────────────
  // NOTE: TFSession.getWorkspace() is not available in current session-manager.js.
  // Workspace restore is skipped — session-manager.js does not persist tab state.
  // If tab restore is needed in future, implement TFSession.getWorkspace() in session-manager.js.

  // ── Crash toast ─────────────────────────────────────────────────────────────
  if (window._tf4aCrashToast) {
    setTimeout(function () {
      if (typeof showToast === 'function') {
        showToast('🔄 Previous session restored after unexpected close.', 'info');
      }
    }, 1800);
    window._tf4aCrashToast = false;
  }

  // ── Background token validation (non-blocking) ──────────────────────────────
  // NOTE: TFSession.validateToken() wrapped in safety check — method may not exist
  // in current session-manager.js version.
  var _validatePromise = (typeof TFSession.validateToken === 'function')
    ? TFSession.validateToken()
    : Promise.resolve({ valid: true, offline: false });

  _validatePromise.then(function (result) {
    if (!result.valid && !result.offline) {

      if (typeof TFSession.cleanLogout === 'function') {
        TFSession.cleanLogout('../login/login.html');
      }
    } else {

      // Phase 6A.1: Check subscription status on load + periodically
      _checkSubscriptionStatus();
      // Re-check every 15 minutes for active sessions (legacy lightweight check)
      window._subCheckInterval = setInterval(_checkSubscriptionStatus, 15 * 60 * 1000);

      // Phase 6A.2: TFConfigSync.start() is also called unconditionally from the
      // main DOMContentLoaded init block. This call is kept for safety; start() is
      // idempotent (second call is silently ignored) so there is no double-poll.
      TFConfigSync.start();
    }
  });
});

// Phase 6A.1: Subscription status validator
// Calls /api/subscription/status periodically so expired/suspended
// restaurants cannot keep using the POS on an active session.
var _checkSubscriptionStatus = function _checkSubscriptionStatus() {
  var token = (typeof getToken === 'function') ? getToken() : (localStorage.getItem('tf_token') || '');
  if (!token) { return; }
  var base = (typeof BACKEND_URL !== 'undefined' && BACKEND_URL)
    ? BACKEND_URL
    : (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:3000'
        : window.location.origin);
  fetch(base + '/api/subscription/status', {
    headers: { 'Authorization': 'Bearer ' + token }
  }).then(function(res) {
    if (res.status === 403) {
      return res.json().catch(function() { return {}; }).then(function(data) {
        if (window._subCheckInterval) { clearInterval(window._subCheckInterval); }
        _showSubscriptionBlockScreen(
          data.code || '',
          data.message || 'Your account access has been restricted.',
          data.expiryDate || null
        );
      });
    }
    if (res.ok) {
      return res.json().catch(function() { return {}; }).then(function(data) {

      });
    }
  }).catch(function(e) {

  });
};

// Phase 6A.1: Subscription block screen
// Renders a non-dismissible overlay so expired/suspended
// restaurants cannot continue using the POS.
var _showSubscriptionBlockScreen = function _showSubscriptionBlockScreen(code, message, expiryDate) {
  if (document.getElementById('tf-sub-block-overlay')) { return; }
  var isExpired   = (code === 'SUBSCRIPTION_EXPIRED');
  var isSuspended = (code === 'SUSPENDED');
  var icon    = isExpired ? '⏰' : isSuspended ? '🚫' : '⚠️';
  var heading = isExpired ? 'Subscription Expired' : isSuspended ? 'Account Suspended' : 'Access Restricted';
  var expiryStr = '';
  if (expiryDate) {
    try {
      expiryStr = ' Your access expired on ' +
        new Date(expiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' }) + '.';
    } catch (e) { expiryStr = ''; }
  }
  var overlay = document.createElement('div');
  overlay.id = 'tf-sub-block-overlay';
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:99999;' +
    'display:flex;align-items:center;justify-content:center;' +
    'background:rgba(10,10,20,0.92);backdrop-filter:blur(8px);' +
    'font-family:inherit;';
  var inner = document.createElement('div');
  inner.style.cssText =
    'text-align:center;max-width:420px;padding:40px 32px;' +
    'background:#1a1a2e;border:1px solid rgba(255,255,255,0.08);' +
    'border-radius:20px;box-shadow:0 24px 80px rgba(0,0,0,0.7);';
  var iconEl = document.createElement('div');
  iconEl.style.cssText = 'font-size:56px;margin-bottom:16px;';
  iconEl.textContent = icon;
  var headingEl = document.createElement('div');
  headingEl.style.cssText = 'font-size:22px;font-weight:700;color:#f8fafc;margin-bottom:12px;';
  headingEl.textContent = heading;
  var msgEl = document.createElement('div');
  msgEl.style.cssText = 'font-size:14px;color:#94a3b8;line-height:1.6;margin-bottom:8px;';
  msgEl.textContent = (message || '') + expiryStr;
  var hintEl = document.createElement('div');
  hintEl.style.cssText = 'font-size:12px;color:#64748b;margin-bottom:28px;';
  hintEl.textContent = 'Please contact your administrator to restore access.';
  var btn = document.createElement('button');
  btn.style.cssText =
    'padding:12px 28px;border:none;border-radius:10px;width:100%;' +
    'background:linear-gradient(135deg,#7c3aed,#6d28d9);' +
    'color:#fff;font-size:14px;font-weight:600;cursor:pointer;';
  btn.textContent = 'Sign Out';
  btn.onclick = function() { window._subBlockLogout(); };
  inner.appendChild(iconEl);
  inner.appendChild(headingEl);
  inner.appendChild(msgEl);
  inner.appendChild(hintEl);
  inner.appendChild(btn);
  overlay.appendChild(inner);
  document.body.appendChild(overlay);
};

window._subBlockLogout = function() {
  if (typeof TFSession !== 'undefined' && typeof TFSession.cleanLogout === 'function') {
    TFSession.cleanLogout('../login/login.html');
  } else {
    localStorage.clear();
    window.location.replace('../login/login.html');
  }
};

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  PHASE 6A.2 — TFConfigSync                                              ║
// ║  Real-time restaurant policy/config synchronization for POS clients.    ║
// ║                                                                          ║
// ║  Design:                                                                 ║
// ║   • Polls GET /api/config/live every POLL_INTERVAL ms (default 45 s).   ║
// ║   • On 503 (DB offline) → silent hold; preserves last config.           ║
// ║   • On network error   → silent hold; offline queue unaffected.         ║
// ║   • On suspended/expired → block screen + forced logout.                ║
// ║   • On printEnabled change → updates PRINT_ENABLED live.               ║
// ║   • On printer name change → updates KITCHEN_PRINTER / BILL_PRINTER.   ║
// ║   • Full log trail: fetched / updated / policy-applied / forced-logout. ║
// ║   • start() is idempotent — safe to call multiple times.               ║
// ╚══════════════════════════════════════════════════════════════════════════╝
var TFConfigSync = (function() {
  'use strict';

  // ── Constants ────────────────────────────────────────────────────────────
  var POLL_INTERVAL    = 120 * 1000;  // 120 seconds — reduced from 20s to save CPU on i5 2nd gen
  var STORAGE_KEY      = 'tf_live_config';
  var LOG_PREFIX       = '[TFConfigSync]';

  // ── Internal state ───────────────────────────────────────────────────────
  var _timer           = null;
  var _lastConfig      = null;        // last valid config snapshot
  var _started         = false;
  var _forcedLogout    = false;       // prevent duplicate logout attempts

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _log(level, msg) {
    var ts = new Date().toLocaleTimeString('en-IN', { hour12: false });
    var full = LOG_PREFIX + ' [' + ts + '] ' + msg;
    if (level === 'error') { console.error(full); }
    else if (level === 'warn')  {   }
    else                        {   }
  }

  function _getBaseUrl() {
    if (typeof BACKEND_URL !== 'undefined' && BACKEND_URL) return BACKEND_URL;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000'
      : window.location.origin;
  }

  function _getToken() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || '';
  }

  // Persist last-known-good config so startup can use it before first poll
  function _persistConfig(cfg) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg)); } catch (e) { /* storage full */ }
  }

  function _loadPersistedConfig() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { return null; }
  }

  // ── Policy enforcement ───────────────────────────────────────────────────

  /**
   * Apply all policy gates from a freshly-fetched config snapshot.
   * Called after every successful poll; also called once on startup with
   * the persisted config so stale local data is never trusted on reload.
   *
   * @param {object} cfg  - The parsed /api/config/live response
   * @param {boolean} [isStartup=false]
   */
  function _applyPolicy(cfg, isStartup) {
    if (!cfg) return;

    // ── 1. Suspension check ──────────────────────────────────────────────
    if (cfg.suspended) {
      _log('warn', 'Policy: account SUSPENDED — forcing logout immediately.');
      _forceLogout('SUSPENDED', cfg.message || 'Your account has been suspended. Contact support.', null);
      return;  // nothing else matters
    }

    // ── 2. Subscription expired check ───────────────────────────────────
    if (cfg.expired) {
      _log('warn', 'Policy: subscription EXPIRED — forcing logout immediately.');
      _forceLogout(
        'SUBSCRIPTION_EXPIRED',
        'Subscription expired. Please contact your administrator to renew.',
        cfg.expiryDate || null
      );
      return;
    }

    // ── 3. Print enabled gate ────────────────────────────────────────────
    var newPrintEnabled = !!(cfg.printEnabled);
    if (typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED !== newPrintEnabled) {
      var prev = PRINT_ENABLED;
      PRINT_ENABLED = newPrintEnabled;
      _log('info',
        'Policy: PRINT_ENABLED changed ' + prev + ' → ' + PRINT_ENABLED +
        (PRINT_ENABLED ? ' — printing ACTIVE ✅' : ' — printing BLOCKED 🚫') +
        ' (source: /api/config/live poll, syncedAt=' + (cfg.syncedAt || 'unknown') + ')'
      );
      // Re-render order rows immediately so Bill/KOT buttons reflect the new state
      // without waiting for the 30-second auto-refresh cycle.
      if (typeof loadOrders === 'function') {
        _log('info', 'Policy: triggering loadOrders() to refresh print button visibility.');
        loadOrders();
      }
    } else if (typeof PRINT_ENABLED !== 'undefined') {
      // First sync or no change — still set authoritatively from server
      PRINT_ENABLED = newPrintEnabled;
    }

    // ── 4. Printer name sync ─────────────────────────────────────────────
    if (cfg.kitchenPrinter !== undefined && typeof KITCHEN_PRINTER !== 'undefined') {
      if (KITCHEN_PRINTER !== cfg.kitchenPrinter) {
        _log('info', 'Policy: KITCHEN_PRINTER updated → "' + (cfg.kitchenPrinter || '(auto)') + '"');
        KITCHEN_PRINTER = cfg.kitchenPrinter;
      }
    }
    if (cfg.billPrinter !== undefined && typeof BILL_PRINTER !== 'undefined') {
      if (BILL_PRINTER !== cfg.billPrinter) {
        _log('info', 'Policy: BILL_PRINTER updated → "' + (cfg.billPrinter || '(auto)') + '"');
        BILL_PRINTER = cfg.billPrinter;
      }
    }

    // ── 5. Feature toggles ───────────────────────────────────────────────
    // Online payments — re-apply payment config visibility if changed.
    // BUGFIX: renamed 'prev' → 'prevPayment' to avoid var re-declaration clash
    // with the 'prev' variable already declared in step 3 above. In function
    // scope (var), re-declaring shadows the first and breaks PRINT_ENABLED
    // change detection. Also: removed the undefined guard so the first poll
    // always enforces the live state regardless of startup value.
    if (cfg.features && typeof cfg.features.onlinePaymentsEnabled === 'boolean') {
      var prevPayment = _lastConfig && _lastConfig.features
        ? _lastConfig.features.onlinePaymentsEnabled
        : undefined;
      if (prevPayment !== cfg.features.onlinePaymentsEnabled) {
        _log('info',
          'Policy: onlinePaymentsEnabled → ' +
          (cfg.features.onlinePaymentsEnabled ? 'ON' : 'OFF') +
          (prevPayment === undefined ? ' (first sync)' : ' (changed)') +
          '. Re-applying payment config.'
        );
        if (typeof applyPaymentConfig === 'function') {
          applyPaymentConfig({ onlinePaymentsEnabled: cfg.features.onlinePaymentsEnabled });
        }
        window.ONLINE_PAYMENT_ENABLED = !!(cfg.features.onlinePaymentsEnabled);
      }
    }

    // ── 6. Plan restriction log (informational only) ──────────────────────
    if (!isStartup && _lastConfig && _lastConfig.plan !== cfg.plan) {
      _log('info', 'Policy: plan changed from "' + _lastConfig.plan + '" → "' + cfg.plan + '"');
    }

    if (!isStartup) {
      _log('info',
        'Config applied | print=' + (cfg.printEnabled ? 'on' : 'off') +
        ' | plan=' + (cfg.plan || 'trial') +
        ' | status=' + (cfg.subscriptionStatus || 'unknown') +
        ' | syncedAt=' + (cfg.syncedAt || 'unknown')
      );
    }
  }

  // ── Forced logout ────────────────────────────────────────────────────────

  /**
   * Stop the sync loop, show the block overlay, and redirect to login.
   * Idempotent — calling multiple times is safe.
   */
  function _forceLogout(code, message, expiryDate) {
    if (_forcedLogout) return;
    _forcedLogout = true;

    // Stop further polls immediately
    if (_timer) { clearInterval(_timer); _timer = null; }
    // Also stop Phase 6A.1 legacy interval
    if (window._subCheckInterval) { clearInterval(window._subCheckInterval); window._subCheckInterval = null; }

    _log('warn', 'Forced logout initiated — code: ' + code);

    // Show the existing subscription block screen (already handles UI)
    if (typeof _showSubscriptionBlockScreen === 'function') {
      _showSubscriptionBlockScreen(code, message, expiryDate);
    } else {
      // Fallback: direct redirect
      _log('error', 'Forced logout — _showSubscriptionBlockScreen not found, redirecting directly.');
      if (typeof TFSession !== 'undefined' && typeof TFSession.cleanLogout === 'function') {
        TFSession.cleanLogout('../login/login.html');
      } else {
        localStorage.clear();
        window.location.replace('../login/login.html');
      }
    }
  }

  // ── Core poll ────────────────────────────────────────────────────────────

  function _poll() {
    var token = _getToken();
    if (!token) {
      _log('warn', 'No token found — skipping poll (session ended or not yet logged in).');
      return;
    }

    _log('info', 'Fetching /api/config/live …');

    fetch(_getBaseUrl() + '/api/config/live', {
      method: 'GET',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + token,
      },
    })
    .then(function(res) {
      // 503 = DB offline — hold current state silently
      if (res.status === 503) {
        _log('warn', 'DB offline (503) — holding last-known config. Offline queue unaffected.');
        return null;
      }
      // 401 = token expired — let existing auth handling manage it, skip cycle.
      // 403 = suspended/expired — parse the body and enforce the policy directly.
      // Previously 403 was silently skipped ("just skip this cycle"), which meant
      // a mid-session suspension change was NEVER enforced until the 15-min legacy
      // _checkSubscriptionStatus fired. Now we parse 403 bodies and call _applyPolicy.
      if (res.status === 401 || res.status === 404) {
        _log('warn', 'Config endpoint returned ' + res.status + ' — skipping cycle.');
        return null;
      }
      if (res.status === 403) {
        // Parse the 403 body — it may contain { code, message, suspended, expired }
        return res.json().catch(function() { return null; }).then(function(body) {
          if (!body) return null;
          // Synthesise a minimal config so _applyPolicy can enforce it
          var synth = {
            valid:     false,
            suspended: body.code === 'SUSPENDED',
            expired:   body.code === 'SUBSCRIPTION_EXPIRED',
            message:   body.message || '',
            expiryDate: body.expiryDate || null,
            printEnabled: false,
            features:  { onlinePaymentsEnabled: false },
            syncedAt:  new Date().toISOString(),
          };
          _log('warn', 'Config endpoint returned 403 — code: ' + (body.code || 'unknown') + '. Enforcing policy now.');
          return synth;
        });
      }
      if (!res.ok) {
        _log('warn', 'Config endpoint returned ' + res.status + ' — skipping cycle.');
        return null;
      }
      return res.json().catch(function() { return null; });
    })
    .then(function(cfg) {
      if (!cfg) return;  // offline / skip
      _log('info',
        'Polling received new config — printEnabled=' + cfg.printEnabled +
        ' onlinePayments=' + (cfg.features ? cfg.features.onlinePaymentsEnabled : 'n/a') +
        ' suspended=' + cfg.suspended +
        ' expired=' + cfg.expired +
        ' syncedAt=' + (cfg.syncedAt || 'unknown')
      );
      _applyPolicy(cfg, false);
      _lastConfig = cfg;
      _persistConfig(cfg);
    })
    .catch(function(err) {
      // Network error (no internet, server unreachable) — hold state silently
      _log('warn', 'Network error during poll — holding last-known config. Error: ' + err.message);
    });
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /**
   * start()
   * Begin the periodic config sync loop. Idempotent — safe to call multiple times.
   * Applies persisted config immediately on call so stale local data isn't trusted.
   */
  function start() {
    if (_started) {
      _log('warn', 'start() called again — already running, ignoring.');
      return;
    }
    _started = true;
    _forcedLogout = false;

    // Restore last-known config from localStorage to prevent stale-config usage
    // before the first network poll completes.
    var persisted = _loadPersistedConfig();
    if (persisted) {
      _log('info', 'Startup: applying persisted config (syncedAt=' + (persisted.syncedAt || 'unknown') + ').');
      _lastConfig = persisted;
      _applyPolicy(persisted, true);
    }

    // Immediate first poll (no waiting for interval)
    _poll();

    // Recurring poll every POLL_INTERVAL
    _timer = setInterval(_poll, POLL_INTERVAL);
    _log('info', 'Live config sync started — polling every ' + (POLL_INTERVAL / 1000) + 's.');
  }

  /**
   * stop()
   * Halt the sync loop (e.g. on logout).
   */
  function stop() {
    if (_timer) { clearInterval(_timer); _timer = null; }
    _started = false;
    _log('info', 'Live config sync stopped.');
  }

  /**
   * forceRefresh()
   * Trigger an immediate out-of-schedule poll (e.g. after a settings save).
   */
  function forceRefresh() {
    _log('info', 'Force refresh requested — polling now.');
    _poll();
  }

  /**
   * lastConfig()
   * Returns the most recent successfully-fetched config snapshot, or null.
   */
  function lastConfig() {
    return _lastConfig;
  }

  return {
    start:        start,
    stop:         stop,
    forceRefresh: forceRefresh,
    lastConfig:   lastConfig,
  };
})();

// Expose globally so server-side Electron wrapper or other scripts can call it
window.TFConfigSync = TFConfigSync;

// ── Patch logout() to also stop TFConfigSync ────────────────────────────────
// The real logout() is defined later in dashboard.js; we wrap it here using
// a deferred approach so both the original and our patch coexist safely.
document.addEventListener('DOMContentLoaded', function _tfcs_patchLogout() {
  var _originalLogout = window.logout;
  window.logout = function() {
    TFConfigSync.stop();
    if (typeof _originalLogout === 'function') { _originalLogout.apply(this, arguments); }
  };
});

// ═══════════════════════════════════════
//  CONFIG — loaded from backend on init
//  No API keys, URLs, or passwords are
//  hardcoded here. Everything loads from
//  GET /api/settings at runtime.
// ═══════════════════════════════════════
let CONFIG = {};

// ╔══════════════════════════════════════════════════════════════╗
// ║  PRINT_ENABLED — SINGLE SOURCE OF TRUTH for all print logic  ║
// ║  • Loaded from MongoDB via GET /api/settings on page load    ║
// ║  • Written by Superadmin toggle → PATCH /admin/restaurant/:id║
// ║  • Every print path checks this before any QZ/print action   ║
// ║  • NEVER set this to true manually/hardcoded anywhere        ║
// ╚══════════════════════════════════════════════════════════════╝
let PRINT_ENABLED = false;
// ── ONLINE_PAYMENT_ENABLED — live-enforced by TFConfigSync via /api/config/live ──
// Mirrors the server-side onlinePaymentsEnabled setting. Set to false by default;
// overwritten by TFConfigSync._applyPolicy on every poll. All payment paths that
// gate on this must check window.ONLINE_PAYMENT_ENABLED, not just the Razorpay UI.
window.ONLINE_PAYMENT_ENABLED = false;
// ── Printer selection — set by superadmin, loaded from GET /api/settings ──
// Empty string = fall back to first available QZ printer (legacy behaviour).
let KITCHEN_PRINTER = '';  // used by sendToPrinterKOT()
let BILL_PRINTER    = '';  // used by printBill()
// ── AUTH HELPER FALLBACKS ───────────────────────────────────────────────────
// If shared/auth.js failed to load (wrong path, 404, or deployment lag),
// define minimal local versions so dashboard.js never crashes on startup.
// When auth.js IS loaded correctly these if-guards are never entered.
if (typeof getToken       === 'undefined') window.getToken       = function() { return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || ''; };
if (typeof getAuthToken   === 'undefined') window.getAuthToken   = function() { var t=getToken(); if(!t) return ''; else return t; };
if (typeof getUser        === 'undefined') window.getUser        = function() { try { return JSON.parse(localStorage.getItem('tf_user')||'null'); } catch(e){ return null; } };
if (typeof getRole        === 'undefined') window.getRole        = function() { try { return localStorage.getItem('role')||(JSON.parse(localStorage.getItem('tf_user')||'null')||{}).role||''; } catch(e){ return ''; } };
if (typeof redirectToLogin=== 'undefined') window.redirectToLogin= function() { window.location.replace('../login/login.html'); };
if (typeof tfApiBase      === 'undefined') window.tfApiBase      = function() { if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE; return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') ? 'http://localhost:3000' : window.location.origin; };
if (typeof tfGet          === 'undefined') window.tfGet          = function(url) { return fetch(url, { headers: { 'Content-Type':'application/json', 'Authorization':'Bearer '+getToken() } }); };
// ── END AUTH HELPER FALLBACKS ───────────────────────────────────────────────

// BACKEND_URL — uses shared/auth.js TF_API_BASE when available, computes directly as fallback.
// This makes dashboard.js resilient even if auth.js fails to load or loads late.
const BACKEND_URL = tfApiBase();   // delegate to shared/api.js
// Settings page password — removed (settings UI removed in Phase 4)

// ── Phase 63.0: initDashboard — startup bundle (single round trip) ────────────
// Fetches settings + today's orders in one call via GET /api/startup-bundle.
// Falls back to loadSettings() on any error or non-ok response.
// ─── PHASE 64.0: SSE CONNECTION ────────────────────────────────────────────
// Connects to /api/analytics/events (manager+ endpoint) and listens for
// order:created and order:updated events to update the dashboard in real-time.
// 30s polling is preserved as automatic fallback when SSE is unavailable.
function initSse() {
  // Prevent duplicate connections
  if (window._dashboardSse && window._dashboardSse.readyState !== EventSource.CLOSED) {

    return;
  }

  const token = (typeof getToken === 'function')
    ? getToken()
    : (localStorage.getItem('tf_token') || '');

  if (!token) {

    return;
  }

  const url = BACKEND_URL + '/api/analytics/events?token=' + encodeURIComponent(token);
  const es  = new EventSource(url);
  window._dashboardSse = es;

  es.addEventListener('order:created', function (e) {
    try {
      const data = JSON.parse(e.data);
      if (!data.order) return;
      const incomingId = data.order['order id'] || data.order['order_id'] || '';
      const idx = allOrders.findIndex(o =>
        (o['order id'] || o['order_id']) === incomingId
      );
      if (idx >= 0) {
        allOrders[idx] = data.order;
      } else {
        allOrders.unshift(data.order);
      }
      renderAll(); updateStats(); updateSalesStats();
    } catch (err) {

    }
  });

  es.addEventListener('order:updated', function (e) {
    try {
      const data = JSON.parse(e.data);
      if (!data.order) return;
      const incomingId = data.order['order id'] || data.order['order_id'] || '';
      const idx = allOrders.findIndex(o =>
        (o['order id'] || o['order_id']) === incomingId
      );
      if (idx >= 0) {
        allOrders[idx] = data.order;
        renderAll(); updateStats(); updateSalesStats();
      }
      // idx < 0 → order not in local list → 30s poll will catch it
    } catch (err) {

    }
  });

  es.addEventListener('ping', function () {
    // Heartbeat — connection alive, no action needed
  });

  es.onerror = function () {

    // autoRefreshInterval (setInterval loadOrders 30s) still running — automatic graceful degradation
  };

}

async function initDashboard() {
  try {
    const res = await tfGet(BACKEND_URL + '/api/startup-bundle');

    if (res.status === 503) {
      allOrders = [];
      renderAll(); updateStats(); updateSalesStats();
      showToast('⚠ Database offline — no orders available', 'error');
      return;
    }

    if (!res.ok) {

      loadSettings();
      return;
    }

    const data = await res.json();

    // Apply settings — same logic as loadSettings()
    const s = data.settings || {};
    CONFIG = {
      n8nUrl:         s.n8nUrl         || '',
      orderWebhook:   s.orderWebhook   || '',
      confirmWebhook: s.confirmWebhook || '',
      prepareWebhook: (s.webhooks && s.webhooks.prepare) || s.prepareWebhook || '',
      cancelWebhook:  (s.webhooks && s.webhooks.cancel)  || '',
      menuApi:        s.menuApi        || '',
      menuApiKey:     s.menuApiKey     || '',
      menuWebhook:    s.menuWebhook    || '',
    };
    PRINT_ENABLED   = !!(s.autoPrintEnabled);
    KITCHEN_PRINTER = s.kitchenPrinter || '';
    BILL_PRINTER    = s.billPrinter    || '';


    // Derive webhook URLs
    if (!CONFIG.confirmWebhook && CONFIG.n8nUrl) CONFIG.confirmWebhook = CONFIG.n8nUrl + '/webhook/cash-confirm';
    if (!CONFIG.orderWebhook   && CONFIG.n8nUrl) CONFIG.orderWebhook   = CONFIG.n8nUrl + '/webhook/new-order';
    if (!CONFIG.prepareWebhook && CONFIG.n8nUrl) CONFIG.prepareWebhook = CONFIG.n8nUrl + '/webhook/prepare-order';

    // Apply orders — same normalization as loadOrders()
    const raw = data.orders || [];
    allOrders = raw.map(o => {
      const customerName   = o.customer       || '';
      const contactPhone   = o.phone          || '';
      const foodItems      = o.items          || '';
      const billTotal      = o.amount         || 0;
      const paymentMethod  = o.payment_method || '';
      const timestamp      = o.created_at     || '';
      const rawPaymentStatus   = (o.payment_status || '').trim();
      const rawLifecycleStatus = (o.status         || '').trim();
      const paymentStatus =
        (rawPaymentStatus.toLowerCase() === 'paid' ||
         (rawLifecycleStatus.toLowerCase() === 'paid' && !rawPaymentStatus))
          ? 'Paid'
          : 'Unpaid';
      const kitchenStatus =
        rawLifecycleStatus.toLowerCase() === 'paid'
          ? 'Confirmed'
          : (rawLifecycleStatus || 'Pending');

      return {
        _id:              o._id              || '',
        _row:             o.id               || '',
        name:             customerName,
        contact:          contactPhone,
        'table number':   o.table            || '',
        food:             foodItems,
        orderItems:       Array.isArray(o.orderItems) ? o.orderItems : [],
        'order id':       o.id               || '',
        'order_id':       o.id               || '',
        total_bill:       String(billTotal),
        'payment status': paymentStatus,
        'kitchen status': kitchenStatus,
        'payment method': paymentMethod,
        'transition id':  '',
        order_source:     o.source           || '',
        order_time:       timestamp,
        created_at:       timestamp,
        billPrinted:      o.billPrinted === true || paymentStatus === 'Paid',
        billingSnapshot:  o.billingSnapshot || null,
      };
    });

    allOrders.sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return (b._id > a._id ? 1 : b._id < a._id ? -1 : 0);
    });

    renderAll(); updateStats(); updateSalesStats();
    initSse(); // Phase 64.0: connect SSE after successful bundle load

  } catch (err) {
    console.error('[initDashboard]', err);
    loadSettings(); // fallback
  }
}

// ─── LOAD SETTINGS FROM BACKEND ────────
async function loadSettings() {
  try {
    const res = await tfGet(BACKEND_URL + '/api/settings');
    if (!res.ok) {  return; }
    const data = await res.json();
    if (!data) return;

    CONFIG = {
      // Operational fields — consumed by order webhooks and n8n flows
      n8nUrl:         data.n8nUrl         || '',
      orderWebhook:   data.orderWebhook   || '',   // n8n webhook for new counter orders
      confirmWebhook: data.confirmWebhook || '',
      prepareWebhook: (data.webhooks && data.webhooks.prepare) || data.prepareWebhook || '',
      cancelWebhook:  (data.webhooks && data.webhooks.cancel)  || '',
      // ── Phase 4 DEPRECATED — kept for migration safety only ──────────────
      // These are no longer used by the menu system. Menu data now comes from
      // GET /api/menu (MongoDB). These fields remain in CONFIG so any legacy
      // code paths that still reference them do not throw undefined errors.
      // Remove in a future cleanup phase once all restaurants have migrated.
      menuApi:        data.menuApi        || '',
      menuApiKey:     data.menuApiKey     || '',
      menuWebhook:    data.menuWebhook    || '',
    };

    // ── PRINT_ENABLED: load from MongoDB, single source of truth ─────────────
    // Written by superadmin (PATCH /admin/restaurant/:id → Settings.autoPrintEnabled).
    // Read here from GET /api/settings. All print functions check PRINT_ENABLED
    // before attempting any QZ Tray connection or print job.
    PRINT_ENABLED   = !!(data.autoPrintEnabled);
    KITCHEN_PRINTER = data.kitchenPrinter || '';
    BILL_PRINTER    = data.billPrinter    || '';


    // Derive webhook URLs if only n8nUrl present
    // NOTE: orders are read from GET /api/orders (Mongo) — no Sheet URL needed.
    if (!CONFIG.confirmWebhook && CONFIG.n8nUrl) CONFIG.confirmWebhook = CONFIG.n8nUrl + '/webhook/cash-confirm';
    if (!CONFIG.orderWebhook   && CONFIG.n8nUrl) CONFIG.orderWebhook   = CONFIG.n8nUrl + '/webhook/new-order';
    if (!CONFIG.prepareWebhook && CONFIG.n8nUrl) CONFIG.prepareWebhook = CONFIG.n8nUrl + '/webhook/prepare-order';

    // Payment config handled by counter.js (standalone page)

    // ── Kick off data load now that CONFIG is set ──
    // [DASHBOARD MENU REMOVED] loadMenuItems() no longer called on startup for the menu page.
    // Menu data (MENU[]) is still loaded on-demand by the Edit Order Modal (EOM) via eomLoadMenu().
    loadOrders();

  } catch(err) {
    console.error('Error loading settings:', err);
    loadOrders(); // still attempt order load even if settings fetch fails
  }
}

// ═══════════════════════════════════════
//  PAGE NAVIGATION
// ═══════════════════════════════════════
function showPage(name) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.sidebar-nav-btn').forEach(b => b.classList.remove('active'));

  const page = document.getElementById('page-' + name);
  if (page) page.classList.add('active');

  const btn = document.getElementById('nav-' + name);
  if (btn) btn.classList.add('active');

  // [MENU MODULE REDIRECT ENABLED] Menu is a standalone module at /menu/menu.html
  // Dashboard no longer contains any embedded menu UI (Phase 7G cleanup).
  if (name === 'menu') {

    window.location.href = '../menu/menu.html';
    return;
  }
  // counter is now counter.html (standalone page)
  if (name === 'dashboard') {} // data already loaded
  // Phase 7J.1: CRM and Reports now live in the Intelligence module
  if (name === 'customers' || name === 'reports') {

    window.location.href = '../intelligence/intelligence.html';
    return;
  }

  // Phase 4A: persist active page so it survives Electron restart
  if (typeof TFSession !== 'undefined' && TFSession.saveWorkspaceDebounced) {
    TFSession.saveWorkspaceDebounced(name);

  }
}

// ═══════════════════════════════════════
//  ORDERS STATE
// ═══════════════════════════════════════
let allOrders     = [];
let currentFilter = 'all';
let autoRefreshInterval = null;
let selectedDate  = getTodayStr();

// FIX (audit): "today" and per-order date matching must use IST, not the
// browser/OS local timezone. Previously this used d.getFullYear()/getMonth()/
// getDate(), which read the LOCAL clock of whatever machine the dashboard is
// open on. Reports/Analytics/Intelligence on the server always compute "today"
// in IST (Asia/Kolkata). If a cashier's PC/browser is set to a non-IST
// timezone (or just drifted), Dashboard and Reports could disagree on which
// day an order falls into — most visibly for orders placed in the evening/
// night IST. Using Intl.DateTimeFormat with timeZone: 'Asia/Kolkata' pins
// the day boundary to IST regardless of the local machine's clock/timezone.
function _istDateStr(dateInput) {
  // en-CA locale formats as YYYY-MM-DD, which is exactly the key format
  // already used everywhere else in this file (selectedDate, dateStr, etc).
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(dateInput);
}

function getTodayStr() {
  return _istDateStr(new Date());
}

function orderMatchesDate(order, dateStr) {
  // Primary: use created_at ISO date set during Mongo normalisation in loadOrders
  if (order.created_at) {
    const d = new Date(order.created_at);
    if (!isNaN(d.getTime())) {
      return _istDateStr(d) === dateStr;
    }
  }
  // Fallback: legacy numeric-timestamp orderId (Sheet-era data still in allOrders during transition)
  const orderId = order['order id'] || order['order_id'] || '';
  const ts = parseInt(orderId.toString().replace(/[^\d]/g,''), 10);
  if (!isNaN(ts) && ts > 1_000_000_000_000) {
    const d = new Date(ts);
    return _istDateStr(d) === dateStr;
  }
  return true;
}

function onDateChange(val) {
  selectedDate = val || getTodayStr();
  loadOrders(selectedDate);
}

// ═══════════════════════════════════════
//  LOGIN
// ═══════════════════════════════════════
function doLogin() {
  const u = document.getElementById('login-user').value.trim();
  const p = document.getElementById('login-pass').value.trim();
  // Credentials are fixed; never loaded from CONFIG or exposed via any API
  if (u === 'admin' && p === 'admin@royal') {
    // Store a demo token so /api/settings calls are authenticated
    if (!localStorage.getItem('tf_token')) {
      localStorage.setItem('tf_token', 'demo_jwt_token_' + Date.now());
      localStorage.setItem('tf_user', JSON.stringify({ email: 'admin', restaurant_id: 'demo_rest_001', restaurant_name: 'Royal Cafe' }));
    }
    document.getElementById('login-screen').style.display = 'none';
    document.getElementById('app').style.display = 'flex';
    selectedDate = getTodayStr();
    document.getElementById('sales-date-input').value = selectedDate;
    // Load settings + orders in a single bundle call (Phase 63.0)
    initDashboard();
    startAutoRefresh();
  } else {
    const err = document.getElementById('login-error');
    err.style.display = 'block';
  }
}

document.getElementById('login-pass').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

function logout() {

  // Stop polling before teardown so no requests fire during redirect
  if (autoRefreshInterval) {
    clearInterval(autoRefreshInterval);
    autoRefreshInterval = null;
  }
  // Phase 64.1: Close SSE connection on logout
  if (window._dashboardSse) {
    try { window._dashboardSse.close(); } catch (_) {}
    window._dashboardSse = null;
  }
  // Phase 4A: TFSession.cleanLogout clears session + workspace + cart + crash flag
  // then redirects. Guard against double-call with a flag.
  if (window._tfLogoutInProgress) return;
  window._tfLogoutInProgress = true;
  if (typeof TFSession !== 'undefined' && TFSession.cleanLogout) {
    TFSession.cleanLogout('../login/login.html');
  } else {
    // Fallback (session-manager not loaded)
    if (typeof clearSession   === 'function') clearSession();
    if (typeof clearSaSession === 'function') clearSaSession();

    window.location.replace('../login/login.html');
  }
}

// Phase 64.1: SSE handles real-time updates.
// Polling reduced to 5-minute safety net — catches any SSE-missed events.
var AUTO_REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

function startAutoRefresh() {
  autoRefreshInterval = setInterval(loadOrders, AUTO_REFRESH_INTERVAL_MS);
}

// Phase 64.1: SSE reconnect on tab restore
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible') {
    // Tab wapas visible — SSE check karo
    if (!window._dashboardSse ||
        window._dashboardSse.readyState === EventSource.CLOSED) {

      initSse();
    }
    // Immediate poll bhi karo — SSE down hone pe missed updates catch
    loadOrders();
  }
});

// ═══════════════════════════════════════════════════════════════
//  Phase 6D.1: BroadcastSync inbound listeners
//  Reacts to events emitted by kitchen.js or intelligence.js
//  on OTHER tabs/windows, instantly triggering a dashboard reload
//  instead of waiting for the 30-second poll cycle.
//
//  ROOT CAUSE FIX: Previously this IIFE ran at parse-time, before
//  eventbus.js had executed. The "eventBus not found" guard would
//  exit immediately and NO listeners were ever registered — that is
//  why realtime updates never reached the dashboard.
//  Fix: inner logic deferred to DOMContentLoaded (same pattern used
//  elsewhere in this file), guaranteeing eventBus exists when we wire.
// ═══════════════════════════════════════════════════════════════
(function _attachDashboardRealtimeListeners() {

  function _attach() {
    // Guard: eventBus must be available (loaded from shared/eventbus.js)
    if (typeof eventBus === 'undefined') {

      return;
    }

    // Events that should trigger an immediate dashboard data refresh.
    // These are emitted by kitchen.js/intelligence.js via eventBus, then
    // forwarded here by broadcast-sync.js's BroadcastChannel bridge.
    var DASHBOARD_REACT_EVENTS = [
      'ORDER_PREPARED',   // kitchen marked order prepared → update strip status
      'ORDER_UPDATED',    // any order edit → refresh order list
      'ORDER_CANCELLED',  // cancellation → remove from new orders queue
      'PAYMENT_SUCCESS',  // payment confirmed → update revenue stats
      'CONFIG_UPDATED',   // settings changed → reload CONFIG-dependent UI
    ];

    DASHBOARD_REACT_EVENTS.forEach(function (evtName) {
      eventBus.on(evtName, function (payload) {

        // Skip events that originated from THIS dashboard tab — those already
        // trigger loadOrders() inside the action functions (prepareOrder, etc.)
        // and re-fetching would double the API call.
        if (payload && payload._source === 'dashboard') {

          return;
        }

        _dashboardRealtimeReload();
      });
    });

    // ORDER_CREATED: new order from kitchen counter or another tab
    eventBus.on('ORDER_CREATED', function (payload) {

      if (payload && payload._source === 'dashboard') {

        return;
      }

      _dashboardRealtimeReload();
    });

    // Phase 7H.7 — Invoice ↔ Dashboard Realtime Link Listeners
    // These update dashboard rows and the open drawer without a full loadOrders() call.
    // INVOICE_FINALIZED: emitted by OrderInvoiceLinkEngine when an invoice is created.
    //   → Updates the order row (shows Reprint btn, hides Bill btn) and refreshes
    //     the open drawer's invoice section if the same orderId is showing.
    // INVOICE_REPRINT_SYNCED: emitted after every reprint via reprintOrderFromDashboard.
    //   → Updates the print count badge and reprint history in the open drawer.
    // INVOICE_PAYMENT_SYNCED: emitted when payment status changes on a finalized invoice.
    //   → Refreshes payment status in the open drawer.
    // ──────────────────────────────────────────────────────────────────────────

    eventBus.on('INVOICE_FINALIZED', function (payload) {
      if (!payload || !payload.orderId) return;


      // 1. Mark billPrinted=true in allOrders so Reprint btn appears after next render
      if (typeof allOrders !== 'undefined') {
        var _fo = allOrders.find(function (o) {
          return (o['order id'] || o['order_id']) === payload.orderId;
        });
        if (_fo && !_fo.billPrinted) {
          _fo.billPrinted = true;

        }
      }
      if (window.orderMap && window.orderMap[payload.orderId]) {
        window.orderMap[payload.orderId].billPrinted = true;
      }

      // 2. Re-render rows (lightweight — avoids full API round trip)
      if (typeof renderAll === 'function') renderAll();

      // 3. Refresh open drawer if it's showing the same order
      var _odTitle = document.getElementById('od-header-title');
      if (_odTitle) {
        var _drawerId = (_odTitle.textContent || '').replace('#', '').trim();
        if (payload.orderId.slice(-8) === _drawerId) {
          var _drawerOrder = window.orderMap && window.orderMap[payload.orderId];
          if (_drawerOrder) {
            var _odInvSection = document.getElementById('od-invoice-section');
            if (_odInvSection) {
              _populateDrawer(_drawerOrder);

            }
          }
        }
      }
    });

    eventBus.on('INVOICE_REPRINT_SYNCED', function (payload) {
      if (!payload || !payload.orderId) return;


      var _odTitle2 = document.getElementById('od-header-title');
      if (_odTitle2) {
        var _drawerId2 = (_odTitle2.textContent || '').replace('#', '').trim();
        if (payload.orderId.slice(-8) === _drawerId2) {
          var _drawerOrder2 = window.orderMap && window.orderMap[payload.orderId];
          if (_drawerOrder2) {
            _populateDrawer(_drawerOrder2);

          }
        }
      }
    });

    eventBus.on('INVOICE_PAYMENT_SYNCED', function (payload) {
      if (!payload || !payload.orderId) return;

      var _odTitle3 = document.getElementById('od-header-title');
      if (_odTitle3) {
        var _drawerId3 = (_odTitle3.textContent || '').replace('#', '').trim();
        if (payload.orderId.slice(-8) === _drawerId3) {
          var _drawerOrder3 = window.orderMap && window.orderMap[payload.orderId];
          if (_drawerOrder3) {
            _populateDrawer(_drawerOrder3);
          }
        }
      }
    });
    // ── END Phase 7H.7 live listeners ────────────────────────────────────────

    // ── Phase 7H.10 — Payment Lifecycle Engine listeners ────────────────────
    // payment:success  → update payment badge, revenue stats, open drawer
    // payment:partial  → update payment badge to 🟡 Partial in open drawer
    // payment:refunded → update payment badge to 🔵 Refunded
    // payment:failed   → toast + badge to 🔴 Failed (no revenue change)

    eventBus.on('payment:success', function (payload) {
      if (!payload) return;
      var _ordId = payload.orderId;

      // 1. Update in-memory allOrders row with paid status
      if (typeof allOrders !== 'undefined' && _ordId) {
        var _psOrd = allOrders.find(function (o) { return (o['order id'] || o['order_id']) === _ordId; });
        if (_psOrd) {
          _psOrd['payment status'] = 'Paid';
          _psOrd.paymentLifecycle  = payload.paymentLifecycle || null;
          _psOrd.paidAmount        = payload.paidAmount       || 0;

        }
      }
      if (window.orderMap && _ordId && window.orderMap[_ordId]) {
        window.orderMap[_ordId]['payment status'] = 'Paid';
        window.orderMap[_ordId].paymentLifecycle  = payload.paymentLifecycle || null;
      }

      // 2. Re-render dashboard rows + stats (lightweight, no API round trip)
      if (typeof renderAll === 'function') renderAll();
      if (typeof updateStats === 'function') updateStats();
      if (typeof updateSalesStats === 'function') updateSalesStats();

      // 3. Refresh open drawer if it's showing the same order
      var _psTitle = document.getElementById('od-header-title');
      if (_psTitle && _ordId) {
        var _psDId = (_psTitle.textContent || '').replace('#', '').trim();
        if (_ordId.slice(-8) === _psDId) {
          var _psDrawer = window.orderMap && window.orderMap[_ordId];
          if (_psDrawer) _populateDrawer(_psDrawer);

        }
      }

      // 4. Revenue update log

    });

    // ── FIX (dine-in settle not reflecting on dashboard) ────────────────────
    // Table/dine-in settlement (counter.js confirmSettlement for table orders)
    // emits the legacy uppercase 'PAYMENT_SUCCESS' event, NOT 'payment:success'.
    // Previously PAYMENT_SUCCESS only triggered a search-index rebuild
    // (Phase 7H.6, _rebuildOnDashboardEvent) — it never updated allOrders or
    // re-rendered the orders table, so the dashboard kept showing "Unpaid"
    // until the next 30s auto-refresh. Mirror the payment:success handling
    // here so dine-in settlements reflect immediately.
    eventBus.on('PAYMENT_SUCCESS', function (payload) {
      if (!payload) return;
      var _psuOrdId = payload.orderId;
      if (!_psuOrdId) return;

      if (typeof allOrders !== 'undefined') {
        var _psuOrd = allOrders.find(function (o) { return (o['order id'] || o['order_id']) === _psuOrdId; });
        if (_psuOrd) {
          _psuOrd['payment status'] = 'Paid';
          if (payload.paymentMethod || payload.payment_method) {
            _psuOrd['payment method'] = payload.paymentMethod || payload.payment_method;
          }

        }
      }
      if (window.orderMap && window.orderMap[_psuOrdId]) {
        window.orderMap[_psuOrdId]['payment status'] = 'Paid';
      }

      if (typeof renderAll === 'function') renderAll();
      if (typeof updateStats === 'function') updateStats();
      if (typeof updateSalesStats === 'function') updateSalesStats();
    });

    eventBus.on('payment:partial', function (payload) {
      if (!payload) return;
      var _ppOrdId = payload.orderId;

      // Update in-memory order with partial status
      if (typeof allOrders !== 'undefined' && _ppOrdId) {
        var _ppOrd = allOrders.find(function (o) { return (o['order id'] || o['order_id']) === _ppOrdId; });
        if (_ppOrd) { _ppOrd['payment status'] = 'Partial'; _ppOrd.paidAmount = payload.paidAmount || 0; }
      }
      if (window.orderMap && _ppOrdId && window.orderMap[_ppOrdId]) {
        window.orderMap[_ppOrdId]['payment status'] = 'Partial';
      }

      // Refresh open drawer only — no full re-render for partial
      var _ppTitle = document.getElementById('od-header-title');
      if (_ppTitle && _ppOrdId) {
        var _ppDId = (_ppTitle.textContent || '').replace('#', '').trim();
        if (_ppOrdId.slice(-8) === _ppDId) {
          var _ppDrawer = window.orderMap && window.orderMap[_ppOrdId];
          if (_ppDrawer) _populateDrawer(_ppDrawer);
        }
      }
    });

    eventBus.on('payment:refunded', function (payload) {
      if (!payload || !payload.orderId) return;

      if (typeof allOrders !== 'undefined') {
        var _prOrd = allOrders.find(function (o) { return (o['order id'] || o['order_id']) === payload.orderId; });
        if (_prOrd) _prOrd['payment status'] = 'Refunded';
      }
      if (window.orderMap && window.orderMap[payload.orderId]) {
        window.orderMap[payload.orderId]['payment status'] = 'Refunded';
      }
      if (typeof renderAll === 'function') renderAll();
    });

    eventBus.on('payment:failed', function (payload) {
      if (!payload) return;

    });
    // ── END Phase 7H.10 payment lifecycle listeners ──────────────────────────

    // Diagnostic: confirm BroadcastSync channel is open
    if (typeof BroadcastSync !== 'undefined') {

    } else {

    }

  }

  // Defer to DOMContentLoaded so eventbus.js has definitely executed.
  // If DOM is already ready (scripts at end of <body>), run synchronously.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _attach);
  } else {
    _attach();
  }

})();

// ── Debounced realtime reload — prevents burst API calls ─────────────────
// If multiple broadcast events arrive at once (e.g. kitchen confirms + prepares
// in quick succession), we coalesce them into a single loadOrders() call.
var _dashboardRTReloadTimer = null;
function _dashboardRealtimeReload() {
  if (_dashboardRTReloadTimer) return; // already queued
  _dashboardRTReloadTimer = setTimeout(function () {
    _dashboardRTReloadTimer = null;
    loadOrders();
  }, 350);
}

// ═══════════════════════════════════════
//  LOAD ORDERS  — Mongo-backed API only
// ═══════════════════════════════════════

/**
 * _normFoodStr(food)
 * Normalizes order.food to a plain comma-separated string regardless of shape.
 *
 * order.food can arrive as:
 *   • string  — "Butter Naan x2, Dal Makhani x1"    (legacy flat format)
 *   • Array<string> — ["Butter Naan x2","Dal x1"]   (intermediate format)
 *   • Array<object> — [{name,qty,price,...}, ...]    (new structured format)
 *   • undefined / null / anything else
 *
 * Always returns a string safe for .replace() / .split(',').
 */
function _normFoodStr(food) {
  if (!food) return '';
  if (typeof food === 'string') return food;
  if (Array.isArray(food)) {
    return food.map(function (item) {
      if (!item) return '';
      if (typeof item === 'string') return item.trim();
      // Structured item object — build "Name xQty" label
      var name = item.name || item.item || item.title || '';
      var qty  = item.qty  || item.quantity || item.count || 1;
      var size = item.size || item.variant  || '';
      var label = name + (size ? ' (' + size + ')' : '') + (qty > 1 ? ' x' + qty : '');
      return label.trim();
    }).filter(Boolean).join(', ');
  }
  // Fallback — coerce to string
  return String(food);
}

async function loadOrders(dateStr) {
  // If a specific date is requested, pass from/to so the server filters at DB level.
  // For today (or no date), use the startup-bundle path or plain /api/orders —
  // both already default to today on the server side.
  try {
    var _fetchDate = dateStr || selectedDate || getTodayStr();
    var _url;
    if (_fetchDate && _fetchDate !== getTodayStr()) {
      // Past date — build from/to as IST day boundaries converted to UTC ISO strings.
      // IST = UTC+5:30. Orders stored in UTC, so "2026-06-25" IST =
      // 2026-06-24T18:30:00.000Z to 2026-06-25T18:29:59.999Z UTC.
      var _IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
      var _parts = _fetchDate.split('-');
      var _istMidnight = new Date(Date.UTC(
        parseInt(_parts[0], 10),
        parseInt(_parts[1], 10) - 1,
        parseInt(_parts[2], 10),
        0, 0, 0, 0
      ));
      var _fromUTC = new Date(_istMidnight.getTime() - _IST_OFFSET_MS);
      var _toUTC   = new Date(_istMidnight.getTime() - _IST_OFFSET_MS + 24 * 60 * 60 * 1000 - 1);
      _url = BACKEND_URL + '/api/orders?from=' + encodeURIComponent(_fromUTC.toISOString()) + '&to=' + encodeURIComponent(_toUTC.toISOString());
    } else {
      _url = BACKEND_URL + '/api/orders';
    }
    const res = await tfGet(_url);

    if (res.status === 503) {
      // DB offline — show empty state, do NOT fall back to demo
      allOrders = [];
      renderAll();
      updateStats();
      updateSalesStats();
      showToast('⚠ Database offline — no orders available', 'error');
      return;
    }

    if (!res.ok) {
      console.error('[loadOrders] HTTP', res.status);
      allOrders = [];
      renderAll();
      updateStats();
      updateSalesStats();
      return;
    }

    const data = await res.json();
    const raw  = data.orders || [];

    // Normalise Mongo payload → field shape used by renderCard / updateStats.
    // Server's formatOrder() always sends canonical fields:
    // customer, phone, table, items, amount, payment_method, payment_status,
    // source, status, created_at, id, _id.
    allOrders = raw.map(o => {
      // All fields are canonical — no legacy alias resolution needed.
      const customerName   = o.customer       || '';
      const contactPhone   = o.phone          || '';
      const foodItems      = o.items          || '';
      const billTotal      = o.amount         || 0;
      const paymentMethod  = o.payment_method || '';
      const timestamp      = o.created_at     || '';
      const rawPaymentStatus   = (o.payment_status || '').trim();
      const rawLifecycleStatus = (o.status         || '').trim();
      // paymentStatus and kitchen status are fully independent dimensions.
      // paymentStatus: driven by rawPaymentStatus (canonical) only.
      // kitchenStatus: driven by rawLifecycleStatus — 'Paid' can no longer appear here
      //   because the server now only writes paymentStatus when marking Paid.
      //   Legacy compat: if an old record has status='Paid' with no paymentStatus, honour it.
      const paymentStatus =
        (rawPaymentStatus.toLowerCase() === 'paid' ||
         (rawLifecycleStatus.toLowerCase() === 'paid' && !rawPaymentStatus))
          ? 'Paid'
          : 'Unpaid';
      // Kitchen status: 'Paid' never appears here in new records.
      // Legacy compat: if an old record still has status='Paid', treat kitchen as 'Confirmed'
      // so the Prepared button remains available rather than hiding all actions.
      const kitchenStatus =
        rawLifecycleStatus.toLowerCase() === 'paid'
          ? 'Confirmed'
          : (rawLifecycleStatus || 'Pending');

      return {
        _id:              o._id              || '',
        _row:             o.id               || '',   // fallback card uid
        name:             customerName,
        contact:          contactPhone,
        'table number':   o.table            || '',
        food:             foodItems,
        // ── FIX-BILL-1: preserve structured item array so generateBill can show
        //    individual prices. Without this, orderItems was stripped here and
        //    printBillForOrder fell back to food-string parsing with price:0.
        orderItems:       Array.isArray(o.orderItems) ? o.orderItems : [],
        'order id':       o.id               || '',
        'order_id':       o.id               || '',
        total_bill:       String(billTotal),
        'payment status': paymentStatus,    // Paid | Unpaid — payment dimension only
        'kitchen status': kitchenStatus,    // Pending | Confirmed | Prepared | Cancelled
        'payment method': paymentMethod,
        'transition id':  '',
        order_source:     o.source           || '',
        order_time:       timestamp,
        created_at:       timestamp,
        // Phase 37: Paid = bill definitely printed. Also catches legacy orders where billPrinted was not saved.
        billPrinted:      o.billPrinted === true || paymentStatus === 'Paid',
        // Phase 37: Canonical billing snapshot saved by counter — dashboard reads only, never recalculates.
        billingSnapshot:  o.billingSnapshot || null,
      };
    });

    // Global newest-first sort across all sources.
    // Falls back to _id string comparison (ObjectId embeds insert time) for
    // records where created_at is missing or inconsistently typed.
    allOrders.sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return (b._id > a._id ? 1 : b._id < a._id ? -1 : 0); // ObjectId tiebreak
    });

    renderAll();
    updateStats();
    updateSalesStats();
  } catch(err) {
    console.error('[loadOrders]', err);
    // Network failure — show empty, never fall back to demo
    allOrders = [];
    renderAll();
    updateStats();
    updateSalesStats();
  }
}

// ═══════════════════════════════════════
//  DEMO DATA
// ═══════════════════════════════════════
function renderDemo() {
  const now = Date.now();
  allOrders = [
    { _row:2, name:'Gaurav', contact:'919506788059', 'table number':'5', food:'Paneer Butter Masala (Full) × 2, Garlic Naan × 4', 'order id':String(now-10000), total_bill:'560', 'payment status':'Pending', 'payment method':'Online', 'transition id':'NA' },
    { _row:3, name:'Rahul', contact:'919876543210', 'table number':'Takeaway', food:'Chicken Biryani × 1', 'order id':String(now-20000), total_bill:'320', 'payment status':'Pending', 'payment method':'Cash', 'transition id':'NA' },
    { _row:4, name:'Priya', contact:'919123456789', 'table number':'3', food:'Veg Thali × 2', 'order id':String(now-30000), total_bill:'598', 'payment status':'Confirmed', 'payment method':'Cash', 'transition id':'NA' },
    { _row:5, name:'Amit', contact:'919988776655', 'table number':'8', food:'Butter Chicken × 1, Garlic Naan × 4', 'order id':String(now-40000), total_bill:'700', 'payment status':'Confirmed', 'payment method':'Online', 'transition id':'TXN98765' },
    { _row:6, name:'Sneha', contact:'919911223344', 'table number':'2', food:'Dal Makhani × 1, Tandoori Roti × 4', 'order id':String(now-50000), total_bill:'380', 'payment status':'Paid', 'payment method':'Online', 'transition id':'TXN123456' },
  ];
  renderAll(); updateStats(); updateSalesStats();
  showToast('Demo mode — Add API settings to connect real data', 'error');
}

// ═══════════════════════════════════════
//  RENDER
// ═══════════════════════════════════════
function renderAll() {
  const dateFiltered = allOrders.filter(o => orderMatchesDate(o, selectedDate));

  // [DASHBOARD SEARCH] Phase 7H.6 — inline row filtering
  // When a search query is active, narrow the All Orders table to matching orders.
  // Reuses GlobalOrderSearchManager.search() — zero new filter logic here.
  // Falls back to full list if search manager is not loaded.
  let ordersForTable = dateFiltered;
  const _activeQuery = (typeof GlobalSearchUI !== 'undefined' && typeof GlobalSearchUI.getActiveQuery === 'function')
    ? GlobalSearchUI.getActiveQuery()
    : '';
  if (_activeQuery && typeof GlobalOrderSearchManager !== 'undefined') {

    const _matchingResults = GlobalOrderSearchManager.search(_activeQuery, {});
    const _matchingOrderIds = new Set(_matchingResults.map(r => r.orderId).filter(Boolean));
    ordersForTable = dateFiltered.filter(o => {
      const oid = (o['order id'] || o['order_id'] || '').toString();
      return _matchingOrderIds.has(oid);
    });

  }

  renderContainer('orders-container', ordersForTable, currentFilter);

  const newOrders = dateFiltered.filter(o => {
    const ks = (o['kitchen status'] || '').trim().toLowerCase();
    // ── FIX: New Orders = ACTION VIEW ──────────────────────────────────────────
    // Orders leave New Orders ONLY when Bill is printed (billPrinted === true).
    // Pending, Confirmed, Prepared, AND Paid all stay visible until bill is printed.
    // DO NOT remove on payment status alone.
    if (o.billPrinted)      return false;   // bill printed → order leaves queue
    if (ks === 'cancelled') return false;   // cancelled → leave queue
    return ks === 'pending' || ks === 'confirmed' || ks === 'prepared' || ks === 'preparing';
  });
  renderNewOrdersContainer(newOrders);
  const badge = document.getElementById('new-orders-badge');
  const prevCount = parseInt(badge?.textContent || '0', 10);
  if (badge) badge.textContent = newOrders.length;
  if (newOrders.length > prevCount) { const snd = document.getElementById('new-order-sound'); if (snd) snd.play().catch(()=>{}); }
  // Phase 43.3 — apply permission enforcement after every render
  if (typeof DashboardPermissionGuard !== 'undefined') {
    DashboardPermissionGuard.enforce();
  }
}

function filterOrders(filter, btn) {
  currentFilter = filter;
  document.querySelectorAll('.filter-chip').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  // [DASHBOARD SEARCH] Phase 7H.6 — use renderAll so active search query is respected
  renderAll();
}

function renderContainer(containerId, orders, filter) {
  const container = document.getElementById(containerId);
  if (!container) return;

  // Apply filter
  const filtered = filter === 'all' ? orders : orders.filter(o => {
    const ks = (o['kitchen status'] || '').trim().toLowerCase();
    const ps = (o['payment status'] || '').trim().toLowerCase();
    const f  = filter.toLowerCase();
    return ks === f || ps === f;
  });

  // Empty state
  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state"><span class="empty-icon">🍽️</span><h3>No orders here</h3><p>Orders will appear automatically</p></div>`;
    return;
  }

  // First render OR container currently shows empty-state / non-table content
  // → full render (no diff needed)
  const existingTable = container.querySelector('table.all-orders-table');
  const existingTbody = existingTable ? existingTable.querySelector('tbody') : null;

  if (!existingTbody) {
    // Full render — no existing table to diff against
    const rows = filtered.map(o => renderTableRow(o)).join('');
    container.innerHTML = `
      <div class="all-orders-table-wrap">
        <table class="all-orders-table">
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Customer</th>
              <th>Status</th>
              <th>Items</th>
              <th>Amount</th>
              <th>Time</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    return;
  }

  // ── DIFF RENDER ──────────────────────────────────────────────────────────
  // Build fingerprint for each incoming order
  function _rowFingerprint(o) {
    const ks = (o['kitchen status'] || '').trim().toLowerCase();
    const ps = (o['payment status'] || '').trim().toLowerCase();
    const bp = o.billPrinted ? '1' : '0';
    return ks + '|' + ps + '|' + bp;
  }

  // Map existing <tr> rows by order id.
  // FIX (duplicate-row bug): use querySelectorAll + keep only the FIRST node
  // per orderId, removing any extra stray duplicates that may have been left
  // behind by overlapping/re-entrant loadOrders() calls.
  const existingRows = {};
  Array.from(existingTbody.querySelectorAll('tr[data-order-id]')).forEach(tr => {
    const oid = tr.dataset.orderId;
    if (existingRows[oid]) {
      // Duplicate row for same orderId already in DOM — remove the extra copy.
      tr.remove();
    } else {
      existingRows[oid] = tr;
    }
  });

  const incomingIds = new Set(filtered.map(o => (o['order id'] || o['order_id'] || '').toString()));

  // Remove rows no longer in filtered list
  Object.keys(existingRows).forEach(id => {
    if (!incomingIds.has(id)) {
      existingRows[id].remove();
      delete existingRows[id];
    }
  });

  // Add/update rows and rebuild order in a single pass.
  // FIX (duplicate-row bug): instead of mixing live `children[idx]` lookups
  // with DOM moves inside the loop (which desyncs as nodes shift), build the
  // full ordered list of <tr> nodes first, then re-append in one pass via
  // a DocumentFragment. This guarantees each orderId appears exactly once
  // and avoids index/position races.
  const frag = document.createDocumentFragment();
  filtered.forEach(o => {
    const id = (o['order id'] || o['order_id'] || '').toString();
    const fp = _rowFingerprint(o);
    let row = existingRows[id];

    if (row) {
      if (row.dataset.fingerprint !== fp) {
        const newTr = _createTableRow(o, fp);
        row = newTr;
        existingRows[id] = newTr;
      }
    } else {
      row = _createTableRow(o, fp);
      existingRows[id] = row;
    }
    frag.appendChild(row); // moves node out of tbody into frag, preserving identity
  });

  existingTbody.innerHTML = '';
  existingTbody.appendChild(frag);
}

// _createTableRow — wraps renderTableRow() and attaches diff metadata
// data-order-id: identifies row for future diffs
// data-fingerprint: status snapshot — row is only replaced when this changes
function _createTableRow(order, fingerprint) {
  const id = (order['order id'] || order['order_id'] || '').toString();
  const html = renderTableRow(order);
  const tmp  = document.createElement('tbody');
  tmp.innerHTML = html;
  const tr = tmp.firstElementChild;
  if (tr) {
    tr.dataset.orderId     = id;
    tr.dataset.fingerprint = fingerprint;
  }
  return tr;
}

function renderTableRow(order) {
  const kitchenStatus = (order['kitchen status'] || order['payment status'] || 'pending').trim().toLowerCase();
  const paymentStatus = (order['payment status'] || 'unpaid').trim().toLowerCase();
  const status   = kitchenStatus;
  const payment  = (order['payment method'] || '').toLowerCase();
  const orderId  = order['order id'] || order['order_id'] || '';
  const shortId  = orderId ? orderId.toString().slice(-8) : 'No ID';
  const total    = order['total_bill'] || order['total bill'] || '—';
  const table    = order['table number'] || '—';
  const mongoId  = order._id || '';
  const isPaid      = paymentStatus === 'paid';
  const isPrepared  = status === 'prepared' || status === 'preparing';
  const isPending   = !isPrepared && status === 'pending';
  const isConfirmed = !isPrepared && status === 'confirmed';
  const isCancelled = status === 'cancelled';
  // PHASE 32: Takeaway detection — table number is 'takeaway' (case-insensitive)
  const isTakeaway  = table.trim().toLowerCase() === 'takeaway';

  const safeFood  = (_normFoodStr(order.food)).replace(/'/g,"\\\'").replace(/"/g,'&quot;');
  const safeName  = (order.name  || '').replace(/'/g,"\\\'").replace(/"/g,'&quot;');
  const safeTable = (table       || '').replace(/'/g,"\\\'");
  const safePhone = (order.contact || '').replace(/'/g,"\\\'");
  const safeRow   = order._row || '';
  const timeStr   = formatOrderTime(order['order_time'] || order['order time'] || '');

  // Compact food preview
  const foodItems = (_normFoodStr(order.food)).split(',').map(s=>s.trim()).filter(Boolean);
  const foodPreview = foodItems.length > 1
    ? `${foodItems[0].slice(0,22)} +${foodItems.length-1}`
    : (foodItems[0] || '—');

  // Dual badge for paid+prepared
  let statusHTML = '';
  if (isPaid && isPrepared) {
    statusHTML = `<span class="tbl-status-pill paid">Paid</span> <span class="tbl-status-pill prepared" style="margin-left:2px">Prepared</span>`;
  } else if (isPaid) {
    statusHTML = `<span class="tbl-status-pill paid">Paid</span>`;
  } else {
    const lbl = status.charAt(0).toUpperCase() + status.slice(1);
    statusHTML = `<span class="tbl-status-pill ${status}">${lbl}</span>`;
  }

  // ── Stage-based buttons (table compact version) ──────────────────────────
  // Pending:   Confirm, Edit, Cancel
  // Confirmed: Prepare, Edit, Cancel
  // Prepared:  Paid (if not settled), Bill, KOT — NO Edit
  // Paid:      Bill, KOT — NO Edit, NO Prepare
  // Cancelled: (no actions)
  // TASK 3 FIX: Use window.orderMap to avoid inline JSON breaking on special chars
  window.orderMap = window.orderMap || {};
  window.orderMap[orderId] = order;

  // TASK 3: Hide Bill button once billPrinted=true
  const printBillBtn = (typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED && !order.billPrinted)
    ? `<button class="tbl-btn-bill" onclick="printBillForOrder(window.orderMap['${orderId}'],this)">🧾 Bill</button>`
    : '';
  // Phase 7H.3.B — Reprint button: visible after first bill is printed.
  // This is the ONLY authorised reprint path — counter staff cannot reprint.
  const reprintBtn = (typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED && order.billPrinted)
    ? `<button class="tbl-btn-bill" style="background:var(--info,#3b82f6)" onclick="reprintOrderFromDashboard(window.orderMap['${orderId}'],this)" title="Reprint invoice from dashboard">🔁 Reprint</button>`
    : '';
  const kotBtn = `<button class="tbl-btn-kot" onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>`;

  let actionsHTML = '';
  if (isCancelled) {
    actionsHTML = `<span style="font-size:11px;color:var(--text-dim)">—</span>`;
  } else if (isPaid && isPrepared) {
    actionsHTML = `${kotBtn}${printBillBtn}${reprintBtn}`;
  } else if (isPaid && !isPrepared) {
    actionsHTML = `
      <button class="tbl-btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepared</button>
      ${kotBtn}${printBillBtn}${reprintBtn}`;
  } else if (isPrepared) {
    const alreadySettled = isPaid || payment === 'online' || payment === 'upi';
    if (isTakeaway && !alreadySettled) {
      // PHASE 32: Takeaway + Prepared + Unpaid → [KOT] [Print & Settle]
      actionsHTML = `${kotBtn}<button class="tbl-btn-bill tbl-btn-print-settle" onclick="openTakeawaySettleModal('${orderId}')">🖨️ Print &amp; Settle</button>`;
    } else {
      actionsHTML = alreadySettled
        ? `${kotBtn}${printBillBtn}${reprintBtn}`
        : `<button class="tbl-btn-paid" onclick="markPaid('${safeRow}','${safePhone}','${safeName}','${orderId}')">💳 Paid</button>${kotBtn}${printBillBtn}${reprintBtn}`;
    }
  } else if (isPending) {
    actionsHTML = `
      <button class="tbl-btn-confirm" onclick="confirmOrder('${mongoId}','${safePhone}','${safeName}','${safeFood}','${safeTable}','${orderId}')">✓ Confirm</button>
      <button class="tbl-btn-edit"    onclick="openEditModal(${JSON.stringify(order).replace(/"/g,'&quot;')})">✏️ Edit</button>
      <button class="tbl-btn-cancel"  onclick="cancelOrder('${safeRow}','${orderId}','${safePhone}','${safeName}')" title="Cancel">✕</button>`;
  } else if (isConfirmed) {
    actionsHTML = `
      <button class="tbl-btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepare</button>
      <button class="tbl-btn-edit"    onclick="openEditModal(${JSON.stringify(order).replace(/"/g,'&quot;')})">✏️ Edit</button>
      <button class="tbl-btn-cancel"  onclick="cancelOrder('${safeRow}','${orderId}','${safePhone}','${safeName}')" title="Cancel">✕</button>`;
  }

  return `<tr>
    <td><span class="tbl-order-id">#${shortId}</span></td>
    <td><span class="tbl-customer">${order.name || '—'}</span><br><span style="font-size:10px;color:var(--text-dim)">${table}</span></td>
    <td>${statusHTML}</td>
    <td><span class="tbl-items" title="${_normFoodStr(order.food)}">${foodPreview}</span></td>
    <td><span class="tbl-amount">₹${total}</span></td>
    <td><span class="tbl-time">${timeStr}</span></td>
    <td><div class="tbl-actions">${actionsHTML}</div></td>
  </tr>`;
}


function renderNewOrdersContainer(orders) {
  const container = document.getElementById('new-orders-container');
  if (!container) return;

  // Empty state
  if (orders.length === 0) {
    container.innerHTML = `<div class="empty-state"><span class="empty-icon">✅</span><h3>All caught up!</h3><p>No new unconfirmed orders</p></div>`;
    return;
  }

  // First render OR container shows empty-state — full render
  const existingList = container.querySelector('.orders-list');
  if (!existingList) {
    container.innerHTML = `<div class="orders-list">${orders.map(renderCard).join('')}</div>`;
    return;
  }

  // ── DIFF RENDER ──────────────────────────────────────────────────────────
  function _cardFingerprint(o) {
    const ks = (o['kitchen status'] || '').trim().toLowerCase();
    const ps = (o['payment status'] || '').trim().toLowerCase();
    const bp = o.billPrinted ? '1' : '0';
    return ks + '|' + ps + '|' + bp;
  }

  // Map existing .order-strip cards by order id
  const existingCards = {};
  Array.from(existingList.querySelectorAll('.order-strip[data-order-id]')).forEach(el => {
    existingCards[el.dataset.orderId] = el;
  });

  const incomingIds = new Set(orders.map(o => (o['order id'] || o['order_id'] || '').toString()));

  // Remove cards no longer in list
  Object.keys(existingCards).forEach(id => {
    if (!incomingIds.has(id)) existingList.removeChild(existingCards[id]);
  });

  // Add or update cards — maintain order
  orders.forEach((o, idx) => {
    const id = (o['order id'] || o['order_id'] || '').toString();
    const fp = _cardFingerprint(o);
    const existing = existingCards[id];

    if (existing) {
      // Card exists — only replace if fingerprint changed
      // IMPORTANT: expanded accordion state preserve karo
      const wasExpanded = existing.classList.contains('expanded');
      if (existing.dataset.fingerprint !== fp) {
        const tmp = document.createElement('div');
        tmp.innerHTML = renderCard(o);
        const newCard = tmp.firstElementChild;
        if (newCard) {
          newCard.dataset.orderId     = id;
          newCard.dataset.fingerprint = fp;
          if (wasExpanded) newCard.classList.add('expanded');
          existingList.replaceChild(newCard, existing);
          existingCards[id] = newCard;
        }
      }
      // Maintain position
      const currentNode = existingList.children[idx];
      const targetNode  = existingList.querySelector(`.order-strip[data-order-id="${id}"]`);
      if (targetNode && currentNode !== targetNode) {
        existingList.insertBefore(targetNode, currentNode || null);
      }
    } else {
      // New card — insert at correct position
      const tmp = document.createElement('div');
      tmp.innerHTML = renderCard(o);
      const newCard = tmp.firstElementChild;
      if (newCard) {
        newCard.dataset.orderId     = id;
        newCard.dataset.fingerprint = fp;
      }
      const refNode = existingList.children[idx] || null;
      existingList.insertBefore(newCard || document.createTextNode(''), refNode);
    }
  });
}

function switchSection(section) {
  const allPanel = document.getElementById('tab-orders');
  const newPanel = document.getElementById('tab-new-orders');
  const allTab   = document.getElementById('stab-all');
  const newTab   = document.getElementById('stab-new');
  if (section === 'all') {
    allPanel.classList.add('active'); newPanel.classList.remove('active');
    allTab.classList.add('active'); newTab.classList.remove('active');
  } else {
    newPanel.classList.add('active'); allPanel.classList.remove('active');
    newTab.classList.add('active'); allTab.classList.remove('active');
  }
}

function formatOrderTime(ts) {
  if (!ts || ts === "NA") return "--";
  let clean = String(ts)
    .replace(/="/g, '')
    .replace(/^=/, '')
    .replace(/"/g, '')
    .trim();
  const d = new Date(clean);
  if (isNaN(d.getTime())) return "--";
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
}

function toggleStrip(el) {
  const strip = el.closest('.order-strip');
  if (!strip) return;
  const wasExpanded = strip.classList.contains('expanded');
  // Collapse all
  document.querySelectorAll('.order-strip.expanded').forEach(s => s.classList.remove('expanded'));
  if (!wasExpanded) strip.classList.add('expanded');
}

function renderCard(order) {
  // ── Dual independent status fields ──────────────────────────────────────────
  // payment status: 'Paid' | 'Unpaid' — payment dimension (never changes with kitchen actions)
  // kitchen status: 'Pending' | 'Confirmed' | 'Prepared' | 'Cancelled' — kitchen dimension
  const kitchenStatus = (order['kitchen status'] || order['payment status'] || 'pending').trim().toLowerCase();
  const paymentStatus = (order['payment status'] || 'unpaid').trim().toLowerCase();
  const status    = kitchenStatus; // used for CSS class and action logic
  const payment   = (order['payment method'] || '').toLowerCase();
  const orderId   = order['order id'] || order['order_id'] || '';
  const shortId   = orderId ? orderId.toString().slice(-8) : 'No ID';
  const total     = order['total_bill'] || order['total bill'] || '—';
  const table     = order['table number'] || '—';
  // PHASE 32: Takeaway detection
  const isTakeaway  = table.trim().toLowerCase() === 'takeaway';
  const isPaid      = paymentStatus === 'paid';   // payment dimension — NEVER overwritten by kitchen
  const isPrepared  = status === 'prepared' || status === 'preparing';
  const isPending   = !isPrepared && status === 'pending';
  const isConfirmed = !isPrepared && status === 'confirmed';
  const txnId     = order['transition id'] || order['transaction id'] || '';
  const mongoId   = order._id || '';
  const isCash    = payment === 'cash';

  // Escape strings for inline onclick (same as before)
  const safeFood  = (_normFoodStr(order.food)).replace(/'/g, "\\'").replace(/"/g, '&quot;');
  const safeName  = (order.name  || '').replace(/'/g, "\\'").replace(/"/g, '&quot;');
  const safeTable = (table       || '').replace(/'/g, "\\'");
  const safePhone = (order.contact || '').replace(/'/g, "\\'");
  const safeRow   = order._row || '';

  // ── Source chip ──────────────────────────────────────────────────────────
  const orderSource = (order['order_source'] || order['order source'] || '').toLowerCase();
  let sourceClass = 'default', sourceIcon = '📋', sourceLabel = orderSource.toUpperCase() || 'DIRECT';
  if (orderSource === 'whatsapp') { sourceClass = 'whatsapp'; sourceIcon = '💬'; sourceLabel = 'WHATSAPP'; }
  else if (orderSource === 'counter') { sourceClass = 'counter'; sourceIcon = '🏪'; sourceLabel = 'COUNTER'; }
  else if (orderSource === 'online')  { sourceClass = 'online';  sourceIcon = '🌐'; sourceLabel = 'ONLINE'; }
  const sourceChip = orderSource
    ? `<span class="strip-col-source ${sourceClass}">${sourceIcon} ${sourceLabel}</span>`
    : `<span class="strip-col-source default">📋 DIRECT</span>`;

  // ── Food chips for expanded view ─────────────────────────────────────────
  const rawFood  = _normFoodStr(order.food) || '—';
  const foodChips = rawFood.split(',').map(s => s.trim()).filter(Boolean)
    .map(f => `<span class="strip-food-chip">${f}</span>`).join('');

  // ── Transaction ID row ───────────────────────────────────────────────────
  const txnDetail = (payment === 'online' && txnId && txnId !== 'NA')
    ? `<div class="strip-detail-item"><div class="strip-detail-key">Transaction ID</div><div class="strip-detail-val" style="font-family:'JetBrains Mono',monospace;color:var(--sapphire);font-size:11px;">${txnId}</div></div>`
    : '';

  // ── Action buttons ───────────────────────────────────────────────────────
  // isPrepared checks kitchen status only — never depends on payment status.
  // isPendingAction / isConfirmedAction explicitly exclude isPrepared so the
  // Prepared button cannot leak through any else-if branch.
  const isPreparing       = status === 'prepared' || status === 'preparing';
  const isPendingAction   = !isPreparing && status === 'pending';
  const isConfirmedAction = !isPreparing && status === 'confirmed';
  let actionsHTML = '';

  // Build paid badge HTML (reused below in multiple branches)
  const paidBadge = isPaid
    ? `<span style="font-size:12px;color:var(--emerald);font-weight:700;">💳 Paid</span>`
    : '';

  // ── Print Bill button — shown only when PRINT_ENABLED=ON AND bill not yet printed ──
  // TASK 3 FIX: Use window.orderMap — inline JSON.stringify breaks on special chars (apostrophes, quotes, etc.)
  window.orderMap = window.orderMap || {};
  window.orderMap[orderId] = order;

  const printBillBtn = (PRINT_ENABLED && !order.billPrinted)
    ? `<button class="btn-print-bill" onclick="printBillForOrder(window.orderMap['${orderId}'],this)">🧾 Bill</button>`
    : '';

  if (isPreparing) {
    const alreadySettled = isPaid || payment === 'online' || payment === 'upi' || payment === 'card';
    if (isTakeaway && !alreadySettled) {
      // PHASE 32: Takeaway + Prepared + Unpaid → [KOT] [Print & Settle]
      actionsHTML = `<div class="strip-actions">
          <span style="font-size:12px;color:var(--emerald);font-weight:700;">✅ Prepared</span>
          <button class="btn-kot" onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
          <button class="btn-print-settle" onclick="openTakeawaySettleModal('${orderId}')">🖨️ Print &amp; Settle</button>
        </div>`;
    } else {
      actionsHTML = alreadySettled
        ? `<div class="strip-actions">
            ${paidBadge}
            <span style="font-size:12px;color:var(--emerald);font-weight:700;">✅ Prepared</span>
            <button class="btn-kot" onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
            ${printBillBtn}
          </div>`
        : `<div class="strip-actions">
            <span style="font-size:12px;color:var(--emerald);font-weight:700;">✅ Prepared</span>
            <button class="btn-paid" style="flex:2" onclick="markPaid('${safeRow}','${safePhone}','${safeName}','${orderId}')">💳 Mark as Paid</button>
            <button class="btn-kot" onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
            ${printBillBtn}
          </div>`;
    }
  } else if (isPaid && !isPreparing) {
    actionsHTML = `<div class="strip-actions">
      ${paidBadge}
      <button class="btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepared</button>
      <button class="btn-kot" onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
      ${printBillBtn}
    </div>`;
  } else if (isPendingAction) {
    actionsHTML = `<div class="strip-actions">
      <button class="btn-edit"    onclick="openEditModal(${JSON.stringify(order).replace(/"/g,'&quot;')})">✏️ Edit</button>
      <button class="btn-confirm" onclick="confirmOrder('${mongoId}','${safePhone}','${safeName}','${safeFood}','${safeTable}','${orderId}')">✓ Confirm</button>
      <button class="btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepared</button>
      <button class="btn-paid"    onclick="markPaid('${safeRow}','${safePhone}','${safeName}','${orderId}')">💳 Paid</button>
      <button class="btn-kot"     onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
      ${printBillBtn}
      <button class="btn-cancel"  onclick="cancelOrder('${safeRow}','${orderId}','${safePhone}','${safeName}')" title="Cancel">✕</button>
    </div>`;
  } else if (isConfirmedAction) {
    actionsHTML = `<div class="strip-actions">
      <button class="btn-edit"    onclick="openEditModal(${JSON.stringify(order).replace(/"/g,'&quot;')})">✏️ Edit</button>
      <button class="btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepared</button>
      <button class="btn-paid" style="flex:2" onclick="markPaid('${safeRow}','${safePhone}','${safeName}','${orderId}')">💳 Mark as Paid</button>
      <button class="btn-kot"     onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
      ${printBillBtn}
      <button class="btn-cancel"  onclick="cancelOrder('${safeRow}','${orderId}','${safePhone}','${safeName}')" title="Cancel">✕</button>
    </div>`;
  }

  // ── Item preview for collapsed row ──────────────────────────────────────
  const foodItems = (_normFoodStr(order.food)).split(',').map(s => s.trim()).filter(Boolean);
  let itemPreview = '';
  if (foodItems.length === 1) {
    itemPreview = foodItems[0];
  } else if (foodItems.length > 1) {
    const firstName = foodItems[0].length > 18 ? foodItems[0].slice(0, 18).trimEnd() + '…' : foodItems[0];
    itemPreview = `${firstName} +${foodItems.length - 1} more`;
  }
  const itemPreviewHTML = itemPreview
    ? `<div class="strip-col-item-preview" title="${foodItems.join(', ')}">${itemPreview}</div>`
    : `<div></div>`;

  const timeStr = formatOrderTime(order['order_time'] || order['order time'] || '');
  const statusLabel = status.charAt(0).toUpperCase() + status.slice(1);

  // Dual badge: show [Paid] + [Prepared] simultaneously when both are true
  const statusPillHTML = (isPaid && isPrepared)
    ? `<span style="display:inline-flex;align-items:center;gap:3px;"><span class="strip-status-pill paid">Paid</span><span class="strip-status-pill prepared">Prepared</span></span>`
    : isPaid
      ? `<span class="strip-status-pill paid">Paid</span>`
      : `<span class="strip-status-pill ${status}">${statusLabel}</span>`;

  return `<div class="order-strip ${status}${isPaid ? ' paid-order' : ''}">
    <!-- COLLAPSED HEADER ROW — click to expand -->
    <div class="strip-header" onclick="toggleStrip(this)">
      <div class="strip-col-id" title="${orderId}">#${shortId}</div>
      ${sourceChip}
      ${statusPillHTML}
      <div class="strip-col-customer">${order.name || '—'}</div>
      ${itemPreviewHTML}
      <div class="strip-col-amount">₹${total}</div>
      <div class="strip-col-time">${timeStr}</div>
      <div class="strip-chevron">▾</div>
    </div>

    <!-- EXPANDED BODY — hidden until toggled -->
    <div class="strip-body">
      <div class="strip-detail-grid">
        <div class="strip-detail-item">
          <div class="strip-detail-key">Customer</div>
          <div class="strip-detail-val" style="font-weight:600;">${order.name || '—'}</div>
        </div>
        <div class="strip-detail-item">
          <div class="strip-detail-key">Table / Type</div>
          <div class="strip-detail-val">${table}</div>
        </div>
        <div class="strip-detail-item">
          <div class="strip-detail-key">Contact</div>
          <div class="strip-detail-val">${order.contact || '—'}</div>
        </div>
        <div class="strip-detail-item">
          <div class="strip-detail-key">Payment Method</div>
          <div class="strip-detail-val">${order['payment method'] || '—'}</div>
        </div>
        <div class="strip-detail-item">
          <div class="strip-detail-key">Order ID</div>
          <div class="strip-detail-val" style="font-family:'JetBrains Mono',monospace;font-size:11px;">${orderId || '—'}</div>
        </div>
        <div class="strip-detail-item">
          <div class="strip-detail-key">Time</div>
          <div class="strip-detail-val">${timeStr}</div>
        </div>
        ${txnDetail}
      </div>

      <div class="strip-food-section">
        <div class="strip-food-title">Order Items</div>
        <div class="strip-food-items">${foodChips || '<span class="strip-food-chip">—</span>'}</div>
      </div>

      <div class="strip-total-row">
        <span class="strip-total-label">Total Bill</span>
        <span class="strip-total-amount">₹${total}</span>
      </div>

      ${actionsHTML}
    </div>
  </div>`;
}

// toggleFoodItems removed — accordion handles food display inline

// ═══════════════════════════════════════
//  STATS
// ═══════════════════════════════════════
function updateStats() {
  const dateOrders = allOrders.filter(o => orderMatchesDate(o, selectedDate));
  // Use kitchen status for Pending/Confirmed counts; payment status for revenue
  const pending   = dateOrders.filter(o => (o['kitchen status'] || o['payment status']||'').trim().toLowerCase()==='pending').length;
  const confirmed = dateOrders.filter(o => (o['kitchen status'] || o['payment status']||'').trim().toLowerCase()==='confirmed').length;
  // FIX: Revenue counts orders where paymentStatus='Paid', regardless of kitchen status
  const revenue   = dateOrders
    .filter(o => (o['payment status']||'').trim().toLowerCase()==='paid')
    .reduce((s,o) => s + parseFloat((o['total_bill']||o['total bill']||'0').toString().replace(/[^\d.]/g,'')||0), 0);

  const _st = document.getElementById('stat-total');     if (_st) _st.textContent = dateOrders.length;
  const _sp = document.getElementById('stat-pending');   if (_sp) _sp.textContent = pending;
  const _sc = document.getElementById('stat-confirmed'); if (_sc) _sc.textContent = confirmed;
  const _sr = document.getElementById('stat-revenue');   if (_sr) _sr.textContent = '₹' + revenue.toFixed(0);
}

function updateSalesStats() {
  const dateOrders = allOrders.filter(o => orderMatchesDate(o, selectedDate));
  // FIX: only count Paid orders toward revenue; cancelled/pending orders must not contribute
  const paidOrders = dateOrders.filter(o => (o['payment status']||'').trim().toLowerCase()==='paid');
  const getAmt = o => parseFloat((o['total_bill']||o['total bill']||'0').toString().replace(/[^\d.]/g,'')||0);
  const totalSales  = paidOrders.reduce((s,o) => s+getAmt(o), 0);
  const onlineSales = paidOrders.filter(o=>(o['payment method']||'').toLowerCase()==='online').reduce((s,o)=>s+getAmt(o),0);
  const cashSales   = paidOrders.filter(o=>(o['payment method']||'').toLowerCase()==='cash').reduce((s,o)=>s+getAmt(o),0);
  document.getElementById('sales-total').textContent  = '₹' + totalSales.toFixed(0);
  document.getElementById('sales-online').textContent = '₹' + onlineSales.toFixed(0);
  document.getElementById('sales-cash').textContent   = '₹' + cashSales.toFixed(0);
}

// ═══════════════════════════════════════
//  ACTIONS
// ═══════════════════════════════════════
// orderId = Mongo order_id (primary key for PATCH /api/orders/:id/status)
// mongoId = MongoDB _id (used by /update-status for direct _id lookup)
async function confirmOrder(mongoId, phone, name, food, table, orderId) {
  try {

    // Pass payment_method in the payload so /update-status can detect online payment
    // and upgrade Confirmed → Paid atomically. Without this, bodyPaymentMethod is always
    // undefined at the server, the DB fallback finds payment_method='' (WhatsApp orders
    // don’t always store it at creation time), and the Confirmed→Paid upgrade never fires.
    const orderRecord    = allOrders.find(o => (o['order_id'] || o['order id']) === orderId);
    const payment_method = orderRecord ? (orderRecord['payment method'] || '') : '';
    await updateOrderStatus(mongoId, 'Confirmed', { phone, name, food, table, orderId, payment_method });
    showToast('✓ Order confirmed!', 'success');
    // Phase 6D.1: broadcast ORDER_UPDATED so kitchen re-fetches immediately.
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('ORDER_UPDATED', { orderId: orderId, status: 'Confirmed', _source: 'dashboard' });

    }
    setTimeout(loadOrders, 1500);
  } catch(e) { showToast('⚠ Error: ' + e.message, 'error'); }
}

async function markPaid(row, phone, name, orderId) {
  // Phase 43.3 — Permission enforcement: settle_payment required
  if (typeof DashboardPermissionGuard !== 'undefined' &&
      !DashboardPermissionGuard.can(DashboardPermissionGuard.PERMISSIONS.SETTLE_PAYMENT)) {

    if (typeof showToast === 'function') showToast('🚫 You do not have permission to settle payments.', 'error');
    return;
  }
  // Call PATCH /api/orders/:id/status — Mongo-backed, no Sheet dependency.
  // `row` is kept as a parameter for call-site compatibility but is not used here.
  const token = localStorage.getItem('tf_token') || localStorage.getItem('token') || '';
  try {
    const res = await fetch(BACKEND_URL + '/api/orders/' + encodeURIComponent(orderId) + '/status', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body:    JSON.stringify({ status: 'Paid' })
    });
    if (!res.ok) {
      let errMsg = 'HTTP ' + res.status;
      try { const d = await res.json(); errMsg = d.message || errMsg; } catch (_) {}
      showToast('⚠ Mark as Paid failed: ' + errMsg, 'error');
      return;
    }
    // Also fire /update-status so the webhook (markPaid) triggers if configured server-side
    await updateOrderStatus('', 'Paid', { orderId, phone, name });
    showToast('💳 Marked as Paid for ' + name, 'success');

    // NOTE (root-cause fix, Phase 65.1): the linked Invoice's paymentStatus is
    // now synced server-side, inside PATCH /api/orders/:id/status itself —
    // see server.js. That is the single source of truth and works even if no
    // client tab is open. The PaymentLifecycleEngine.settle() call that used
    // to live here referenced a global that was never defined anywhere in the
    // codebase (payment-lifecycle-engine.js actually exports
    // window.OrderLifecycleEngine), so it silently did nothing — removed.

    // Phase 6D.1: broadcast PAYMENT_SUCCESS so intelligence/reports refresh
    // revenue stats and the ledger updates instantly in THIS tab without a
    // reload (best-effort — the server-side sync above is the real fix).
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('PAYMENT_SUCCESS', { orderId: orderId, name: name, _source: 'dashboard' });

    }
    setTimeout(loadOrders, 1500);
  } catch(e) {
    showToast('⚠ Network error: ' + e.message, 'error');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// PHASE 33 — UNIFIED SETTLEMENT ENGINE (Counter Settlement = Dashboard Settlement)
//
// "Print & Settle" on the Dashboard now opens the EXACT SAME modal as Counter's
// "Settle Payment". No custom popup. No custom logic. No custom validation.
// Single source of truth.
//
// ENTRY POINT:
//   Dashboard — openTakeawaySettleModal(orderId)  ->  injects order context
//                                                 ->  calls openSettlementPopup()
//   Counter   — "Settle Payment" button            ->  calls openSettlementPopup()
//
// SETTLEMENT ENGINE (ported verbatim from counter.js):
//   openSettlementPopup()  — show overlay, init payment rows
//   closeSettlementPopup() — dismiss overlay
//   confirmSettlement()    — validate, mark paid, print, broadcast events
//   _updateSettleTotal()   — discount -> recalculate grand total
//   _addPaymentRow()       — add new payment method row
//   _removePaymentRow(id)  — delete a row
//   _onRowMethodChange()   — update method in state
//   _onRowAmountChange()   — update amount in state
//   _renderPaymentRows()   — re-render #settle-payment-rows
//   _updateBalanceBar()    — sync Paid/Remaining + enable/disable Settle Bill btn
// ─────────────────────────────────────────────────────────────────────────────

// -- Payment rows state (mirrors counter.js exactly) --------------------------
var _paymentRows = [];
var _payRowSeq   = 0;

/** Supported payment methods -- same as counter.js */
var _SETTLE_METHODS = [
  { key: 'cash',  icon: '\u{1F4B5}', label: 'Cash'  },
  { key: 'upi',   icon: '\u{1F4F1}', label: 'UPI'   },
  { key: 'card',  icon: '\u{1F4B3}', label: 'Card'  },
];

// -- Phase 33: Dashboard entry point — replaces old openTakeawaySettleModal ---
// Loads the order from orderMap, injects amounts into the shared settlement
// overlay, then calls openSettlementPopup() — the same function used in Counter.
// Result: same modal, same buttons, same payment entries, same validation.
function openTakeawaySettleModal(orderId) {
  // Phase 43.3 — Permission enforcement: settle_payment required
  if (typeof DashboardPermissionGuard !== 'undefined' &&
      !DashboardPermissionGuard.can(DashboardPermissionGuard.PERMISSIONS.SETTLE_PAYMENT)) {

    if (typeof showToast === 'function') showToast('🚫 You do not have permission to settle payments.', 'error');
    return;
  }
  const order = window.orderMap && window.orderMap[orderId];
  if (!order) { showToast('\u26A0 Order not found \u2014 try refreshing', 'error'); return; }

  // ── PHASE 33.1: billingSnapshot is SINGLE SOURCE OF TRUTH ──────────────────
  // Counter saves baseSubtotal / taxTotal / discountAmt / roundOffDiff / grandTotal
  // into billingSnapshot. Dashboard MUST read these values directly — never derive,
  // never recalculate. Fall back to raw total ONLY when snapshot is missing entirely.
  var snap      = order.billingSnapshot || null;
  var rawTotal  = parseFloat(order['total_bill'] || order['total bill'] || 0);

  // snapValid requires grandTotal > 0 — a snapshot saved before billing (KOT-only flow)
  // will have grandTotal=0 and must be treated as absent so we fall back to rawTotal.
  var snapValid = snap &&
                  typeof snap.grandTotal   === 'number' && snap.grandTotal   > 0 &&
                  typeof snap.baseSubtotal === 'number';

  var subtotal, gst, discountAmt, roundOff, grandTotal;

  if (snapValid) {
    // ── Happy path: full billing snapshot from Counter ──────────────────────
    subtotal    = snap.baseSubtotal;
    gst         = snap.taxTotal      || 0;
    discountAmt = snap.discountAmt   || 0;
    roundOff    = snap.roundOffDiff  || 0;
    grandTotal  = snap.grandTotal;

  } else {
    // ── Fallback: no valid snapshot (KOT-only or legacy order) ──────────────
    // Derive breakdown from rawTotal using live BillingConfigManager settings
    // so the modal shows the correct Subtotal + GST rather than "263 / 0 / 263".
    grandTotal  = rawTotal;
    discountAmt = 0;
    roundOff    = 0;

    var _bcmGstRate     = 0;
    var _bcmInclusive   = false;
    var _bcmGstEnabled  = false;
    try {
      if (typeof BillingConfigManager !== 'undefined') {
        var _bcmCfg    = BillingConfigManager.get();
        _bcmGstEnabled = _bcmCfg.gstEnabled !== false;
        _bcmGstRate    = _bcmGstEnabled ? (parseFloat(_bcmCfg.gstPercent) || 0) : 0;
        _bcmInclusive  = _bcmCfg.taxMode === 'inclusive';
      }
    } catch (_) {}

    if (_bcmGstRate > 0 && rawTotal > 0) {
      if (_bcmInclusive) {
        // GST already inside rawTotal: subtotal = rawTotal / (1 + rate/100)
        subtotal = parseFloat((rawTotal / (1 + _bcmGstRate / 100)).toFixed(2));
        gst      = parseFloat((rawTotal - subtotal).toFixed(2));
      } else {
        // GST exclusive: rawTotal = subtotal + GST, so subtotal = rawTotal / (1 + rate/100)
        subtotal = parseFloat((rawTotal / (1 + _bcmGstRate / 100)).toFixed(2));
        gst      = parseFloat((rawTotal - subtotal).toFixed(2));
      }
    } else {
      subtotal = rawTotal;
      gst      = 0;
    }

    if (snap && snap.grandTotal === 0) {

    } else {

    }
  }

  var billNumber   = order['bill_number'] || order['billNumber'] || '';
  var customerName = order['name'] || order['customer_name'] || 'Takeaway';
  var shortId      = '#' + (orderId ? orderId.toString().slice(-8) : '\u2014');

  // Store context on the overlay for confirmSettlement() + _updateSettleTotal() to read
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) { showToast('\u26A0 Settlement overlay not found', 'error'); return; }

  overlay.dataset.tableId          = '';           // empty = isTakeaway
  overlay.dataset.subtotal         = subtotal;
  overlay.dataset.gst              = gst;
  overlay.dataset.discountAmt      = discountAmt;
  overlay.dataset.roundOff         = roundOff;
  overlay.dataset.baseAmount       = grandTotal;   // baseAmount = what the payment rows sum to
  overlay.dataset.grandTotal       = grandTotal;
  overlay.dataset.orderId          = orderId;
  overlay.dataset.billNumber       = billNumber;
  overlay.dataset._dashboardOrder  = '1';
  // snapLocked=1 means snapshot is authoritative — grandTotal must not be recalculated.
  // snapLocked=0 means rawTotal fallback — discount is editable and grandTotal recalculates.
  overlay.dataset._snapLocked      = snapValid ? '1' : '0';

  // ── Populate breakdown display ──────────────────────────────────────────────
  document.getElementById('settle-table-label').textContent = customerName + ' \u2014 ' + shortId;
  document.getElementById('settle-bill-ref').textContent    = billNumber ? ('Bill: ' + billNumber) : '';
  document.getElementById('settle-subtotal').textContent    = '\u20B9' + subtotal.toLocaleString('en-IN');
  document.getElementById('settle-gst').textContent         = '\u20B9' + gst.toLocaleString('en-IN');

  // Update GST label to show rate % (e.g. "GST (5%)") when rate is known
  var _gstLabelEl = document.getElementById('settle-gst-label');
  if (_gstLabelEl) {
    var _gstPct = 0;
    try {
      if (snapValid && snap.taxTotal > 0 && subtotal > 0) {
        _gstPct = Math.round((snap.taxTotal / subtotal) * 100);
      } else if (typeof BillingConfigManager !== 'undefined') {
        var _lbl = BillingConfigManager.get();
        if (_lbl.gstEnabled !== false) _gstPct = parseFloat(_lbl.gstPercent) || 0;
      }
    } catch (_) {}
    _gstLabelEl.textContent = _gstPct > 0 ? ('GST (' + _gstPct + '%)') : 'GST';
  }

  // Show/hide GST row depending on whether there's a GST amount
  var gstRow = document.getElementById('settle-gst') && document.getElementById('settle-gst').closest('.settle-row');
  if (gstRow) gstRow.style.display = (gst !== 0) ? '' : 'none';

  // Discount: pre-fill input with snapshot discount; lock it (pre-billed, not editable)
  var discountInput = document.getElementById('settle-discount-input');
  if (discountInput) {
    discountInput.value    = discountAmt;
    discountInput.readOnly = snapValid;           // lock when snapshot is authoritative
    discountInput.title    = snapValid ? 'Discount locked — set by Counter at billing time' : '';
    discountInput.style.opacity = snapValid ? '0.65' : '';
  }

  // Hide split/dynamic-pricing/charges rows (dashboard orders come pre-billed)
  ['settle-dynamic-pricing-row', 'settle-charges-row'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });

  // Delegate to shared Counter settlement engine
  openSettlementPopup();
}

// -- Shared Settlement Engine (ported from counter.js) -----------------------
// openSettlementPopup() is the SINGLE gateway into settlement UI.
// In Counter it reads cart/session state. In Dashboard the overlay is
// pre-populated by openTakeawaySettleModal(), so it just inits rows + shows.
function openSettlementPopup() {
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) return;

  const baseAmount = parseFloat(overlay.dataset.baseAmount) || 0;
  if (!baseAmount) { showToast('\u274C No amount to settle', 'error'); return; }

  // PHASE 33.1 FIX: _snapLocked=1 = valid billing snapshot from Counter — grandTotal
  // is already final (discount baked in). DO NOT subtract discount again.
  // _snapLocked=0 (rawTotal fallback or Counter path) = discount subtraction applies.
  var snapLocked = overlay.dataset._snapLocked === '1';
  var grandTotal;
  if (snapLocked) {
    grandTotal = baseAmount;  // snapshot grandTotal is authoritative — no recalculation
  } else {
    var discount = parseFloat(document.getElementById('settle-discount-input').value) || 0;
    grandTotal   = Math.max(0, Math.round((baseAmount - discount) * 100) / 100);
  }
  document.getElementById('settle-grand-total').textContent = '\u20B9' + grandTotal.toLocaleString('en-IN');
  overlay.dataset.grandTotal = grandTotal;

  // Init payment rows: single Cash row pre-filled with full grand total
  _paymentRows = [];
  _payRowSeq   = 0;
  _paymentRows.push({ id: ++_payRowSeq, method: 'cash', amount: grandTotal, _autoFill: true });

  _renderPaymentRows();
  _updateBalanceBar();

  requestAnimationFrame(function () { overlay.classList.add('open'); });
}

function _updateSettleTotal() {
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) return;

  // PHASE 33.1: _snapLocked=1 means snapshot is authoritative — grand total must not
  // be recalculated. Discount input is read-only in this case.
  if (overlay.dataset._snapLocked === '1') {
    _updateBalanceBar();
    return;
  }

  const base     = parseFloat(overlay.dataset.baseAmount) || 0;
  const discount = parseFloat(document.getElementById('settle-discount-input').value) || 0;
  const grand    = Math.max(0, Math.round((base - discount) * 100) / 100);
  document.getElementById('settle-grand-total').textContent = '\u20B9' + grand.toLocaleString('en-IN');
  overlay.dataset.grandTotal = grand;

  if (_paymentRows.length === 1 && _paymentRows[0]._autoFill !== false) {
    _paymentRows[0].amount    = grand;
    _paymentRows[0]._autoFill = true;
  }
  _renderPaymentRows();
  _updateBalanceBar();
}

/** Close settlement overlay without settling */
function closeSettlementPopup() {
  const overlay = document.getElementById('settlement-overlay');
  if (overlay) overlay.classList.remove('open');
}

/** Add a new blank payment row */
function _addPaymentRow() {
  const overlay   = document.getElementById('settlement-overlay');
  const grand     = parseFloat((overlay && overlay.dataset.grandTotal)) || 0;
  const paidSoFar = _paymentRows.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  const remainder = Math.max(0, Math.round((grand - paidSoFar) * 100) / 100);

  const usedMethods = _paymentRows.map(function (r) { return r.method; });
  var nextMethod = 'cash';
  for (var mi = 0; mi < _SETTLE_METHODS.length; mi++) {
    if (usedMethods.indexOf(_SETTLE_METHODS[mi].key) === -1) {
      nextMethod = _SETTLE_METHODS[mi].key;
      break;
    }
  }
  _paymentRows.push({ id: ++_payRowSeq, method: nextMethod, amount: remainder, _autoFill: false });
  if (_paymentRows.length > 1 && _paymentRows[0]._autoFill) {
    _paymentRows[0]._autoFill = false;
  }
  _renderPaymentRows();
  _updateBalanceBar();
}

/** Remove a payment row by id */
function _removePaymentRow(rowId) {
  if (_paymentRows.length <= 1) { showToast('\u26A0 At least one payment entry required', 'warning'); return; }
  _paymentRows = _paymentRows.filter(function (r) { return r.id !== rowId; });
  _renderPaymentRows();
  _updateBalanceBar();
}

/** Update method when user changes dropdown */
function _onRowMethodChange(rowId, newMethod) {
  var row = _paymentRows.find(function (r) { return r.id === rowId; });
  if (row) { row.method = newMethod; row._autoFill = false; }
  _updateBalanceBar();
}

/** Update amount when user edits amount field */
function _onRowAmountChange(rowId, newVal) {
  var row = _paymentRows.find(function (r) { return r.id === rowId; });
  if (row) { row.amount = parseFloat(newVal) || 0; row._autoFill = false; }
  _updateBalanceBar();
}

/** Re-render all payment rows into #settle-payment-rows */
function _renderPaymentRows() {
  const container = document.getElementById('settle-payment-rows');
  if (!container) return;

  container.innerHTML = _paymentRows.map(function (row) {
    const methodOpts = _SETTLE_METHODS.map(function (m) {
      return '<option value="' + m.key + '"' + (m.key === row.method ? ' selected' : '') + '>'
             + m.icon + ' ' + m.label + '</option>';
    }).join('');

    return '<div class="settle-pay-row" data-row-id="' + row.id + '">'
      + '<select class="settle-pay-method-select" '
      + 'onchange="_onRowMethodChange(' + row.id + ', this.value)">'
      + methodOpts
      + '</select>'
      + '<div class="settle-pay-amount-wrap">'
      + '<span class="settle-pay-rupee">\u20B9</span>'
      + '<input type="number" class="settle-pay-amount-input" min="0" step="1" '
      + 'value="' + (row.amount || '') + '" '
      + 'oninput="_onRowAmountChange(' + row.id + ', this.value)" '
      + 'placeholder="0" /></div>'
      + (_paymentRows.length > 1
          ? '<button class="settle-pay-remove-btn" onclick="_removePaymentRow(' + row.id + ')" title="Remove">\u2715</button>'
          : '<span class="settle-pay-remove-placeholder"></span>')
      + '</div>';
  }).join('');
}

/** Update the Paid/Remaining balance bar and enable/disable Settle Bill btn */
function _updateBalanceBar() {
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) return;
  const grand     = parseFloat(overlay.dataset.grandTotal) || parseFloat(overlay.dataset.baseAmount) || 0;
  const paidTotal = _paymentRows.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  const remaining = Math.max(0, Math.round((grand - paidTotal) * 100) / 100);

  const paidEl  = document.getElementById('settle-paid-amount');
  const remEl   = document.getElementById('settle-remaining-amount');
  const confBtn = document.getElementById('settle-confirm-btn');

  if (paidEl) paidEl.textContent = '\u20B9' + Math.round(paidTotal * 100 / 100).toLocaleString('en-IN');
  if (remEl) {
    remEl.textContent = remaining <= 0 ? '\u20B90 \u2705' : '\u20B9' + remaining.toLocaleString('en-IN');
    remEl.classList.toggle('settle-balance-zero', remaining <= 0.01);
    remEl.classList.toggle('settle-balance-due',  remaining >  0.01);
  }
  if (confBtn) confBtn.disabled = (remaining > 0.01);
}

/**
 * confirmSettlement() — Dashboard edition
 * Mirrors counter.js confirmSettlement() exactly:
 *   1. Validate payment rows (remaining must be Rs.0)
 *   2. PATCH /api/orders/:id/status -> Paid
 *   3. POST /update-status (webhook + sheet sync)
 *   4. Update in-memory order
 *   5. Call PaymentLifecycleEngine.settle()
 *   6. Emit PAYMENT_SUCCESS event
 *   7. Close overlay + show toast
 *   8. Print bill
 *   9. Refresh dashboard
 */
async function confirmSettlement() {
  // Phase 43.4 — Permission enforcement: settle_payment required to confirm settlement.
  // This is the CRITICAL enforcement point — popup may open but confirm is always blocked.
  if (typeof DashboardPermissionGuard !== 'undefined' &&
      !DashboardPermissionGuard.can(DashboardPermissionGuard.PERMISSIONS.SETTLE_PAYMENT)) {

    if (typeof showToast === 'function') showToast('🚫 You do not have permission to settle payments.', 'error');
    return;
  }
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) return;

  const orderId    = (overlay.dataset.orderId    || '').trim();
  const grandTotal = parseFloat(overlay.dataset.grandTotal) || parseFloat(overlay.dataset.baseAmount) || 0;
  const discount   = parseFloat(document.getElementById('settle-discount-input').value) || 0;

  if (!orderId) { showToast('\u26A0 Order ID missing \u2014 cannot settle', 'error'); return; }

  // Collect payment rows (identical logic to counter.js)
  const paymentsToSave = _paymentRows
    .filter(function (r) { return Number(r.amount) > 0; })
    .map(function (r)    { return { method: r.method, amount: Number(r.amount) }; });

  if (!paymentsToSave.length) {
    showToast('\u274C Add at least one payment entry', 'error');
    return;
  }

  // Validate — remaining must be Rs.0 (identical to counter.js)
  const totalPaid = paymentsToSave.reduce(function (s, p) { return s + p.amount; }, 0);
  const remaining = Math.max(0, Math.round((grandTotal - totalPaid) * 100) / 100);

  if (remaining > 0.01) {
    showToast('\u26A0\uFE0F \u20B9' + remaining.toLocaleString('en-IN') + ' still remaining \u2014 cannot settle', 'warning');
    return;
  }
  if (totalPaid > grandTotal + 0.01) {
    showToast('\u274C Payment \u20B9' + totalPaid.toLocaleString('en-IN') + ' exceeds total \u20B9' + grandTotal.toLocaleString('en-IN'), 'error');
    return;
  }

  const settleBtn = document.getElementById('settle-confirm-btn');
  if (settleBtn) { settleBtn.disabled = true; settleBtn.textContent = '\u23F3 Processing\u2026'; }

  // Determine primary method label
  var method = paymentsToSave.length > 1 ? 'split'
    : (paymentsToSave[0] ? paymentsToSave[0].method : 'cash');
  var methodDisplay = paymentsToSave.length > 1
    ? paymentsToSave.map(function (p) {
        return p.method.toUpperCase() + ' \u20B9' + p.amount.toLocaleString('en-IN');
      }).join(' + ')
    : method.toUpperCase();

  try {
    const token = localStorage.getItem('tf_token') || localStorage.getItem('token') || '';
    const base  = (typeof tfApiBase === 'function') ? tfApiBase() : BACKEND_URL;

    // Step 1: PATCH /api/orders/:id/status -> Paid  (same as counter.js)
    try {
      const patchRes = await fetch(base + '/api/orders/' + encodeURIComponent(orderId) + '/status', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body:    JSON.stringify({ status: 'Paid', payment_method: method, paymentMethod: method }),
      });
      if (patchRes.ok) {

      } else {
        const errMsg = 'HTTP ' + patchRes.status;
        showToast('\u26A0 Settlement failed: ' + errMsg, 'error');
        if (settleBtn) { settleBtn.disabled = false; settleBtn.textContent = '\u2705 Settle Bill'; }
        return;
      }
    } catch (patchErr) {

      showToast('\u26A0 Network error: ' + patchErr.message, 'error');
      if (settleBtn) { settleBtn.disabled = false; settleBtn.textContent = '\u2705 Settle Bill'; }
      return;
    }

    // Step 2: POST /update-status (webhook + sheet sync — mirrors counter.js)
    const order = window.orderMap && window.orderMap[orderId];
    try {
      const phone = (order && (order.phone || order.mobile)) || '';
      const name  = (order && order.name)  || 'Takeaway';
      await fetch(base + '/update-status', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body:    JSON.stringify({ status: 'Paid', orderId: orderId, phone: phone, name: name, payment_method: method }),
      });

    } catch (usErr) {

    }

    // Step 3: Update in-memory order
    if (order) {
      order['payment status'] = 'Paid';
      order['payment method'] = method;
      order['payments']       = paymentsToSave;
      if (window.orderMap) window.orderMap[orderId] = order;
    }

    // NOTE (root-cause fix, Phase 65.1): PaymentLifecycleEngine was never
    // defined anywhere in this codebase — payment-lifecycle-engine.js exports
    // window.OrderLifecycleEngine instead — so this call always silently did
    // nothing. The linked Invoice's paymentStatus is now synced server-side
    // inside PATCH /api/orders/:id/status itself (Step 1 above), which is the
    // single source of truth and survives reload/navigation. Removed.

    // Step 5: Broadcast PAYMENT_SUCCESS (same as counter.js) — best-effort
    // live update for the current tab only.
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('PAYMENT_SUCCESS', {
        tableId:        'Takeaway',
        paymentMethod:  method,
        payment_method: method,
        payments:       paymentsToSave,
        amount:         grandTotal,
        paidAmount:     grandTotal,
        pendingAmount:  0,
        totalAmount:    grandTotal,
        paymentStatus:  'paid',
        orderId:        orderId,
        _source:        'dashboard:settle:takeaway',
        customer:       (order && order.name) || '',
        customerName:   (order && order.name) || '',
        phone:          (order && (order.phone || order.mobile)) || '',
      });

    }

    // Step 6: Close overlay + toast
    closeSettlementPopup();
    showToast('\u{1F4B3} Payment received \u2014 ' + methodDisplay, 'success');

    // Step 7: Print bill (same guard as before)
    if (typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED && order) {
      // SETTLE-PRINT-FIX: build a definitive billingSnapshot from the settlement
      // context before calling printBillForOrder.
      // Condition: snapshot is absent OR has grandTotal=0 (KOT-only zeroed snapshot).
      var _printOrder = Object.assign({}, order);
      var _existingSnap = _printOrder.billingSnapshot;
      var _snapIsValid  = _existingSnap &&
                          typeof _existingSnap.grandTotal === 'number' &&
                          _existingSnap.grandTotal > 0;

      if (grandTotal > 0) {
        _printOrder['total_bill'] = String(grandTotal);
        _printOrder['total bill'] = String(grandTotal);

        if (!_snapIsValid) {
          // No valid snapshot — build one from settlement overlay values so
          // print-helpers.js takes the canonical snapshot path (not the zero path).
          var _overlayEl        = document.getElementById('settlement-overlay');
          var _gstAmt           = parseFloat((_overlayEl && _overlayEl.dataset.gst)      || '0') || 0;
          var _subtotalForPrint = parseFloat((_overlayEl && _overlayEl.dataset.subtotal) || '0') || (grandTotal - _gstAmt);
          var _discountForPrint = parseFloat((document.getElementById('settle-discount-input') && document.getElementById('settle-discount-input').value) || '0') || 0;
          // Phase 36: Read active round-off rule from BillingConfigManager or
          // tf_billing_settings so the fallback snapshot never hardcodes 'none'.
          var _fallbackRoundOffRule = 'none';
          try {
            if (typeof BillingConfigManager !== 'undefined' && BillingConfigManager.get) {
              var _bcmFallback = BillingConfigManager.get();
              if (_bcmFallback && _bcmFallback.roundOffMode) {
                _fallbackRoundOffRule = _bcmFallback.roundOffMode;
              }
            } else {
              var _rawFallbackCfg = localStorage.getItem('tf_billing_settings');
              if (_rawFallbackCfg) {
                var _parsedFallbackCfg = JSON.parse(_rawFallbackCfg);
                if (_parsedFallbackCfg && _parsedFallbackCfg.roundOffMode) {
                  _fallbackRoundOffRule = _parsedFallbackCfg.roundOffMode;
                }
              }
            }
          } catch (e) {

          }
          _printOrder.billingSnapshot = {
            baseSubtotal:  _subtotalForPrint,
            taxTotal:      _gstAmt,
            modifierTotal: 0,
            discountAmt:   _discountForPrint,
            roundOffDiff:  Math.round((grandTotal - _subtotalForPrint - _gstAmt + _discountForPrint) * 100) / 100,
            roundOffRule:  _fallbackRoundOffRule,
            grandTotal:    grandTotal,
            paymentMode:   method,
          };

        }
        // REPRINT-SNAPSHOT-FIX: persist billingSnapshot back to orderMap so that
        // reprintOrderFromDashboard() can find it when the Reprint button is clicked.
        if (window.orderMap && window.orderMap[orderId] && _printOrder.billingSnapshot) {
          window.orderMap[orderId].billingSnapshot = _printOrder.billingSnapshot;

        }
      }
      await printBillForOrder(_printOrder, null);
    } else if (!(typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED)) {
      showToast('\u2139 Print is OFF \u2014 bill not printed', 'info');
    }

    // Step 8: Refresh dashboard
    setTimeout(loadOrders, 1500);

  } catch (e) {
    showToast('\u26A0 Network error: ' + e.message, 'error');
    if (settleBtn) { settleBtn.disabled = false; settleBtn.textContent = '\u2705 Settle Bill'; }
  }
}

// Backward-compat alias — any lingering call to closeTakeawaySettleModal() delegates safely
function closeTakeawaySettleModal() { closeSettlementPopup(); }


  async function prepareOrder(orderId, phone, name, btn) {
  // Instantly swap the Prepare button with a static "Preparing" label (before fetch resolves)
  if (btn) {
    const label = document.createElement('span');
    label.style.cssText = 'font-size:12px;color:var(--amber);font-weight:700;';
    label.textContent = '✅ Prepared';
    btn.replaceWith(label);
  }
  try {
    // ── Persist status=Preparing in MongoDB so it survives re-render/refresh ──
    const token = localStorage.getItem('tf_token') || localStorage.getItem('token') || '';
    const patchRes = await fetch(BACKEND_URL + '/api/orders/' + encodeURIComponent(orderId) + '/status', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body:    JSON.stringify({ status: 'Prepared' })
    });
    if (!patchRes.ok) {
      let errMsg = 'HTTP ' + patchRes.status;
      try { const d = await patchRes.json(); errMsg = d.message || errMsg; } catch (_) {}
      showToast('⚠ Prepare status save failed: ' + errMsg, 'error');
      return;
    }

    // ── Fire external prepare webhook (n8n / WhatsApp notification) ──────────
    const webhookUrl = CONFIG.prepareWebhook || (CONFIG.n8nUrl + '/webhook/prepare-order');
    const formattedPhone = phone && phone.startsWith('91') ? phone : '91' + phone;

    fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, status: 'Prepared', phone: formattedPhone, name })
    }).catch(e => {}) 

    showToast(`✅ Order marked as Prepared`, 'success');
    // Phase 6D.1: broadcast ORDER_PREPARED to kitchen and intelligence panels instantly.
    // broadcast-sync.js forwards this via BroadcastChannel — no polling delay.
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('ORDER_PREPARED', { orderId: orderId, status: 'Prepared', _source: 'dashboard' });

    }
    setTimeout(loadOrders, 1500);

  } catch (e) {
    showToast(`⚠️ Prepare error: ${e.message}`, 'error');
  }
}

async function cancelOrder(row, orderId, phone, name) {
  // Phase 43.3 — Permission enforcement: cancel_order required (manager+)
  if (typeof DashboardPermissionGuard !== 'undefined' &&
      !DashboardPermissionGuard.can(DashboardPermissionGuard.PERMISSIONS.CANCEL_ORDER)) {

    if (typeof showToast === 'function') showToast('🚫 Manager or above required to cancel orders.', 'error');
    return;
  }
  try {
    await updateOrderStatus('', 'Cancelled', { row, orderId, phone: phone || '', name: name || '' });
    showToast('✕ Order cancelled', 'success');
    // Phase 6D.1: broadcast ORDER_CANCELLED so kitchen removes the card immediately.
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('ORDER_CANCELLED', { orderId: orderId, _source: 'dashboard' });

    }
    setTimeout(loadOrders, 1500);
  } catch(e) { showToast('⚠ Error: ' + e.message, 'error'); }
}
window.cancelOrder = cancelOrder;
// Phase 43.3 — re-export all guarded dashboard actions so console-triggered calls
// go through the same permission-checked function bodies.
window.markPaid                   = markPaid;
window.reprintOrderFromDashboard  = reprintOrderFromDashboard;
window.openTakeawaySettleModal    = openTakeawaySettleModal;
// Phase 43.4 — re-export settlement confirm + split to block console bypass
window.confirmSettlement          = confirmSettlement;
window.openSplitSettleModal       = (typeof openSplitSettleModal === 'function') ? openSplitSettleModal : window.openSplitSettleModal;

// AUTH HELPER — provided by shared/auth.js (getAuthToken).
// Removed local duplicate declaration; auth.js version is identical and already loaded.


// FIX: sends _id (if available) + full order metadata as fallback
// Backend uses _id for MongoDB lookup; extra fields allow webhook to fire regardless
async function updateOrderStatus(mongoId, status, extra = {}) {
  // ── 1. Retrieve token ──────────────────────────────────────
  const token = getAuthToken();
  if (!token) {
    throw new Error('Not authenticated — please log in again.');
  }

  // ── 2. Build payload ───────────────────────────────────────
  const payload = { status, ...extra };
  if (mongoId && mongoId.trim && mongoId.trim() !== '') {
    payload.id = mongoId.trim();
  }

  // ── 3. POST with Authorization header ─────────────────────
  let res;
  try {
    res = await fetch(BACKEND_URL + '/update-status', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token
      },
      body: JSON.stringify(payload)
    });
  } catch(e) {
    throw new Error('Network error reaching /update-status: ' + e.message);
  }

  // ── 4. Graceful error handling ─────────────────────────────
  if (res.status === 401) {
    console.error('❌  [/update-status] 401 Unauthorized — token missing or expired.');
    localStorage.removeItem('tf_token');
    throw new Error('Session expired. Please log out and log in again.');
  }
  if (res.status === 403) {
    console.error('❌  [/update-status] 403 Forbidden.');
    throw new Error('You do not have permission to perform this action.');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = body.message || ('Server returned HTTP ' + res.status);
    console.error('❌  [/update-status] Error response:', res.status, msg);
    throw new Error(msg);
  }

  // ── 5. Log webhook trigger result from server response ─────
  const data = await res.json().catch(() => ({}));

  return data;
}

// ═══════════════════════════════════════════════════════════════
//  EDIT ORDER MODAL — POS Cart Editor
//  State lives in _eomCart (array of cart items).
//  No manual total input. Bill auto-calculates.
// ═══════════════════════════════════════════════════════════════

let _eomCart = [];         // [{name, size, unitPrice, qty}]
let _eomCatFilter = 'All'; // active category tab

// ── helpers ──────────────────────────────────────────────────────
function _eomMenuItems() {
  // Use _allMenuItems (available only) if populated; fall back to MENU
  return (_allMenuItems && _allMenuItems.length) ? _allMenuItems : (MENU || []);
}

function _eomCartTotal() {
  const subtotal = _eomCart.reduce((s, i) => s + i.unitPrice * i.qty, 0);
  // [BILLING CLEANUP] Read GST rate and round-off mode from tf_billing_settings (Settings → Billing).
  let _eomGstRate = 0;
  let _roundOffMode = 'none';
  try {
    const _raw = localStorage.getItem('tf_billing_settings');
    if (_raw) {
      const _cfg = JSON.parse(_raw);
      if (typeof _cfg.gstPercent === 'number') _eomGstRate = _cfg.gstPercent / 100;
      if (_cfg.roundOffMode) _roundOffMode = _cfg.roundOffMode;
    }
  } catch (_) {}

  const gst         = Math.round(subtotal * _eomGstRate * 100) / 100;
  const totalRaw    = Math.round((subtotal + gst) * 100) / 100;
  // Apply round-off based on Settings → Billing → Round-Off Rules
  let total = totalRaw;
  if (_roundOffMode === 'nearest_1') {
    total = Math.round(totalRaw);
  } else if (_roundOffMode === 'nearest_0.5') {
    total = Math.round(totalRaw * 2) / 2;
  }
  const roundOff = parseFloat((total - totalRaw).toFixed(2));
  return { subtotal, gst, total, roundOff, roundOffMode: _roundOffMode };
}

// ── Open ──────────────────────────────────────────────────────────
function openEditModal(orderObj) {
  const order = typeof orderObj === 'string' ? JSON.parse(orderObj) : orderObj;

  // Store IDs
  document.getElementById('edit-order-id').value  = order['order id'] || order['order_id'] || '';
  document.getElementById('edit-order-row').value = order._row || '';

  // Populate optional fields
  document.getElementById('edit-name').value    = order.name || '';
  document.getElementById('edit-phone').value   = order.contact || '';
  document.getElementById('edit-table').value   = order['table number'] || '';
  const payMethod = (order['payment method'] || 'cash').toLowerCase();
  document.getElementById('edit-payment').value = payMethod;
  _eomSetPaymentBtn(payMethod);

  // Order badge
  const shortId = (order['order id'] || order['order_id'] || '').toString().slice(-6);
  const badgeEl = document.getElementById('eom-order-badge');
  if (badgeEl) badgeEl.textContent = shortId ? '#' + shortId : '';

  // Parse existing order items into cart
  _eomCart = _eomParseOrderItems(order);

  // Build menu tiles — load menu first if not yet loaded
  _eomCatFilter = 'All';
  const _menuLoaded = (_allMenuItems && _allMenuItems.length) || (MENU && MENU.length);
  if (!_menuLoaded) {
    // Show loading state in grid while fetching
    const _grid = document.getElementById('eom-menu-grid');
    if (_grid) _grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:28px;color:var(--text-dim);font-size:12px">Loading menu…</div>`;
    loadMenuItems().then(() => {
      _eomBuildMenuUI();
    });
  } else {
    _eomBuildMenuUI();
  }

  // Render cart
  _eomRenderCart();
  _eomRenderBill();

  document.getElementById('edit-modal').classList.add('open');
}

// Parse items from order object into _eomCart format
function _eomParseOrderItems(order) {
  const cart = [];
  // Try structured orderItems first (MongoDB orders have this)
  const structured = order.orderItems || order['order_items'];
  if (Array.isArray(structured) && structured.length) {
    for (const oi of structured) {
      const name = oi.name || oi.item_name || '';
      if (!name) continue;
      const qty  = parseInt(oi.qty || oi.quantity || 1, 10) || 1;
      const size = oi.size || null;
      // Try to look up unit price from menu
      const unitPrice = _eomLookupPrice(name, size) || parseFloat(oi.price || oi.unit_price || 0);
      cart.push({ name, size, unitPrice, qty });
    }
    return cart;
  }
  // Fallback: parse the food string "Butter Naan x2, Dal Makhani (Half) x1"
  const food = _normFoodStr(order.food || order['food']);
  if (!food) return cart;
  const parts = food.split(',').map(s => s.trim()).filter(Boolean);
  for (const part of parts) {
    // Patterns: "Item Name x2" or "Item Name (Half) x1" or "Item Name ×2"
    const m = part.match(/^(.+?)\s*[x×]\s*(\d+)\s*$/i);
    const name = m ? m[1].trim() : part.trim();
    const qty  = m ? parseInt(m[2], 10) : 1;
    // Detect half/full size
    const sizeM = name.match(/\((\w+)\)\s*$/i);
    const cleanName = sizeM ? name.replace(sizeM[0], '').trim() : name;
    const size = sizeM ? sizeM[1].toLowerCase() : null;
    const unitPrice = _eomLookupPrice(cleanName, size);
    cart.push({ name: cleanName, size, unitPrice, qty });
  }
  return cart;
}

// Lookup unit price from MENU for a given item name + optional size
function _eomLookupPrice(name, size) {
  const items = _eomMenuItems();
  const found = items.find(i => (_menuName(i) || '').toLowerCase() === name.toLowerCase());
  if (!found) return 0;
  if (size === 'half') return _menuHalfPrice(found) || 0;
  if (size === 'full') return _menuFullPrice(found) || 0;
  return _menuFixedPrice(found) || _menuFullPrice(found) || _menuHalfPrice(found) || 0;
}

// ── Close ─────────────────────────────────────────────────────────
function closeEditModal() {
  document.getElementById('edit-modal').classList.remove('open');
  _eomCart = [];
}

// Close on backdrop click
document.getElementById('edit-modal').addEventListener('click', function(e) {
  if (e.target === this) closeEditModal();
});

// ── Cart rendering ────────────────────────────────────────────────
function _eomRenderCart() {
  const listEl  = document.getElementById('eom-cart-list');
  const emptyEl = document.getElementById('eom-cart-empty');
  if (!listEl) return;

  if (!_eomCart.length) {
    listEl.innerHTML = '';
    if (emptyEl) emptyEl.style.display = '';
    _eomRenderBill();
    _eomRefreshMenuBadges();
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';

  listEl.innerHTML = _eomCart.map((item, idx) => {
    const lineTotal = item.unitPrice * item.qty;
    const sizeHtml  = item.size
      ? `<span class="eom-cart-size-pill">${item.size}</span>` : '';
    return `
    <div class="eom-cart-row" data-idx="${idx}">
      <div>
        <div class="eom-cart-name">${item.name}${sizeHtml}</div>
        <div style="font-size:11px;color:var(--text-dim);margin-top:2px;font-family:'JetBrains Mono',monospace">
          ₹${item.unitPrice} each
        </div>
      </div>
      <div class="eom-qty-wrap">
        <button class="eom-qty-btn" onclick="eomChangeQty(${idx},-1)">−</button>
        <span class="eom-qty-val">${item.qty}</span>
        <button class="eom-qty-btn" onclick="eomChangeQty(${idx},+1)">+</button>
      </div>
      <div class="eom-cart-price">₹${lineTotal}</div>
      <button class="eom-remove-btn" onclick="eomRemoveItem(${idx})" title="Remove">✕</button>
    </div>`;
  }).join('');

  _eomRenderBill();
  _eomRefreshMenuBadges();
}

function eomChangeQty(idx, delta) {
  if (!_eomCart[idx]) return;
  const newQty = _eomCart[idx].qty + delta;
  if (newQty <= 0) { eomRemoveItem(idx); return; }
  _eomCart[idx].qty = newQty;
  _eomRenderCart();
}

function eomRemoveItem(idx) {
  _eomCart.splice(idx, 1);
  _eomRenderCart();
}

// ── Bill summary ──────────────────────────────────────────────────
function _eomRenderBill() {
  const linesEl    = document.getElementById('eom-bill-lines');
  const subtotalEl = document.getElementById('eom-subtotal');
  const gstEl      = document.getElementById('eom-gst');
  const totalEl    = document.getElementById('eom-total');
  const roundRowEl = document.getElementById('eom-roundoff-row');
  const roundValEl = document.getElementById('eom-roundoff-val');

  if (!linesEl) return;

  const { subtotal, gst, total, roundOff, roundOffMode } = _eomCartTotal();

  linesEl.innerHTML = _eomCart.map(item => `
    <div class="eom-bill-line">
      <span class="eom-bill-line-name">${item.name}${item.size ? ` (${item.size})` : ''} ×${item.qty}</span>
      <span class="eom-bill-line-price">₹${item.unitPrice * item.qty}</span>
    </div>`).join('') || '<div style="font-size:12px;color:var(--text-dim);text-align:center;padding:8px">No items</div>';

  if (subtotalEl) subtotalEl.textContent = '₹' + subtotal;
  if (gstEl)      gstEl.textContent      = '₹' + gst;

  // Show/hide round-off row
  const showRound = (roundOffMode !== 'none' && roundOff !== 0);
  if (roundRowEl) roundRowEl.style.display = showRound ? '' : 'none';
  if (roundValEl && showRound) {
    roundValEl.textContent = (roundOff >= 0 ? '+' : '') + '₹' + roundOff.toFixed(2);
  }

  if (totalEl)    totalEl.textContent    = '₹' + total;
}

// ── Menu UI ───────────────────────────────────────────────────────
function _eomBuildMenuUI() {
  const items = _eomMenuItems().filter(i => i.available !== false);
  const cats  = ['All', ...new Set(items.map(i => _menuCategory(i) || 'Other').filter(Boolean))];
  const tabsEl = document.getElementById('eom-cat-tabs');
  if (tabsEl) {
    tabsEl.innerHTML = cats.map(c =>
      `<button class="eom-cat-tab ${c === _eomCatFilter ? 'active' : ''}" onclick="eomSetCat('${c}')">${c}</button>`
    ).join('');
  }
  _eomRenderMenuGrid(items);
}

function eomSetCat(cat) {
  _eomCatFilter = cat;
  document.querySelectorAll('.eom-cat-tab').forEach(t => {
    t.classList.toggle('active', t.textContent === cat);
  });
  const items = _eomMenuItems().filter(i => i.available !== false);
  const filtered = cat === 'All' ? items : items.filter(i => (_menuCategory(i) || 'Other') === cat);
  _eomRenderMenuGrid(filtered);
}

function eomFilterMenu(query) {
  const q = query.trim().toLowerCase();
  const items = _eomMenuItems().filter(i => i.available !== false);
  const filtered = q
    ? items.filter(i => (_menuName(i)||'').toLowerCase().includes(q) || (_menuCategory(i)||'').toLowerCase().includes(q))
    : (_eomCatFilter === 'All' ? items : items.filter(i => (_menuCategory(i)||'Other') === _eomCatFilter));
  _eomRenderMenuGrid(filtered);
}

function _eomRenderMenuGrid(items) {
  const grid = document.getElementById('eom-menu-grid');
  if (!grid) return;

  if (!items.length) {
    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:28px;color:var(--text-dim);font-size:12px">No items found</div>`;
    return;
  }

  grid.innerHTML = items.map(item => {
    const name   = _menuName(item);
    const halfP  = _menuHalfPrice(item);
    const fullP  = _menuFullPrice(item);
    const fixedP = _menuFixedPrice(item);
    const isHF   = (halfP > 0 && fullP > 0) || (item.type||'').toLowerCase() === 'half-full';

    // Cart quantity badge
    const inCartQty = _eomCart
      .filter(c => c.name.toLowerCase() === name.toLowerCase())
      .reduce((s, c) => s + c.qty, 0);

    let priceText = '';
    if (isHF) priceText = `H ₹${halfP} / F ₹${fullP}`;
    else priceText = `₹${fixedP}`;

    const safeItem = JSON.stringify(item).replace(/"/g, '&quot;');
    return `
      <div class="eom-menu-tile ${inCartQty > 0 ? 'in-cart' : ''}" onclick='eomAddItem(${safeItem})'>
        <div class="eom-tile-badge">${inCartQty || ''}</div>
        <div class="eom-tile-name">${name}</div>
        <div class="eom-tile-price">${priceText}</div>
      </div>`;
  }).join('');
}

function _eomRefreshMenuBadges() {
  document.querySelectorAll('.eom-menu-tile').forEach(tile => {
    const nameEl = tile.querySelector('.eom-tile-name');
    if (!nameEl) return;
    const name = nameEl.textContent.trim();
    const qty = _eomCart.filter(c => c.name.toLowerCase() === name.toLowerCase()).reduce((s, c) => s + c.qty, 0);
    tile.classList.toggle('in-cart', qty > 0);
    const badge = tile.querySelector('.eom-tile-badge');
    if (badge) badge.textContent = qty || '';
  });
}

// ── Add item from menu tile ───────────────────────────────────────
function eomAddItem(itemObj) {
  if (typeof itemObj === 'string') itemObj = JSON.parse(itemObj);
  const name  = _menuName(itemObj);
  const halfP = _menuHalfPrice(itemObj);
  const fullP = _menuFullPrice(itemObj);
  const isHF  = (halfP > 0 && fullP > 0) || (itemObj.type||'').toLowerCase() === 'half-full';

  if (isHF) {
    // Show half/full picker via existing hf-modal
    _eomShowHFPicker(itemObj);
    return;
  }

  const fixedP = _menuFixedPrice(itemObj);
  const existing = _eomCart.find(c => c.name === name && !c.size);
  if (existing) { existing.qty++; }
  else { _eomCart.push({ name, size: null, unitPrice: fixedP, qty: 1 }); }
  _eomRenderCart();
}

// Reuse existing HF modal — wire callback back to _eomCart
function _eomShowHFPicker(itemObj) {
  const name  = _menuName(itemObj);
  const halfP = _menuHalfPrice(itemObj);
  const fullP = _menuFullPrice(itemObj);
  const box   = document.getElementById('hf-modal-overlay');
  if (!box) {
    // Fallback: just add Full
    const e2 = _eomCart.find(c => c.name === name && c.size === 'full');
    if (e2) e2.qty++;
    else _eomCart.push({ name, size: 'full', unitPrice: fullP, qty: 1 });
    _eomRenderCart();
    return;
  }

  box.innerHTML = `
    <div class="hf-modal-box">
      <div class="hf-modal-title">${name}</div>
      <div class="hf-modal-sub">Select size</div>
      <div style="display:flex;flex-direction:column;gap:10px">
        <button class="hf-btn" onclick="eomPickSize('${name.replace(/'/g,"\\'")}','half',${halfP})">
          <div class="hf-btn-label">Half</div>
          <div class="hf-btn-price">₹${halfP}</div>
        </button>
        <button class="hf-btn" onclick="eomPickSize('${name.replace(/'/g,"\\'")}','full',${fullP})">
          <div class="hf-btn-label">Full</div>
          <div class="hf-btn-price">₹${fullP}</div>
        </button>
        <button class="hf-btn-cancel" onclick="document.getElementById('hf-modal-overlay').classList.remove('open')">Cancel</button>
      </div>
    </div>`;
  // Portal fix: move to document.body so it escapes .modal-overlay stacking context
  if (box.parentNode !== document.body) {
    document.body.appendChild(box);
  }
  box.classList.add('open');
}

function eomPickSize(name, size, price) {
  const box = document.getElementById('hf-modal-overlay');
  if (box) box.classList.remove('open');
  const existing = _eomCart.find(c => c.name === name && c.size === size);
  if (existing) { existing.qty++; }
  else { _eomCart.push({ name, size, unitPrice: price, qty: 1 }); }
  _eomRenderCart();
}

// ── Payment toggle ────────────────────────────────────────────────
function eomSelectPayment(method, btn) {
  document.getElementById('edit-payment').value = method;
  document.querySelectorAll('#eom-pay-cash, #eom-pay-online').forEach(b => b.classList.remove('pos-pay-active'));
  if (btn) btn.classList.add('pos-pay-active');
}
function _eomSetPaymentBtn(method) {
  const cashBtn   = document.getElementById('eom-pay-cash');
  const onlineBtn = document.getElementById('eom-pay-online');
  if (!cashBtn || !onlineBtn) return;
  cashBtn.classList.toggle('pos-pay-active',   method !== 'online');
  onlineBtn.classList.toggle('pos-pay-active', method === 'online');
}

// ── Save ──────────────────────────────────────────────────────────
async function saveEditOrder() {
  const orderId = document.getElementById('edit-order-id').value;
  if (!orderId) { showToast('⚠ No order ID — cannot save', 'error'); return; }
  if (!_eomCart.length) { showToast('⚠ Cart is empty — add at least one item', 'error'); return; }

  const { total } = _eomCartTotal();

  // Build items string (legacy format) + structured array
  const itemsStr = _eomCart.map(i => {
    const sizeSuffix = i.size ? ` (${i.size.charAt(0).toUpperCase() + i.size.slice(1)})` : '';
    return `${i.name}${sizeSuffix} x${i.qty}`;
  }).join(', ');

  const orderItems = _eomCart.map(i => ({
    name:       i.name,
    size:       i.size || '',
    qty:        i.qty,
    unit_price: i.unitPrice,
    price:      i.unitPrice * i.qty,
  }));

  const payload = {
    customer:       document.getElementById('edit-name').value.trim(),
    phone:          document.getElementById('edit-phone').value.trim(),
    table:          document.getElementById('edit-table').value.trim(),
    items:          itemsStr,
    orderItems,
    amount:         total,
    payment_method: document.getElementById('edit-payment').value,
  };

  const btn = document.getElementById('eom-save-btn');
  if (btn) { btn.disabled = true; btn.querySelector('span').textContent = '⏳ Saving…'; }

  try {
    const token = getAuthToken();
    const res = await fetch(BACKEND_URL + '/api/orders/' + encodeURIComponent(orderId) + '/fields', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body:    JSON.stringify(payload)
    });
    if (!res.ok) {
      let errMsg = 'HTTP ' + res.status;
      try { const d = await res.json(); errMsg = d.message || errMsg; } catch (_) {}
      throw new Error(errMsg);
    }
    showToast('✓ Order updated successfully', 'success');
    closeEditModal();
    setTimeout(loadOrders, 1000);
  } catch(e) {
    showToast('⚠ Error saving edit: ' + e.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.querySelector('span').textContent = '💾 Save Changes'; }
  }
}

// ═══════════════════════════════════════
//  MENU SYSTEM — single source of truth
//  MENU[] is shared by Counter + Menu page.
//  Data comes from GET /api/menu (MongoDB).
//  Legacy Sheets path removed in Phase 4.
// ═══════════════════════════════════════
let MENU         = [];   // global — populated once, used everywhere
let _allMenuItems = [];  // alias kept for Counter compatibility
let counterItems = [];   // items added to current counter order

// ── Field-name helpers (handles item_name / name, full_price / price, etc.) ──
function _menuName(item)      { return item['item_name'] || item['name'] || ''; }
function _menuCategory(item)  { return item['category'] || item['cat'] || ''; }
function _menuType(item)      { return (item['type'] || 'fixed').toLowerCase().trim(); }

// Parse a price value — returns the number, or null if the cell is empty/missing
function _parsePrice(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (s === '' || s === '-') return null;
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

function _menuFixedPrice(item){
  return _parsePrice(item['fixed_price']) ?? _parsePrice(item['price']) ?? 0;
}
function _menuHalfPrice(item) {
  return _parsePrice(item['half_price'])  ?? _parsePrice(item['halfprice']) ?? _parsePrice(item['halfPrice']) ?? 0;
}
function _menuFullPrice(item) {
  return _parsePrice(item['full_price'])  ?? _parsePrice(item['fullprice']) ?? _parsePrice(item['fullPrice']) ?? 0;
}

function _menuAvailable(item) {
  // Phase 4: MongoDB stores available as a real boolean.
  // Legacy Sheets path stored it as string 'true'/'false'/'yes'/'no'.
  // Handle both so any cached Sheets items still render correctly.
  if (typeof item['available'] === 'boolean') return item['available'];
  const v = String(item['available'] ?? '').toLowerCase().trim();
  return v !== 'false' && v !== '0' && v !== 'no';
}

// Build the display price string — show whatever price columns have data
function _menuPriceStr(item) {
  const half  = _parsePrice(item['half_price'])  ?? _parsePrice(item['halfprice'])  ?? _parsePrice(item['halfPrice']);
  const full  = _parsePrice(item['full_price'])  ?? _parsePrice(item['fullprice'])  ?? _parsePrice(item['fullPrice']);
  const fixed = _parsePrice(item['fixed_price']) ?? _parsePrice(item['price']);
  const type  = _menuType(item);

  // If we have both half + full prices, show both regardless of type field
  if (half !== null && full !== null && (half > 0 || full > 0)) {
    return `H: ₹${half} / F: ₹${full}`;
  }
  // If only full price
  if (full !== null && full > 0) return `₹${full}`;
  // If only half price
  if (half !== null && half > 0) return `₹${half}`;
  // Fixed / single price
  if (fixed !== null && fixed > 0) return `₹${fixed}`;
  // All columns present but zero — show dashes so it's clear vs missing
  return '—';
}

async function loadMenuItems() {
  try {
    // Phase 4: load all items (incl. unavailable) for the Menu management page.
    // Counter page will separately filter to available: true via _allMenuItems.
    const res = await tfGet(BACKEND_URL + '/api/menu?all=1');

    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();

    MENU = (data.items || []).map(item => ({
      // Normalise MongoDB field names to match the helper functions
      // (_menuName, _menuCategory, etc.) which support both 'name' and 'item_name'
      _id:         item._id        || '',
      item_name:   item.name       || '',
      category:    item.category   || '',
      type:        item.type       || 'fixed',
      fixed_price: item.fixed_price != null ? item.fixed_price : 0,
      half_price:  item.half_price  != null ? item.half_price  : 0,
      full_price:  item.full_price  != null ? item.full_price  : 0,
      available:   item.available !== false,  // boolean from DB
    }));

    // Keep _allMenuItems in sync — Counter/EOM uses only available items
    _allMenuItems = MENU.filter(i => i.available !== false);

    // [DASHBOARD MENU REMOVED] renderMenuList() and _maybeShowImportPanel() removed —
    // dashboard no longer has embedded menu UI. Menu module handles its own rendering.

  } catch (err) {
    console.error('[Menu] Load error:', err);
    showToast('⚠ Menu load failed: ' + err.message, 'error');
  }
}

// ── searchMenu — Counter page ──
function searchMenu(query) {
  const resultsEl = document.getElementById('menu-results');

  if (!query || !query.trim()) {
    resultsEl.style.display = 'none';
    return;
  }

  if (!MENU.length) {
    loadMenuItems().then(() => { if (query.trim()) searchMenu(query); });
    resultsEl.innerHTML = `<div class="menu-result-item"><span class="menu-result-name" style="color:var(--text-dim)">Loading menu…</span></div>`;
    resultsEl.style.display = 'block';
    return;
  }

  const q = query.toLowerCase().trim();
  const matches = MENU.filter(item =>
    _menuAvailable(item) && (
      _menuName(item).toLowerCase().includes(q) ||
      _menuCategory(item).toLowerCase().includes(q)
    )
  );

  if (!matches.length) {
    resultsEl.innerHTML = `<div class="menu-result-item"><span class="menu-result-name" style="color:var(--text-dim)">No items found for "${query}"</span></div>`;
    resultsEl.style.display = 'block';
    return;
  }

  resultsEl.innerHTML = matches.map(item => {
    const safeItem = JSON.stringify(item).replace(/"/g, '&quot;');
    return `<div class="menu-result-item" onclick="selectMenuItem(${safeItem})">
      <div>
        <div class="menu-result-name">${_menuName(item)}</div>
        <div class="menu-result-cat">${_menuCategory(item)}</div>
      </div>
      <div class="menu-result-price">${_menuPriceStr(item)}</div>
    </div>`;
  }).join('');
  resultsEl.style.display = 'block';
}

// ── selectMenuItem — add raw Sheets row to counter order ──
function selectMenuItem(item) {
  if (typeof item === 'string') item = JSON.parse(item);
  document.getElementById('menu-search').value = '';
  document.getElementById('menu-results').style.display = 'none';

  const id   = _menuName(item);   // name is unique key from Sheets
  const type = _menuType(item);
  const existing = counterItems.find(ci => ci.id === id);
  if (existing) { existing.qty++; renderSelectedItems(); return; }

  counterItems.push({
    id,
    name:      _menuName(item),
    type,
    price:     _menuFixedPrice(item),
    halfPrice: _menuHalfPrice(item),
    fullPrice: _menuFullPrice(item),
    size:      (type === 'half-full' || (_menuHalfPrice(item) > 0 && _menuFullPrice(item) > 0)) ? 'full' : null,
    qty:       1
  });
  renderSelectedItems();
}

function renderSelectedItems() {
  const listEl = document.getElementById('selected-items-list');

  if (counterItems.length === 0) {
    listEl.innerHTML = '';
    updateCounterSummary();
    return;
  }

  listEl.innerHTML = counterItems.map((ci, idx) => {
    const sizeControls = ci.type === 'half-full'
      ? `<div class="size-btn-group">
          <button class="size-btn ${ci.size==='half'?'active':''}" onclick="setSize(${idx},'half')">Half</button>
          <button class="size-btn ${ci.size==='full'?'active':''}" onclick="setSize(${idx},'full')">Full</button>
        </div>`
      : '';

    return `<div class="selected-item-row">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <div class="selected-item-name">${ci.name}</div>
        <button class="remove-item-btn" onclick="removeItem(${idx})">✕</button>
      </div>
      <div class="selected-item-controls">
        ${sizeControls}
        <div class="qty-control" style="${ci.type==='half-full'?'':'margin-left:auto'}">
          <button class="qty-btn" onclick="changeQty(${idx},-1)">−</button>
          <span class="qty-val">${ci.qty}</span>
          <button class="qty-btn" onclick="changeQty(${idx},+1)">+</button>
        </div>
      </div>
    </div>`;
  }).join('');

  updateCounterSummary();
}

function setSize(idx, size) {
  counterItems[idx].size = size;
  renderSelectedItems();
}

function changeQty(idx, delta) {
  counterItems[idx].qty = Math.max(1, counterItems[idx].qty + delta);
  renderSelectedItems();
}

function removeItem(idx) {
  counterItems.splice(idx, 1);
  renderSelectedItems();
}

function getItemPrice(ci) {
  if (ci.type === 'half-full') {
    if (ci.size === 'half') return Number(ci.halfPrice) || 0;
    if (ci.size === 'full') return Number(ci.fullPrice) || 0;
    return Number(ci.fullPrice) || Number(ci.halfPrice) || 0;
  }
  return Number(ci.price) || 0;
}

function updateCounterSummary() {
  const summaryEl = document.getElementById('summary-items');
  const totalEl   = document.getElementById('summary-total');
  const btn       = document.getElementById('place-order-btn');

  if (counterItems.length === 0) {
    summaryEl.innerHTML = `<div style="color:var(--text-dim);font-size:13px;text-align:center;padding:20px 0">No items added yet</div>`;
    totalEl.textContent = '₹0';
    if (btn) btn.disabled = true;
    return;
  }

  let total = 0;
  summaryEl.innerHTML = counterItems.map(ci => {
    const price     = getItemPrice(ci);
    const lineTotal = price * (ci.qty || 1);
    total += lineTotal;
    const detail = ci.type === 'half-full' ? ` (${ci.size || 'full'})` : '';
    return `<div class="summary-line">
      <span class="summary-line-name">${ci.name}</span>
      <span class="summary-line-detail">× ${ci.qty}${detail}</span>
      <span class="summary-line-price">₹${lineTotal}</span>
    </div>`;
  }).join('');

  totalEl.textContent = '₹' + total;

  // Enable button only if at least one item has price > 0 AND qty > 0
  const hasValidItem = counterItems.some(ci => getItemPrice(ci) > 0 && ci.qty > 0);
  if (btn) btn.disabled = !hasValidItem;
}


// [OLD MENU LISTENERS CLEANED] nav-counter no longer triggers loadMenuItems() here.
// Counter is a standalone page (counter.html) and loads its own menu data independently.

// ═══════════════════════════════════════
//  MENU MANAGEMENT (Menu page) — REMOVED FROM DASHBOARD (Phase 7G cleanup)
//  ────────────────────────────────────────────────────────────────────────
//  The embedded dashboard menu UI (renderMenuList, filterMenuList,
//  editMenuItem, resetMenuForm, saveMenuItem, deleteMenuItem,
//  toggleMenuAvailability, importMenuFromSheet, _maybeShowImportPanel,
//  _buildMenuItemCard, togglePriceFields) has been removed.
//
//  These functions now live exclusively in /menu/menu.js.
//
//  Shared menu data layer (MENU[], _allMenuItems, loadMenuItems,
//  _menuName, _menuCategory, _menuType, _menuFixedPrice, _menuHalfPrice,
//  _menuFullPrice, _menuAvailable, _menuPriceStr) is PRESERVED below.
//  Counter + EOM modal still depend on it.
// ═══════════════════════════════════════


// ═══════════════════════════════════════
//  TOAST
// ═══════════════════════════════════════
function showToast(msg, type = 'success') {
  // ── Phase 6C.1: route through centralized notify system when available ──
  // This keeps the existing #toast DOM element working identically while
  // also firing TFToast (stacked, animated) + TFLog + TFSound if notify.js loaded.
  if (typeof notify !== 'undefined') {
    var notifyType = type === 'success' ? 'success'
                   : type === 'error'   ? 'error'
                   : type === 'info'    ? 'info'
                   :                     'warning';
    notify[notifyType](msg);
  }
  // Preserve original single-toast DOM element (dashboard.html #toast)
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = `toast ${type} show`;
  setTimeout(() => { t.className = 'toast'; }, 3500);
}

// ═══════════════════════════════════════
//  INIT
// ═══════════════════════════════════════
window.addEventListener('DOMContentLoaded', () => {
  // ── AUTH GUARD ─────────────────────────────────────────────────────────
  // Prevent direct URL access to dashboard without a valid session token.
  // If tf_token is absent the login screen stays visible (default CSS state)
  // and the app shell remains hidden — no redirect needed for a single-page file.
  // If tf_token is present, restore the authenticated session automatically.
  // Delegates to shared/auth.js helpers (isLoggedIn, getRole).
  const _token = getToken();
  const _user  = getUser();

  if (!_token || !_user) {
    // No valid session — redirect to centralized login (auth is handled by login.html)
    window.location.replace('../login/login.html');
    return;
  }

  // ── ROLE GUARD ──────────────────────────────────────────────────────────
  // Only superadmin is blocked — they have their own dedicated panel.
  // Staff AND admin/owner are all allowed to use the POS dashboard.
  // Admin/owner enter via services.html but can navigate to dashboard freely.
  const _role = getRole();
  if (_role === 'superadmin') {
    window.location.replace('../superadmin/superadmin.html');
    return;
  }
  // staff / admin / restaurant / empty → all allowed into the POS dashboard
  // ── END ROLE GUARD ─────────────────────────────────────────────────────

  // Valid session token found — app is already visible (display:flex set in HTML)
  // Ensure login-screen stays hidden (belt-and-suspenders)
  document.getElementById('login-screen').style.display = 'none';
  selectedDate = getTodayStr();
  document.getElementById('sales-date-input').value = selectedDate;
  // Load settings + orders in a single bundle call (Phase 63.0)
  initDashboard();
  startAutoRefresh();

  // ── Phase 6A.2: Start live config sync unconditionally from the main init path.
  // TFConfigSync.start() must be called here — NOT only inside the TFSession
  // validateToken callback — because if TFSession is absent or validateToken
  // rejects for any reason, the entire polling system would silently never start.
  // start() is idempotent: calling it again from _phase4aDOMRestore is safe.
  TFConfigSync.start();

  // ── END AUTH GUARD ─────────────────────────────────────────────────────
});


// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7J.1 — Analytics/CRM EXTRACTION STUB
//
//  CRM (Customer Intelligence) and all report/analytics functions have been
//  moved to the dedicated Intelligence module:
//    frontend/intelligence/intelligence.js
//
//  Data is served by the shared layer:
//    frontend/assets/js/shared/analytics-api.js
//
//  Dashboard no longer handles:
//    • Customer management (CRM)
//    • Revenue reports / charts
//    • Analytics aggregation
//    • Report rendering
//
//  If dashboard.html still has customers/reports pages embedded, they are
//  now stub pages that redirect to intelligence.html.
//
//  Backward-compat stubs: the functions below ensure no errors if any
//  legacy call sites (including saved workspace state) still invoke these
//  names. They redirect cleanly to intelligence.html.
// ═══════════════════════════════════════════════════════════════════════════

/** @deprecated Phase 7J.1 — Redirects to intelligence.html */
function initCustomersPage() {

  window.location.href = '../intelligence/intelligence.html';
}

/** @deprecated Phase 7J.1 — Redirects to intelligence.html */
function initReportsPage() {

  window.location.href = '../intelligence/intelligence.html';
}

/** @deprecated Phase 7J.1 — no-op stubs to avoid runtime errors */
function setCrmFilter()    {}
function filterCustomers() {}
function renderCrmTable()  {}
function openCrmDrawer()   {}
function closeCrmDrawer()  {}
function setRptRange()     {}
function renderReportsPage() {}

// Keep these variables declared to avoid ReferenceErrors from any cached code
var CRM_CUSTOMERS = [];
var _crmFilter    = 'all';
var _crmSearch    = '';


/* ══ RESPONSIVE SIDEBAR DRAWER ══ */
function toggleSidebar() {
  const sidebar  = document.getElementById('main-sidebar');
  const overlay  = document.getElementById('sidebar-overlay');
  const hamburger = document.getElementById('hamburger-btn');
  const isOpen   = sidebar.classList.contains('drawer-open');
  if (isOpen) {
    sidebar.classList.remove('drawer-open');
    overlay.classList.remove('open');
    hamburger.classList.remove('open');
  } else {
    sidebar.classList.add('drawer-open');
    overlay.classList.add('open');
    hamburger.classList.add('open');
  }
}

function closeSidebar() {
  const sidebar   = document.getElementById('main-sidebar');
  const overlay   = document.getElementById('sidebar-overlay');
  const hamburger = document.getElementById('hamburger-btn');
  sidebar.classList.remove('drawer-open');
  overlay.classList.remove('open');
  hamburger.classList.remove('open');
}

// Close sidebar on Escape key
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') closeSidebar();
});

// ══════════════════════════════════════════════════════════
//  BILL GENERATION — ON-DEMAND ONLY
//  printBillForOrder(order) is called ONLY from the
//  "Print Bill" button inside each order card/strip.
//  It is NEVER called automatically on place order.
//  placeOrder() → printKOT() only.
//  PRINT_ENABLED=OFF → button is hidden, function is a no-op.
// ══════════════════════════════════════════════════════════

/**
 * printBillForOrder(order)
 * Called only from the "Print Bill" button in each order row.
 * Builds customer receipt HTML from the saved order object and
 * sends it to the local Print Agent silently. No popup. No modal.
 *
 * @param {object} order  – the saved order row object from the orders list
 */
async function printBillForOrder(order, _btn) {
  // ── PRINT_ENABLED guard — button is hidden when OFF, but guard here too ─
  if (!PRINT_ENABLED) {

    return;
  }

  // ── Prevent double-click: disable button immediately ────────────────────
  // _btn is passed from the onclick handler so we can disable it right away
  // before the async generateBill() call completes.
  if (_btn) {
    _btn.disabled    = true;
    _btn.textContent = '⏳ Printing…';
  }

  // ── FIX-BILL-2: Build orderData for generateBill ────────────────────────────
  // Priority 1 — use orderItems[] (structured, has unit prices) preserved by
  //   the FIX-BILL-1 patch in loadOrders().
  // Priority 2 — fall back to parsing the food string (prices will be 0 but
  //   item names and quantities are still correct).
  // Priority 3 — if even food is empty (WhatsApp/webhook orders that stored
  //   only the structured array), attempt to reconstruct food from orderItems.

  const _rawTotal = parseFloat(
    (order['total_bill'] || order['total bill'] || '0').toString().replace(/[^\d.]/g, '')
  ) || 0;

  // ── FIX-BILL-2a: Rebuild food string from orderItems when food field is empty
  let _food = _normFoodStr(order.food);
  if (!_food.trim() && Array.isArray(order.orderItems) && order.orderItems.length) {
    _food = order.orderItems.map(i => {
      const nm  = i.name || i.item_name || '';
      const sz  = i.size ? ' (' + i.size + ')' : '';
      const qty = i.qty  || i.quantity  || 1;
      return nm + sz + ' x' + qty;
    }).join(', ');

  }

  // ── FIX-BILL-2b: Build items array — prefer orderItems (has prices)
  let _items;
  if (Array.isArray(order.orderItems) && order.orderItems.length) {
    // Structured data from MongoDB — use directly; normalise field names
    _items = order.orderItems.map(i => ({
      name:  i.name  || i.item_name || '',
      size:  i.size  || '',
      qty:   parseInt(i.qty || i.quantity || 1, 10) || 1,
      price: parseFloat(i.unit_price || i.price || i.unitPrice || 0) || 0,
    })).filter(i => i.name);

  } else {
    // Fallback — parse the comma-separated food string
    _items = _food.split(',').map(s => {
      s = s.trim();
      // Supports "Butter Chicken (Full) x2", "2x Butter Chicken", "Item ×2"
      const fwd = s.match(/^(.+?)\s*[x×]\s*(\d+)\s*$/i);
      const rev = s.match(/^(\d+)\s*[x×]\s*(.+)$/i);
      if (fwd) return { name: fwd[1].trim(), qty: parseInt(fwd[2], 10), price: 0 };
      if (rev) return { name: rev[2].trim(), qty: parseInt(rev[1], 10), price: 0 };
      return { name: s, qty: 1, price: 0 };
    }).filter(i => i.name);

  }

  // ── Phase 7H.3.B: ORDER ID FIX — orderId and invoiceNumber are separate ──
  // Resolve invoiceNumber from InvoiceLifecycleManager so it prints correctly.
  const _fboOrderId = order['order id'] || order['order_id'] || order.orderId || '—';
  var _fboInvoiceNum = '';
  var _fboPrintLabel = '';
  if (typeof InvoiceLifecycleManager !== 'undefined' && _fboOrderId && _fboOrderId !== '—') {
    try {
      var _fboInvRec = InvoiceLifecycleManager.findByOrderId(_fboOrderId);
      if (_fboInvRec) {
        _fboInvoiceNum = _fboInvRec.invoiceNumber || '';
        _fboPrintLabel = _fboInvRec.printLabel    || 'PRINT #1';
      }
    } catch (_) {}
  }

  // Phase 37: Use billingSnapshot from counter -- NEVER recalculate.
  // Counter is single source of truth. Dashboard Bill button renders saved snapshot.
  // SNAP-VALID-FIX: grandTotal must be > 0 — KOT-only orders have a zeroed placeholder.
  const _fboSnap      = order.billingSnapshot || null;
  const _fboSnapValid = _fboSnap &&
    typeof _fboSnap.grandTotal   === 'number' && _fboSnap.grandTotal   > 0 &&
    typeof _fboSnap.baseSubtotal === 'number';

  const _fboTotal = _fboSnapValid ? _fboSnap.grandTotal : _rawTotal;

  const orderData = {
    orderId:       _fboOrderId,
    invoiceNumber: _fboInvoiceNum,
    printLabel:    _fboPrintLabel,
    name:    order['name']         || order['customer']     || '—',
    phone:   order['contact']      || '',
    table:   order['table number'] || order.table           || '—',
    payment: order['payment method'] || order.paymentMethod || (_fboSnapValid && _fboSnap.paymentMode) || '—',
    total:   _fboTotal,
    items:   _items,
    _precomputedTotal: _fboTotal,
    ...( _fboSnapValid ? {
      baseSubtotal:  _fboSnap.baseSubtotal,
      modifierTotal: typeof _fboSnap.modifierTotal === 'number' ? _fboSnap.modifierTotal : 0,
      taxTotal:      _fboSnap.taxTotal,
      discountAmt:   typeof _fboSnap.discountAmt   === 'number' ? _fboSnap.discountAmt   : 0,
      roundOffDiff:  typeof _fboSnap.roundOffDiff  === 'number' ? _fboSnap.roundOffDiff  : 0,
      roundOffRule:  _fboSnap.roundOffRule || 'none',
      grandTotal:    _fboSnap.grandTotal,
    } : (function() {
      // Legacy order -- no snapshot. Force canonical path, skip GST recalc.
      // LEGACY-TOTAL-FIX: if _rawTotal is 0 but items have prices, derive from items.
      var _legacyBase = _rawTotal;
      if (!_legacyBase && _items && _items.length) {
        _legacyBase = _items.reduce(function(s, i) { return s + ((Number(i.price) || 0) * (Number(i.qty) || 1)); }, 0);
      }
      return {
        baseSubtotal:  _legacyBase,
        grandTotal:    _legacyBase,
        taxTotal:      0,
        discountAmt:   0,
        roundOffDiff:  0,
        modifierTotal: 0,
      };
    })()),
  };

  // ── FIX-BILL-3: Safety check — abort early with a clear error if content
  //    would be empty so staff know immediately instead of getting a blank page.
  if (!orderData.items.length && !_rawTotal) {
    console.error('[printBillForOrder] FIX-BILL-3: No items AND no total — aborting print to avoid blank receipt.');
    showToast('⚠ Bill content is empty — cannot print', 'error');
    if (_btn) { _btn.disabled = false; _btn.textContent = '🧾 Bill'; }
    return;
  }

  // TASK 3: Verify order data exists before printing

  // TASK 1 & 2: Generate bill content synchronously as a safety preview;
  // the full formatted receipt is built inside generateBill() with GST/settings.
  // This helper ensures 'content' is never undefined before printing.
  function generateBillContent(od) {
    if (!od) return '';
    return [
      '    BILL RECEIPT',
      '==============================',
      'Order ID: ' + (od.orderId || '—'),
      'Type    : ' + (od.type    || 'N/A'),
      'Time    : ' + new Date().toLocaleString(),
      '------------------------------',
      'Items:',
      (od.items || []).map(i => '  ' + (i.name || '') + ' x' + (i.qty || 1) + '  ₹' + (i.price || 0)).join('\n'),
      '------------------------------',
      'TOTAL: ₹' + (od.total || od._precomputedTotal || 0),
      '',
      'Thank You!',
    ].join('\n');
  }

  const previewContent = generateBillContent(orderData);

  if (!previewContent || previewContent.trim() === '') {
    showToast('⚠ Bill content empty', 'error');
    if (_btn) { _btn.disabled = false; _btn.textContent = '🧾 Bill'; }
    return;
  }

  try {
    await generateBill(orderData, _btn);

    // ── TASK 2: Persist billPrinted=true to backend so state survives refresh ──
    const orderId = _fboOrderId !== '—' ? _fboOrderId : (order['order id'] || order['order_id'] || order.id);
    const token   = getAuthToken();
    try {
      const resp = await fetch('/api/orders/mark-bill-printed', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body:    JSON.stringify({ orderId }),
      });
      const data = await resp.json();
    } catch (apiErr) {
      console.error('[printBillForOrder] Failed to persist billPrinted — order may reappear after refresh:', apiErr);
    }

    // ── TASK 3: Update in-memory order so UI reflects change immediately ─────
    const liveOrder = (typeof allOrders !== 'undefined')
      ? allOrders.find(o => (o['order id'] || o['order_id'] || o.id) === orderId)
      : null;
    if (liveOrder) {
      liveOrder.billPrinted = true;

    }
    // Also mark the passed-in reference directly (covers counter/card re-renders)
    order.billPrinted = true;

    // Re-render so the order leaves New Orders and Bill button disappears
    if (typeof renderAll === 'function') renderAll();

    // Phase 7H.7 — Emit INVOICE_FINALIZED so link engine + drawer update instantly
    if (typeof eventBus !== 'undefined') {
      try {
        var _invNumForEmit = orderData.invoiceNumber || '';
        if (!_invNumForEmit && orderId && typeof InvoiceLifecycleManager !== 'undefined') {
          var _latestRec = InvoiceLifecycleManager.findByOrderId(orderId);
          if (_latestRec) _invNumForEmit = _latestRec.invoiceNumber || '';
        }
        eventBus.emit('INVOICE_FINALIZED', {
          orderId:       orderId,
          invoiceNumber: _invNumForEmit,
          printLabel:    orderData.printLabel || 'PRINT #1',
          _source:       'dashboard',
        });

      } catch (_efErr) {

      }
    }
    // ── END Patch 3 ───────────────────────────────────────────────────────────

  } catch (err) {
    console.error('[printBillForOrder] error:', err);
    // Re-enable button on error so user can try again
    if (_btn) { _btn.disabled = false; _btn.textContent = '🧾 Bill'; }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  reprintOrderFromDashboard(order, _btn)
//  Phase 7H.3.B — Dashboard Reprint Authority
//
//  This is the ONLY authorised reprint path. Counter staff cannot call this.
//  Flow:
//    1. Look up finalized invoice via InvoiceLifecycleManager
//    2. Call InvoiceLifecycleManager.recordReprint() → increments Layer 3 seq
//    3. Build orderData with correct orderId / invoiceNumber / printLabel
//    4. Print via generateBill() (delegated to print-helpers.js)
//    5. Ledger updates automatically via invoice:reprinted event
//
//  NEVER:
//    ❌ creates a new invoice number
//    ❌ creates a new order
//    ❌ fires ORDER_CREATED
//    ❌ affects revenue, analytics, or intelligence totals
// ═══════════════════════════════════════════════════════════════════════════

async function reprintOrderFromDashboard(order, _btn) {
  // Phase 43.3 — Permission enforcement: reprint_bill required (cashier+)
  if (typeof DashboardPermissionGuard !== 'undefined' &&
      !DashboardPermissionGuard.can(DashboardPermissionGuard.PERMISSIONS.REPRINT_BILL)) {

    if (typeof showToast === 'function') showToast('🚫 You do not have permission to reprint bills.', 'error');
    if (_btn) { _btn.disabled = false; _btn.textContent = '🔁 Reprint'; }
    return;
  }
  if (!PRINT_ENABLED) {

    return;
  }

  if (_btn) {
    _btn.disabled    = true;
    _btn.textContent = '⏳ Reprinting…';
  }

  const orderId = order['order id'] || order['order_id'] || order.orderId || order.id || '';

  // ── Step 1: Look up finalized invoice record ──────────────────────────────
  var _invRecord = null;
  if (typeof InvoiceLifecycleManager !== 'undefined') {
    try {
      _invRecord = InvoiceLifecycleManager.findByOrderId(orderId);
      if (!_invRecord && orderId) {
        // Fallback: try by invoice number if orderId is actually an invoice number
        _invRecord = InvoiceLifecycleManager.findByInvoiceNumber(orderId);
      }
    } catch (_ilmErr) {

    }
  }

  // ── Step 2: Record reprint in InvoiceLifecycleManager (Layer 3 increment) ─
  var _updatedRecord = null;
  var _printLabel    = '';
  var _invoiceNumber = (_invRecord && _invRecord.invoiceNumber) || '';

  if (_invRecord && _invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
    try {
      var _cashierName = (typeof currentUserName !== 'undefined' && currentUserName) ||
                         (typeof currentUser    !== 'undefined' && currentUser && (currentUser.name || currentUser.email)) || '';
      _updatedRecord = InvoiceLifecycleManager.recordReprint(_invoiceNumber, _cashierName);
      _printLabel    = (_updatedRecord && _updatedRecord.printLabel) || '';

    } catch (_reprintErr) {

    }
  } else {

  }

  // ── Step 3: Build orderData — orderId and invoiceNumber are ALWAYS separate ─
  // Phase 37: Use saved billingSnapshot when present — NEVER recalculate.
  // Counter is single source of truth. Dashboard is render-only.
  const _snap = order.billingSnapshot || null;
  // SNAP-VALID-FIX: grandTotal > 0 required — KOT-only orders have a zeroed placeholder.
  const _snapValid = _snap &&
    typeof _snap.grandTotal   === 'number' && _snap.grandTotal   > 0 &&
    typeof _snap.baseSubtotal === 'number';

  if (_snapValid) {

  } else {

  }

  const _rawTotal = _snapValid
    ? _snap.grandTotal
    : parseFloat(
        (order['total_bill'] || order['total bill'] || order.total || '0').toString().replace(/[^\d.]/g, '')
      ) || 0;

  let _items;
  if (Array.isArray(order.orderItems) && order.orderItems.length) {
    _items = order.orderItems.map(i => ({
      name:  i.name  || i.item_name || '',
      size:  i.size  || '',
      qty:   parseInt(i.qty || i.quantity || 1, 10) || 1,
      price: parseFloat(i.unit_price || i.price || i.unitPrice || 0) || 0,
    })).filter(i => i.name);
  } else {
    const _foodStr = order.food || '';
    _items = _foodStr.split(',').map(s => {
      s = s.trim();
      const fwd = s.match(/^(.+?)\s*[x×]\s*(\d+)\s*$/i);
      const rev = s.match(/^(\d+)\s*[x×]\s*(.+)$/i);
      if (fwd) return { name: fwd[1].trim(), qty: parseInt(fwd[2], 10), price: 0 };
      if (rev) return { name: rev[2].trim(), qty: parseInt(rev[1], 10), price: 0 };
      return { name: s, qty: 1, price: 0 };
    }).filter(i => i.name);
  }

  const orderData = {
    // ── Phase 7H.3.B: ORDER ID FIX — orderId and invoiceNumber are separate ─
    orderId:       orderId,                    // permanent ORD-XXXXXXXXXX
    invoiceNumber: _invoiceNumber || '',       // finalized BILL-2025-26-NNNN
    printLabel:    _printLabel    || '',       // REPRINT #N — stamped on bill

    // Standard fields
    name:    order['name']          || order['customer'] || '—',
    phone:   order['contact']       || '',
    table:   order['table number']  || order.table       || '—',
    payment: order['payment method']|| order.paymentMode || order.paymentMethod || (_snapValid && _snap.paymentMode) || '—',
    total:   _rawTotal,
    items:   _items,
    _precomputedTotal: _rawTotal,

    // ── Phase 37: Canonical billing snapshot fields — used by generateBill()
    // to skip GST/discount recalculation and render exactly the original bill. ──
    // NEW ORDERS: full snapshot from DB → all fields present, exact match guaranteed.
    // LEGACY ORDERS (no snapshot): pass grandTotal only — print-helpers will print
    //   saved total as-is without any GST recalculation.
    ...(  _snapValid ? {
      baseSubtotal:  _snap.baseSubtotal,
      modifierTotal: typeof _snap.modifierTotal === 'number' ? _snap.modifierTotal : 0,
      taxTotal:      _snap.taxTotal,
      discountAmt:   typeof _snap.discountAmt   === 'number' ? _snap.discountAmt   : 0,
      roundOffDiff:  typeof _snap.roundOffDiff  === 'number' ? _snap.roundOffDiff  : 0,
      roundOffRule:  _snap.roundOffRule  || 'none',
      grandTotal:    _snap.grandTotal,
      chargesTotal:  typeof _snap.chargesTotal  === 'number' ? _snap.chargesTotal  : 0,
      chargesList:   Array.isArray(_snap.chargesList) ? _snap.chargesList : [],
    } : (function() {
      // Legacy fallback: no billingSnapshot available.
      // Derive GST from BillingConfigManager so GST lines appear correctly on reprint.
      var _legacyGstRate     = 0;
      var _legacyInclusive   = false;
      try {
        var _legacyCfg = (typeof BillingConfigManager !== 'undefined' && BillingConfigManager.getConfig)
          ? BillingConfigManager.getConfig() : null;
        if (_legacyCfg && _legacyCfg.gstEnabled !== false) {
          _legacyGstRate   = (parseFloat(_legacyCfg.gstPercent) || 0) / 100;
          _legacyInclusive = _legacyCfg.taxMode === 'inclusive';
        }
      } catch (e) {

      }
      var _legacySubtotal, _legacyTaxTotal;
      if (_legacyGstRate > 0 && _rawTotal > 0) {
        if (_legacyInclusive) {
          // Tax already inside rawTotal
          _legacySubtotal  = parseFloat((_rawTotal / (1 + _legacyGstRate)).toFixed(2));
          _legacyTaxTotal  = parseFloat((_rawTotal - _legacySubtotal).toFixed(2));
        } else {
          // Tax exclusive: rawTotal = subtotal + GST
          _legacySubtotal  = parseFloat((_rawTotal / (1 + _legacyGstRate)).toFixed(2));
          _legacyTaxTotal  = parseFloat((_rawTotal - _legacySubtotal).toFixed(2));
        }
      } else {
        _legacySubtotal = _rawTotal;
        _legacyTaxTotal = 0;
      }

      return {
        baseSubtotal:  _legacySubtotal,
        grandTotal:    _rawTotal,
        taxTotal:      _legacyTaxTotal,
        discountAmt:   0,
        roundOffDiff:  0,
        modifierTotal: 0,
      };
    })() ),
  };

  // ── Step 4: Print via shared print-helpers.js ─────────────────────────────
  try {
    await generateBill(orderData, _btn);

    // Phase 7H.7 — Emit INVOICE_REPRINT_SYNCED so drawer + ledger update instantly
    if (typeof eventBus !== 'undefined') {
      try {
        var _updCount   = (_updatedRecord && _updatedRecord.printCount) || '?';
        var _updLabel   = (_updatedRecord && _updatedRecord.printLabel) || _printLabel;
        var _repCashier = (typeof currentUserName !== 'undefined' && currentUserName) ||
          (typeof getAuthPayload === 'function' ? (getAuthPayload() || {}).userId || '' : '') ||
          localStorage.getItem('tf_username') || localStorage.getItem('userName') || '';
        eventBus.emit('INVOICE_REPRINT_SYNCED', {
          orderId:       orderId,
          invoiceNumber: _invoiceNumber,
          printCount:    _updCount,
          printLabel:    _updLabel,
          cashier:       _repCashier,
          fraudFlag:     typeof _updCount === 'number' && _updCount >= 3,
          _source:       'dashboard',
        });


      } catch (_rsErr) {

      }
    }
    // ── END Patch 4 ───────────────────────────────────────────────────────────

    if (typeof showToast === 'function') {
      showToast('🔁 Reprinted: ' + (_printLabel || 'Bill') + (orderId ? ' | Order: ' + orderId : ''), 'info');
    }
  } catch (err) {
    console.error('[reprintOrderFromDashboard] Print error:', err);
    if (typeof showToast === 'function') {
      showToast('❌ Reprint failed: ' + err.message, 'error');
    }
  } finally {
    if (_btn) {
      _btn.disabled    = false;
      _btn.textContent = '🔁 Reprint';
    }
  }
}

/**
 * generateBill(orderData, _btn)
 * [BILLING CLEANUP] Phase 7B.BILLING.1 — OLD DASHBOARD BILLING RUNTIME REMOVED.
 *
 * This stub delegates entirely to the shared print-helpers.js generateBill().
 * print-helpers.js is the SINGLE SOURCE OF TRUTH for:
 *   - fetching billSettings from Settings → Billing (/api/settings)
 *   - GST rate, taxInclusive mode, invoicePrefix, footerMsg
 *   - receipt line construction
 *   - calling printBill()
 *
 * The old inline implementation (8k chars, local settings fetch + GST engine)
 * has been stripped. Do NOT restore it here.
 *
 * Dependency: print-helpers.js must be loaded before dashboard.js in dashboard.html.
 * print-helpers.js exposes generateBill() on window; dashboard.js no longer overrides it.
 */
async function generateBill(orderData, _btn) {

  // The shared version (print-helpers.js) is exposed on window.generateBill.
  // Because print-helpers.js loads before dashboard.js, and dashboard.js
  // used to clobber it, we saved a reference as window._phGenerateBill.
  // See the script-order fix in dashboard.html.
  if (typeof window._phGenerateBill === 'function') {

    return window._phGenerateBill(orderData, _btn);
  }
  // If _phGenerateBill wasn't saved (e.g. load order differs), the current
  // window.generateBill IS the print-helpers version (this stub calls itself
  // guard would infinite-loop — prevent that):
  console.error('[BILLING RUNTIME] window._phGenerateBill not available. Ensure print-helpers.js loads before dashboard.js and sets window._phGenerateBill.');
  throw new Error('[BILLING CLEANUP] generateBill: shared print-helpers version not found. Check script load order.');
}

// ══════════════════════════════════════════════════════════
//  PRINT BILL — passthrough stub
//  [BILLING CLEANUP] Phase 7B.BILLING.1:
//  Old dashboard printBill() removed. Delegates to print-helpers.js shared version.
//  print-helpers.js exposes printBill() on window and manages:
//    - _printBillInProgress lock
//    - BILL_PRINTER name
//    - localhost:5001/print/bill fetch
//    - button re-enable / error handling
// ══════════════════════════════════════════════════════════
// _printBillInProgress: kept as a local sentinel so dashboard code that
// references this flag doesn't throw. The real lock is in print-helpers.js.
let _printBillInProgress = false;

function printBill(billContent, _triggerBtn, logoUrl) {

  if (typeof window._phPrintBill === 'function') {
    return window._phPrintBill(billContent, _triggerBtn, logoUrl);
  }
  // Fallback — if _phPrintBill wasn't saved, warn and no-op to avoid double-print
  console.error('[PRINT CONFIG] window._phPrintBill not available. Ensure print-helpers.js loads before dashboard.js.');
}

// ══════════════════════════════════════════════════════════
//  KOT — Kitchen Order Ticket
// ══════════════════════════════════════════════════════════
// ── KOT DUPLICATE PRINT GUARD ────────────────────────────────────────────────
// _kotPrintInProgress: simple in-flight lock (prevents double-click race)
// _kotPrintedOrderIds: Set of order IDs already printed THIS session.
//   Survives DOM re-renders (renderAll/loadOrders every 30s) because it lives
//   outside the DOM. Prevents the most common case: user clicks KOT, page
//   re-renders in 30s, user clicks again thinking first click failed.
// _kotPrintedOrderIds is intentionally NOT persisted to localStorage so a
//   deliberate page reload allows reprinting (e.g. paper jam recovery).
let _kotPrintInProgress  = false;
const _kotPrintedOrderIds = new Set();

// ══════════════════════════════════════════════════════════
//  generateKOTText(order) — 80mm thermal KOT plain-text template
//  ASCII-only, monospace layout, 32-char width.
//  Called by printKOT() and sendToPrinterKOT().
// ══════════════════════════════════════════════════════════
function generateKOTText(order) {
  if (!order || typeof order !== 'object') {
    console.error('[generateKOTText] Invalid order object:', order);
    return '';
  }

  const W       = 32;
  const border  = '='.repeat(W);
  const dashes  = '-'.repeat(W);
  const orderId = order['order id'] || order['order_id'] || order.orderId || '-';
  const table   = order['table number'] || order.table || '-';
  const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

  // Build items — same priority as before
  let parsedItems = [];
  if (Array.isArray(order.orderItems) && order.orderItems.length) {
    parsedItems = order.orderItems.map(i => ({
      quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
      name:     (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
    })).filter(i => i.name);
  } else if (Array.isArray(order.items) && order.items.length) {
    parsedItems = order.items.map(i => ({
      quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
      name:     (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
    })).filter(i => i.name);
  } else {
    const rawFood = _normFoodStr(order.food);
    parsedItems = rawFood.split(',').map(s => s.trim()).filter(Boolean).map(s => {
      const match = s.match(/^(\d+)[xX]\s*(.+)$/);
      if (match) return { quantity: match[1], name: match[2].trim() };
      return { quantity: 1, name: s };
    });
  }

  const itemLines = parsedItems.map(item => item.quantity + 'x ' + item.name).join('\n');

  return [
    '',
    border,
    '      KITCHEN ORDER TICKET',
    '              KOT',
    border,
    'Order : ' + orderId,
    'Table : ' + table,
    'Time  : ' + timeStr,
    dashes,
    'ITEMS:',
    dashes,
    itemLines,
    dashes,
    '',
    '',
  ].join('\n');
}

// ══════════════════════════════════════════════════════════
//  generateThermalBill(order) — 80mm thermal BILL plain-text template
//  ASCII-only, 40-char width, mirrors generateBill() structure.
//  Can be used as a standalone fallback bill generator.
// ══════════════════════════════════════════════════════════
function generateThermalBill(order) {
  if (!order || typeof order !== 'object') {
    console.error('[generateThermalBill] Invalid order object:', order);
    return '';
  }

  const W      = 40;
  const border = '='.repeat(W);
  const dashes = '-'.repeat(W);
  const thin   = '.'.repeat(W);

  const centre = (str) => {
    str = String(str || '');
    if (str.length >= W) return str.substring(0, W);
    const spaces = Math.floor((W - str.length) / 2);
    return ' '.repeat(spaces) + str;
  };

  const lr = (left, right) => {
    left  = String(left  || '');
    right = String(right || '');
    const total = left.length + right.length;
    if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
    return left + ' '.repeat(W - total) + right;
  };

  const now   = new Date();
  const pad   = n => String(n).padStart(2, '0');
  const date  = pad(now.getDate()) + '/' + pad(now.getMonth() + 1) + '/' + now.getFullYear();
  const h12   = now.getHours() % 12 || 12;
  const ampm  = now.getHours() < 12 ? 'AM' : 'PM';
  const time  = pad(h12) + ':' + pad(now.getMinutes()) + ' ' + ampm;

  const orderId   = order.orderId || order['order id'] || '-';
  const table     = order.table || order['table number'] || '-';
  const payment   = order.payment || 'Cash';
  const custName  = order.name || '';
  const total     = parseFloat(order.total || order._precomputedTotal || 0);

  // Items
  // NOTE: order.orderItems[].price from counter.js is ALREADY the qty-inclusive
  // line total (unit_price * qty) — see counter.js _buildOrderContext():
  // `price: effectiveUnit * (i.qty || 1)`. Map it straight through as the line
  // total here; do NOT multiply by qty again below (that previously squared
  // the quantity and inflated printed bill amounts).
  const items = Array.isArray(order.items) && order.items.length ? order.items
    : Array.isArray(order.orderItems) && order.orderItems.length
      ? order.orderItems.map(i => ({ name: i.name || i.item_name || '', qty: parseInt(i.qty || i.quantity || 1), price: parseFloat(i.price || 0) }))
      : [];

  const hasPrices = items.some(i => (i.price || 0) > 0);
  const subtotal  = hasPrices ? items.reduce((s, i) => s + (i.price || 0), 0) : total;
  const grandTotal = total || subtotal;

  const itemLines = items.map(item => {
    const name  = (item.name || item.item_name || '').trim();
    const qty   = item.qty || item.quantity || 1;
    if (hasPrices && item.price > 0) {
      const lineAmt = item.price.toFixed(0);
      return lr('  ' + qty + 'x ' + name, 'Rs.' + lineAmt);
    }
    return '  ' + qty + 'x ' + name;
  }).join('\n');

  const lines = [
    '',
    border,
    centre('RESTAURANT'),
    centre('Your Address Here'),
    centre('Tel: Your Phone'),
    border,
    centre('** TAX INVOICE **'),
    dashes,
    lr('Order: #' + orderId, 'Date: ' + date),
    lr('Time : ' + time,     'Table: ' + table),
    custName ? lr('Name : ' + custName, '') : null,
    dashes,
    hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
    thin,
    itemLines,
    dashes,
    lr('  Subtotal', 'Rs.' + subtotal.toFixed(0)),
    border,
    lr('  TOTAL', 'Rs.' + grandTotal.toFixed(0)),
    border,
    lr('  Payment:', payment.toUpperCase()),
    '',
    centre('THANK YOU! VISIT AGAIN'),
    '',
    '',
  ].filter(l => l !== null).join('\n');

  return lines;
}

function printKOT(order, _btn) {
  // ══ PRINT GUARD — SINGLE SOURCE OF TRUTH ════════════════════════════════
  // PRINT_ENABLED is the only variable that controls KOT printing.
  // Do NOT bypass or duplicate this check elsewhere.
  // ════════════════════════════════════════════════════════════════════════

  // TASK 4: Safety check — validate order object before proceeding
  if (!order || typeof order !== 'object') {
    console.error('[printKOT] Invalid order:', order);
    alert('Order data invalid — cannot print KOT');
    return;
  }

  if (!PRINT_ENABLED) {

    return;
  }

  const orderId = order['order id'] || order['order_id'] || '';

  // ── Order-ID deduplication ───────────────────────────────────────────────
  // If this order was already KOT-printed in this browser session, block it.
  // This survives DOM re-renders caused by the 30s auto-refresh polling.
  if (orderId && _kotPrintedOrderIds.has(orderId)) {

    if (_btn) {
      const orig = _btn.textContent;
      _btn.textContent = '✅ Already Printed';
      setTimeout(() => { _btn.textContent = orig; }, 2000);
    }
    return;
  }

  // ── In-flight lock (prevents rapid double-click) ─────────────────────────
  if (_kotPrintInProgress) {

    return;
  }

  _kotPrintInProgress = true;

  // Disable button immediately — DOM re-render may replace it, but this
  // covers the window between click and next renderAll().
  if (_btn) {
    _btn.disabled    = true;
    _btn.textContent = '⏳ Printing…';
  }


  const table   = order['table number'] || order.table || '—';

  // ── KOT-FIX-1: Build items — prefer orderItems[] (structured, mirrors FIX-BILL-2)
  // Priority 1 — order.orderItems[] array (MongoDB structured data with names + qty)
  // Priority 2 — order.food comma-separated string
  // Priority 3 — order.items[] (counter/POS shape: {name, qty, price})
  let parsedItems = [];

  if (Array.isArray(order.orderItems) && order.orderItems.length) {
    parsedItems = order.orderItems.map(i => ({
      quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
      name:     (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
    })).filter(i => i.name);

  } else if (Array.isArray(order.items) && order.items.length) {
    parsedItems = order.items.map(i => ({
      quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
      name:     (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
    })).filter(i => i.name);

  } else {
    // Fallback — parse food string
    const rawFood = _normFoodStr(order.food);
    if (!rawFood.trim()) {

    }
    parsedItems = rawFood.split(',').map(s => s.trim()).filter(Boolean).map(s => {
      const match = s.match(/^(\d+)[xX×]\s*(.+)$/);
      if (match) return { quantity: match[1], name: match[2].trim() };
      return { quantity: 1, name: s };
    });

  }

  // ── KOT-FIX-2: Guard — abort if no items to print ───────────────────────
  if (!parsedItems.length) {
    console.error('❌ [printKOT] KOT-FIX-2: No items found in order — aborting to prevent blank KOT.');
    if (typeof showToast === 'function') showToast('⚠ KOT content empty — no items in order', 'error');
    else alert('KOT content empty — no items found in order');
    _kotPrintInProgress = false;
    if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
    return;
  }

  // TASK 2: Generate plain-text KOT — DO NOT send HTML to thermal printer.
  // HTML tags are not supported; they cause blank/garbled output.
  const content = generateKOTText(order);

  // TASK 5: Guard — never send blank content to printer
  if (!content || content.trim() === '') {
    console.error('❌ [printKOT] KOT content is empty after generation — aborting.');
    if (typeof showToast === 'function') showToast('⚠ KOT content empty — no items in order', 'error');
    else alert('KOT content empty — no items found in order');
    _kotPrintInProgress = false;
    if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
    return;
  }

  // Mark order as printed BEFORE the fetch — so even if fetch is slow and
  // renderAll() fires in between, the button won't trigger a second print.
  if (orderId) _kotPrintedOrderIds.add(orderId);

  // Phase 10.5: Route through PrintService → window.printerAPI → IPC → PrintQueue
  if (typeof PrintService !== 'undefined') {
    PrintService.printKOT({ content: content, orderId: orderId })
      .then(function(r) {
        if (r && r.success) {

          // Phase 6C.1: emit PRINTER_SUCCESS through event bus
          if (typeof eventBus !== 'undefined') {
            eventBus.emit('PRINTER_SUCCESS', { job: 'KOT', orderId: orderId });
          }
          if (_btn) {
            _btn.textContent = '✅ KOT Sent!';
            setTimeout(function() { if (_btn && !_btn.disabled) _btn.textContent = '🍳 KOT'; }, 4000);
          }
        } else {
          throw new Error((r && r.error) || 'PrintService returned failure');
        }
      })
      .catch(function(err) {
        console.error('❌ [printKOT] PrintService error:', err);
        // Phase 6C.1: emit PRINTER_ERROR through event bus
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + err.message, orderId: orderId });
        }
        // On failure: remove from printed set so user CAN retry manually
        if (orderId) _kotPrintedOrderIds.delete(orderId);
        if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
      })
      .finally(function() {
        _kotPrintInProgress = false;
      });
  } else {
    console.error('❌ [printKOT] PrintService unavailable — KOT not sent for order', orderId,
      '— verify print-service.js loads before print-helpers.js');
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('PRINTER_ERROR', { message: 'PrintService not loaded', orderId: orderId });
    }
    if (orderId) _kotPrintedOrderIds.delete(orderId);
    if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
    _kotPrintInProgress = false;
  }
}

// Generates KOT HTML string from an order object.
// Used by sendKOTToPrint() to build the content before posting to the backend.
function generateKOT(order) {
  const orderId = order['order id'] || order['order_id'] || '-';
  const table   = order['table number'] || order.table || '-';

  // ── KOT-FIX-1 (generateKOT): same fallback priority as printKOT ─────────
  let parsedItems = [];
  if (Array.isArray(order.orderItems) && order.orderItems.length) {
    parsedItems = order.orderItems.map(i => ({
      quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
      name:     (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
    })).filter(i => i.name);
  } else if (Array.isArray(order.items) && order.items.length) {
    parsedItems = order.items.map(i => ({
      quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
      name:     (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
    })).filter(i => i.name);
  } else {
    const rawFood = _normFoodStr(order.food) || (typeof order === 'string' ? order : '');
    parsedItems = rawFood.split(',').map(s => s.trim()).filter(Boolean).map(s => {
      const match = s.match(/^(\d+)[xX\u00d7]\s*(.+)$/);
      if (match) return { quantity: match[1], name: match[2].trim() };
      return { quantity: 1, name: s };
    });
  }

  const W      = 32;
  const border = '='.repeat(W);
  const dashes = '-'.repeat(W);

  const itemLines = parsedItems.map(item =>
    item.quantity + 'x ' + item.name
  ).join('\n');

  return [
    '',
    border,
    '      KITCHEN ORDER TICKET',
    '             KOT',
    border,
    'Order : ' + orderId,
    'Table : ' + table,
    'Time  : ' + new Date().toLocaleTimeString('en-IN'),
    dashes,
    'ITEMS:',
    dashes,
    itemLines,
    dashes,
    '',
    '',
  ].join('\n');
}

// Sends a KOT print request through PrintService → window.printerAPI
// Phase 10.5: localhost:5001 direct fetch removed.
function sendKOTToPrint(order) {
  const content = generateKOT(order);
  // Phase 10.5: Route through PrintService → window.printerAPI
  if (typeof PrintService !== 'undefined') {
    PrintService.printKOT({ content: content })
      .then(function(r) {
        if (r && r.success) {  }
        else { console.error('KOT print error:', r && r.error); }
      })
      .catch(function(err) { console.error('KOT print error:', err); });
  } else {
    console.error('[sendKOTToPrint] PrintService unavailable — KOT not sent.');
  }
}

// ── KOT DUPLICATE PRINT GUARD ────────────────────────────────────────────────
// (Lock variables defined above with printKOT)

// Routes KOT content to the Print Agent.
// Called by placeOrder() autoPrint path with a JSON-serialised order payload.
// printKOT() handles all deduplication for manual button clicks.
// This function is for AUTOMATIC prints on order placement only.
function sendToPrinterKOT(content) {
  if (_kotPrintInProgress) {

    return;
  }
  _kotPrintInProgress = true;

  // TASK 2: Always use plain-text KOT — never send HTML to thermal printer
  let plainContent;
  try {
    const order = typeof content === 'string' ? JSON.parse(content) : content;
    plainContent = generateKOTText(order);
  } catch (e) {
    // If it's already a plain-text string (not JSON), use it directly
    if (typeof content === 'string' && !content.trim().startsWith('<') && !content.trim().startsWith('{')) {
      plainContent = content;
    } else {
      console.error('[sendToPrinterKOT] Could not parse order:', e);
      _kotPrintInProgress = false;
      return;
    }
  }

  // TASK 5: Guard — never send blank content
  if (!plainContent || plainContent.trim() === '') {
    console.error('[sendToPrinterKOT] KOT content is empty — aborting.');
    _kotPrintInProgress = false;
    return;
  }

  // Phase 10.5: Route through PrintService → window.printerAPI
  if (typeof PrintService !== 'undefined') {
    PrintService.printKOT({ content: plainContent })
      .then(function(r) {
        if (r && r.success) {  }
        else { console.error('❌ KOT print error:', r && r.error); }
      })
      .catch(function(err) { console.error('❌ KOT Print error', err); })
      .finally(function() {
        setTimeout(function() { _kotPrintInProgress = false; }, 2000);
      });
  } else {
    console.error('[sendToPrinterKOT] PrintService unavailable — KOT not sent.');
    setTimeout(function() { _kotPrintInProgress = false; }, 2000);
  }
}


// Inject the <template> content into #app's content-area on first load
(function injectBillSettingsPage() {
  const tpl = document.getElementById('tpl-bill-settings-page');
  if (!tpl) return;
  const ca = document.querySelector('.content-area');
  if (!ca) return;
  ca.appendChild(tpl.content.cloneNode(true));
})();

// Patch showPage to handle bill-settings tab
const _origShowPageBillSettings = showPage;
showPage = function(name) {
  _origShowPageBillSettings(name);
  if (name === 'bill-settings') loadBillSettingsForm();
};

async function loadBillSettingsForm() {
  // [BILLING CLEANUP] This is the Settings → Billing UI form loader.
  // It is a READ-ONLY form populator — it does NOT control billing runtime.
  // Runtime authority lives in print-helpers.js which reads /api/settings directly.

  const hint = document.getElementById('bs-save-hint');
  if (hint) hint.textContent = 'Loading…';
  try {
    const token = getAuthToken();
    const res = await fetch(BACKEND_URL + '/api/settings', {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const bs = data.billSettings || {};
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val || ''; };

    // ── Restaurant Info ────────────────────────────────────────────────────
    setVal('bs-restaurant-name', bs.restaurantName);
    setVal('bs-phone',           bs.phone);
    setVal('bs-location',        bs.location);
    setVal('bs-gst-number',      bs.gstNumber);
    setVal('bs-fssai',           bs.fssai);

    // ── Billing Config ─────────────────────────────────────────────────────
    setVal('bs-invoice-prefix',  bs.invoicePrefix);
    if (bs.datetimeFormat) {
      const sel = document.getElementById('bs-datetime-format');
      if (sel) sel.value = bs.datetimeFormat;
    }

    // ── Tax Settings ───────────────────────────────────────────────────────
    setVal('bs-gst-rate', bs.gstRate != null ? bs.gstRate : '');
    const taxSel = document.getElementById('bs-tax-inclusive');
    if (taxSel) taxSel.value = bs.taxInclusive ? 'inclusive' : 'exclusive';
    bsUpdateTaxHint();

    // ── Logo ───────────────────────────────────────────────────────────────
    setVal('bs-logo-url', bs.logoUrl);
    billSettingsPreviewLogo(bs.logoUrl || '');

    // ── Print Toggles ──────────────────────────────────────────────────────
    // Defaults: showLogo=false, showGST=true, showFssai=true, showStaff=false
    bsSetToggle('bs-show-logo',   bs.showLogo   !== undefined ? bs.showLogo   : false);
    bsSetToggle('bs-show-gst',    bs.showGST    !== undefined ? bs.showGST    : true);
    bsSetToggle('bs-show-fssai',  bs.showFssai  !== undefined ? bs.showFssai  : true);
    bsSetToggle('bs-show-staff',  bs.showStaff  !== undefined ? bs.showStaff  : false);

    // ── Footer ─────────────────────────────────────────────────────────────
    setVal('bs-footer-msg', bs.footerMsg);

    if (hint) hint.textContent = '';
  } catch (err) {
    console.error('[BillSettings] load error:', err);
    if (hint) hint.textContent = '⚠ Could not load saved settings.';
  }
}

function billSettingsPreviewLogo(url) {
  const wrap = document.getElementById('bs-logo-preview-wrap');
  const img  = document.getElementById('bs-logo-img');
  if (!wrap || !img) return;
  if (url && url.startsWith('http')) {
    img.src = url;
    wrap.style.display = 'block';
    img.onerror = () => { wrap.style.display = 'none'; };
  } else {
    wrap.style.display = 'none';
    img.src = '';
  }
}

// ── Toggle helpers ─────────────────────────────────────────────────────────
function bsSetToggle(id, val) {
  const el = document.getElementById(id);
  if (el) el.setAttribute('data-on', val ? 'true' : 'false');
}
function bsToggle(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const isOn = el.getAttribute('data-on') === 'true';
  el.setAttribute('data-on', isOn ? 'false' : 'true');
}
function bsGetToggle(id) {
  const el = document.getElementById(id);
  return el ? el.getAttribute('data-on') === 'true' : false;
}
function bsUpdateTaxHint() {
  const sel  = document.getElementById('bs-tax-inclusive');
  const hint = document.getElementById('bs-tax-mode-hint');
  if (!hint || !sel) return;
  hint.textContent = sel.value === 'inclusive'
    ? 'Item price ₹105 already includes 5% GST = ₹100 + ₹5 GST'
    : 'Item price ₹100 + 5% GST = Total ₹105';
}
// Wire tax hint update when dropdown changes
document.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'bs-tax-inclusive') bsUpdateTaxHint();
  });
});

async function saveBillSettings() {
  // [BILLING CLEANUP] This is the Settings → Billing save handler.
  // It POSTs billSettings to /api/settings (MongoDB). This IS the authoritative
  // Settings → Billing write path. It does NOT override runtime directly.
  // After save, print-helpers.js will pick up the new settings on the next generateBill() call.

  const btn  = document.getElementById('bs-save-btn');
  const hint = document.getElementById('bs-save-hint');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Saving…'; }
  if (hint) hint.textContent = '';

  const getVal = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
  const getSel = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };

  const billSettings = {
    // Restaurant Info
    restaurantName: getVal('bs-restaurant-name'),
    phone:          getVal('bs-phone'),
    location:       getVal('bs-location'),
    gstNumber:      getVal('bs-gst-number'),
    fssai:          getVal('bs-fssai'),
    // Billing Config
    invoicePrefix:  getVal('bs-invoice-prefix'),
    datetimeFormat: getSel('bs-datetime-format'),
    // Tax
    gstRate:        parseFloat(getVal('bs-gst-rate')) || 0,
    taxInclusive:   getSel('bs-tax-inclusive') === 'inclusive',
    // Logo
    logoUrl:        getVal('bs-logo-url'),
    // Print Toggles
    showLogo:       bsGetToggle('bs-show-logo'),
    showGST:        bsGetToggle('bs-show-gst'),
    showFssai:      bsGetToggle('bs-show-fssai'),
    showStaff:      bsGetToggle('bs-show-staff'),
    // Footer
    footerMsg:      getVal('bs-footer-msg'),
  };

  try {
    const token = getAuthToken();
    const res = await fetch(BACKEND_URL + '/api/settings', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body:    JSON.stringify({ billSettings }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);
    showToast('✅ Bill settings saved!', 'success');
    if (hint) hint.textContent = 'Saved ✓';
    setTimeout(() => { if (hint) hint.textContent = ''; }, 3000);
  } catch (err) {
    console.error('[BillSettings] save error:', err);
    showToast('❌ Save failed: ' + err.message, 'error');
    if (hint) hint.textContent = '⚠ ' + err.message;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '💾 Save Bill Settings'; }
  }
}

// ── Time-ago helper ──────────────────────────────────────────────────────────
function _noAgeMs(order) {
  const raw = order['order_time'] || order['order time'] || order['created_at'] || '';
  if (!raw || raw === 'NA') return null;
  const clean = String(raw).replace(/="/g,'').replace(/^=/,'').replace(/"/g,'').trim();
  const d = new Date(clean);
  return isNaN(d.getTime()) ? null : Date.now() - d.getTime();
}

function _noTimeBadge(ageMs) {
  if (ageMs === null) return { label: '⏱ —', cls: '' };
  const mins = ageMs / 60000;
  if (mins < 2)  return { label: `⏱ ${Math.max(0, Math.round(mins*60))}s ago`, cls: 'age-fresh' };
  if (mins < 60) return { label: `⏱ ${Math.round(mins)}m ago`, cls: mins < 5 ? 'age-warm' : 'age-urgent' };
  return { label: `⏱ ${Math.round(mins/60)}h ago`, cls: 'age-urgent' };
}

function _noPriorityClass(ageMs) {
  if (ageMs === null) return 'priority-warm';
  const mins = ageMs / 60000;
  if (mins < 2) return 'priority-fresh';
  if (mins < 5) return 'priority-warm';
  return 'priority-urgent';
}

// ── Build a single card HTML string ─────────────────────────────────────────
// Uses the SAME order object and same action-button calls as renderCard().
// Does NOT replicate or replace renderCard() for other sections.
function renderNewOrderCard(order) {
  const kitchenStatus = (order['kitchen status'] || order['payment status'] || 'pending').trim().toLowerCase();
  const paymentStatus = (order['payment status'] || 'unpaid').trim().toLowerCase();
  const status  = kitchenStatus;
  const payment = (order['payment method'] || '').toLowerCase();
  const orderId = order['order id'] || order['order_id'] || '';
  const shortId = orderId ? orderId.toString().slice(-8) : 'No ID';
  const total   = order['total_bill'] || order['total bill'] || '—';
  const table   = order['table number'] || '—';
  const isPaid  = paymentStatus === 'paid';
  const mongoId = order._id || '';
  const txnId   = order['transition id'] || order['transaction id'] || '';
  const PRINT_ENABLED_CARD = (typeof PRINT_ENABLED !== 'undefined') ? PRINT_ENABLED : false;

  const safeName  = (order.name  || '').replace(/'/g, "\\'").replace(/"/g, '&quot;');
  const safeFood  = (_normFoodStr(order.food)).replace(/'/g, "\\'").replace(/"/g, '&quot;');
  const safeTable = (table       || '').replace(/'/g, "\\'");
  const safePhone = (order.contact || '').replace(/'/g, "\\'");
  const safeRow   = order._row || '';

  // Age / time badge
  const ageMs = _noAgeMs(order);
  const { label: timeBadgeLabel, cls: timeBadgeCls } = _noTimeBadge(ageMs);
  const priorityCls = _noPriorityClass(ageMs);
  const isNewFlash  = (ageMs !== null && ageMs < 30000) ? ' is-new-flash' : '';

  // Source chip (same logic as renderCard)
  const orderSource = (order['order_source'] || order['order source'] || '').toLowerCase();
  let sourceIcon = '📋', sourceLabel = orderSource.toUpperCase() || 'DIRECT', sourceClass = 'default';
  if (orderSource === 'whatsapp') { sourceClass = 'whatsapp'; sourceIcon = '💬'; sourceLabel = 'WhatsApp'; }
  else if (orderSource === 'counter') { sourceClass = 'counter'; sourceIcon = '🏪'; sourceLabel = 'Counter'; }
  else if (orderSource === 'online')  { sourceClass = 'online';  sourceIcon = '🌐'; sourceLabel = 'Online'; }
  const sourceChip = `<span class="strip-col-source ${sourceClass}">${sourceIcon} ${sourceLabel}</span>`;

  // ── FIX: Status pill — show both kitchen state AND payment state ──────────
  // Prepared orders must show a visible "Prepared" badge so staff know
  // the food is ready and they need to collect payment / print bill.
  const statusLabel = status.charAt(0).toUpperCase() + status.slice(1);
  let statusPill;
  if (isPaid && (status === 'prepared' || status === 'preparing')) {
    // Both done: show dual badge
    statusPill = `<span class="strip-status-pill paid">💳 Paid</span> <span class="strip-status-pill prepared">✅ Prepared</span>`;
  } else if (isPaid) {
    statusPill = `<span class="strip-status-pill paid">💳 Paid</span>`;
  } else if (status === 'prepared' || status === 'preparing') {
    // Prepared but not yet paid — highlight so staff can take payment
    statusPill = `<span class="strip-status-pill prepared">✅ Prepared</span>`;
  } else {
    statusPill = `<span class="strip-status-pill ${status}">${statusLabel}</span>`;
  }

  // Food chips
  const foodItems = (_normFoodStr(order.food)).split(',').map(s => s.trim()).filter(Boolean);
  const foodChipsHTML = foodItems.length
    ? foodItems.map(f => `<span class="no-card-food-chip">${f}</span>`).join('')
    : '<span class="no-card-food-chip">—</span>';

  // Action buttons — IDENTICAL event bindings to renderCard()
  const isPreparing       = status === 'prepared' || status === 'preparing';
  const isPendingAction   = !isPreparing && status === 'pending';
  const isConfirmedAction = !isPreparing && status === 'confirmed';
  const paidBadge         = isPaid ? `<span style="font-size:12px;color:var(--emerald);font-weight:700;padding:9px 4px;">💳 Paid</span>` : '';

  // TASK 3: Use window.orderMap to avoid inline JSON issues.
  // Inline JSON in onclick attributes can break on special chars in order data.
  window.orderMap = window.orderMap || {};
  window.orderMap[orderId] = order;

  // TASK 3: Hide Bill button once billPrinted=true
  const printBillBtn      = (PRINT_ENABLED_CARD && !order.billPrinted)
    ? `<button class="btn-print-bill" onclick="printBillForOrder(window.orderMap['${orderId}'],this)">🧾 Bill</button>`
    : '';

  let actionsHTML = '';
  if (isPreparing) {
    const alreadySettled = isPaid || payment === 'online' || payment === 'upi' || payment === 'card';
    actionsHTML = alreadySettled
      ? `${paidBadge}<span style="font-size:12px;color:var(--emerald);font-weight:700;padding:9px 4px;">✅ Prepared</span>
         <button class="btn-kot" onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
         ${printBillBtn}`
      : `<span style="font-size:12px;color:var(--emerald);font-weight:700;padding:9px 4px;">✅ Prepared</span>
         <button class="btn-paid" onclick="markPaid('${safeRow}','${safePhone}','${safeName}','${orderId}')">💳 Paid</button>
         <button class="btn-kot"  onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
         ${printBillBtn}`;
  } else if (isPaid && !isPreparing) {
    // Paid but not prepared — no Edit
    actionsHTML = `${paidBadge}
      <button class="btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepared</button>
      <button class="btn-kot"     onclick="printKOT(window.orderMap['${orderId}'],this)">🍳 KOT</button>
      ${printBillBtn}`;
  } else if (isPendingAction) {
    // Pending: Confirm (primary), Edit (outline), Cancel
    actionsHTML = `
      <button class="btn-confirm" onclick="confirmOrder('${mongoId}','${safePhone}','${safeName}','${safeFood}','${safeTable}','${orderId}')">✓ Confirm</button>
      <button class="btn-edit"    onclick="openEditModal(${JSON.stringify(order).replace(/"/g,'&quot;')})">✏️ Edit</button>
      <button class="btn-cancel"  onclick="cancelOrder('${safeRow}','${orderId}','${safePhone}','${safeName}')" title="Cancel">✕</button>`;
  } else if (isConfirmedAction) {
    // Confirmed: Prepare (primary), Edit (outline), Cancel
    actionsHTML = `
      <button class="btn-prepare" onclick="prepareOrder('${orderId}','${safePhone}','${safeName}',this)">✅ Prepare</button>
      <button class="btn-edit"    onclick="openEditModal(${JSON.stringify(order).replace(/"/g,'&quot;')})">✏️ Edit</button>
      <button class="btn-cancel"  onclick="cancelOrder('${safeRow}','${orderId}','${safePhone}','${safeName}')" title="Cancel">✕</button>`;
  }

  return `
  <div class="no-card ${priorityCls}${isNewFlash}">
    <!-- CARD HEADER -->
    <div class="no-card-head">
      <div class="no-card-id">#${shortId}</div>
      <div class="no-card-head-right">
        ${sourceChip}
        <span class="no-card-time-badge ${timeBadgeCls}">${timeBadgeLabel}</span>
      </div>
    </div>

    <!-- CARD BODY -->
    <div class="no-card-body">
      <div class="no-card-row">
        <span class="no-card-label">Customer</span>
        <span class="no-card-val">${order.name || '—'} ${table !== '—' ? `<span style="font-size:11px;color:var(--text-dim);font-weight:500;">· ${table}</span>` : ''}</span>
      </div>
      <div class="no-card-row" style="align-items:center">
        <span class="no-card-label">Status</span>
        <span>${statusPill}</span>
        <span style="margin-left:auto;">
          <span class="no-card-val amount">₹${total}</span>
        </span>
      </div>
    </div>

    <!-- FOOD CHIPS -->
    <div class="no-card-food-chips">${foodChipsHTML}</div>

    <!-- ACTIONS -->
    <div class="no-card-actions">${actionsHTML}</div>
  </div>`;
}

// ── Override renderNewOrdersContainer ────────────────────────────────────────
// The original function at line ~3296 is overwritten here.
// renderAll() still calls renderNewOrdersContainer(newOrders) unchanged.
renderNewOrdersContainer = function(orders) {
  const container = document.getElementById('new-orders-container');
  if (!container) return;
  if (!orders || orders.length === 0) {
    container.innerHTML = `
      <div class="no-empty-state">
        <div class="no-empty-icon">🎉</div>
        <div class="no-empty-title">No new orders</div>
        <div class="no-empty-sub">All orders are confirmed or completed — you're all caught up!</div>
      </div>`;
    return;
  }
  container.innerHTML = `<div class="no-card-grid">${orders.map(renderNewOrderCard).join('')}</div>`;

  // Live time-badge refresh every 30 s so priority strips stay accurate
  if (window._noRefreshTimer) clearInterval(window._noRefreshTimer);
  window._noRefreshTimer = setInterval(() => {
    if (document.getElementById('tab-new-orders')?.classList.contains('active')) {
      container.querySelectorAll('.no-card').forEach((card, i) => {
        const order = orders[i];
        if (!order) return;
        const ageMs = _noAgeMs(order);
        const { label, cls } = _noTimeBadge(ageMs);
        const badge = card.querySelector('.no-card-time-badge');
        if (badge) { badge.textContent = label; badge.className = `no-card-time-badge ${cls}`; }
        // Update priority strip
        card.classList.remove('priority-fresh', 'priority-warm', 'priority-urgent');
        card.classList.add(_noPriorityClass(ageMs));
      });
    }
  }, 30000);
};

// ── TASK 2: Dark / Light Mode Toggle ─────────────────────────────────────────
(function initTheme() {
  const btn     = document.getElementById('themeToggle');
  const icon    = document.getElementById('themeIcon');
  const label   = document.getElementById('themeLabel');
  const DARK_KEY = 'nga_theme_dark';

  function applyTheme(isDark) {
    document.body.classList.toggle('dark', isDark);
    if (icon)  icon.textContent  = isDark ? '☀️' : '🌙';
    if (label) label.textContent = isDark ? 'Light Mode' : 'Dark Mode';
    try { localStorage.setItem(DARK_KEY, isDark ? '1' : '0'); } catch(e) {}
  }

  // Restore saved preference (or respect OS setting)
  let saved = null;
  try { saved = localStorage.getItem(DARK_KEY); } catch(e) {}
  if (saved === '1') {
    applyTheme(true);
  } else if (saved === null && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    applyTheme(true);
  }

  if (btn && !btn._tfThemeWired) {
    btn._tfThemeWired = true;
    btn.addEventListener('click', function() {
      const nowDark = !document.body.classList.contains('dark');
      applyTheme(nowDark);
    });
  }
})();

// ═══════════════════════════════════════════════════════════════════════════
//  ORDER DETAILS DRAWER — Full Implementation
//  Non-breaking: only adds new click handlers, never mutates existing logic.
// ═══════════════════════════════════════════════════════════════════════════

// ── Open / Close ─────────────────────────────────────────────────────────
function openOrderDrawer(order) {
  if (!order) return;
  _populateDrawer(order);
  document.getElementById('od-overlay').classList.add('open');
  document.getElementById('od-drawer').classList.add('open');
  document.body.style.overflow = 'hidden';
  // Phase 43.3 — apply sensitive-field masking and button visibility after drawer populates
  if (typeof DashboardPermissionGuard !== 'undefined') {
    DashboardPermissionGuard.enforce();
  }
}

function closeOrderDrawer() {
  document.getElementById('od-overlay').classList.remove('open');
  document.getElementById('od-drawer').classList.remove('open');
  document.body.style.overflow = '';
}

// ESC key support
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') closeOrderDrawer();
});

// ── Populate Drawer ───────────────────────────────────────────────────────
function _populateDrawer(order) {
  const orderId       = order['order id'] || order['order_id'] || '';
  const shortId       = orderId ? orderId.toString().slice(-8) : '——';
  const kitchenStatus = (order['kitchen status'] || order['payment status'] || 'pending').trim().toLowerCase();
  const paymentStatus = (order['payment status'] || 'unpaid').trim().toLowerCase();
  const paymentMethod = order['payment method'] || '—';
  const table         = order['table number'] || '—';
  const source        = (order['order_source'] || order['order source'] || '').trim();
  const total         = order['total_bill'] || order['total bill'] || '0';
  const timeRaw       = order['order_time'] || order['order time'] || order['created_at'] || '';

  // ── Header ───────────────────────────────────────────────────────────
  document.getElementById('od-header-title').textContent = '#' + shortId;

  // ── Status Badges ─────────────────────────────────────────────────────
  const kitchenLabels = { pending:'⏳ Pending', confirmed:'✓ Confirmed', prepared:'✅ Prepared', preparing:'✅ Prepared', cancelled:'✕ Cancelled' };
  const kb = document.getElementById('od-kitchen-badge');
  kb.textContent  = kitchenLabels[kitchenStatus] || ('🔹 ' + kitchenStatus.charAt(0).toUpperCase() + kitchenStatus.slice(1));
  kb.className    = 'od-badge ' + kitchenStatus;

  const pb = document.getElementById('od-payment-badge');
  pb.textContent  = paymentStatus === 'paid' ? '💳 Paid' : '⏸ Unpaid';
  pb.className    = 'od-badge ' + paymentStatus;

  // Source badge
  const sb = document.getElementById('od-source-badge');
  if (source) {
    const srcIcons = { whatsapp:'💬 WhatsApp', counter:'🏪 Counter', online:'🌐 Online' };
    sb.textContent = srcIcons[source.toLowerCase()] || ('📋 ' + source.toUpperCase());
    sb.style.display = '';
  } else {
    sb.style.display = 'none';
  }

  // ── Info Fields ───────────────────────────────────────────────────────
  document.getElementById('od-name').textContent   = order.name || '—';
  document.getElementById('od-order-id').textContent = orderId || '—';

  // Format phone: strip 91 prefix for display
  let phone = order.contact || '';
  if (phone.startsWith('91') && phone.length === 12) phone = '+91 ' + phone.slice(2);
  document.getElementById('od-phone').textContent = phone || '—';

  // Table / type with icon
  const tableDisplay = (table.toLowerCase() === 'takeaway' || table.toLowerCase() === 'take away')
    ? '🛍️ Takeaway'
    : (table && table !== '—' ? '🪑 Table ' + table : '—');
  document.getElementById('od-table').textContent  = tableDisplay;

  // Payment method with icon
  const pmIcons = { cash:'💵 Cash', online:'📱 Online', upi:'📱 UPI', card:'💳 Card' };
  document.getElementById('od-payment-method').textContent = pmIcons[paymentMethod.toLowerCase()] || ('💰 ' + paymentMethod) || '—';

  // Source text
  const srcNames = { whatsapp:'WhatsApp 💬', counter:'Counter 🏪', online:'Online 🌐' };
  document.getElementById('od-source').textContent = (source && srcNames[source.toLowerCase()]) || source || 'Direct 📋';

  // Time — full date + time
  let timeDisplay = '—';
  if (timeRaw && timeRaw !== 'NA') {
    const d = new Date(timeRaw.toString().replace(/^="|"$/g,'').replace(/^=/,'').trim());
    if (!isNaN(d.getTime())) {
      const datePart = d.toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric', timeZone:'Asia/Kolkata' });
      const timePart = d.toLocaleTimeString('en-IN', { hour:'2-digit', minute:'2-digit', hour12:true, timeZone:'Asia/Kolkata' });
      timeDisplay = datePart + ', ' + timePart;
    }
  }
  document.getElementById('od-time').textContent = timeDisplay;

  // Total
  document.getElementById('od-total').textContent = '₹' + (parseFloat(total) || 0).toLocaleString('en-IN');

  // ── Phase 7H.7 — Invoice Section in Order Detail Drawer ──────────────────
  // Looks up the finalized invoice for this order via OrderInvoiceLinkEngine.
  // Populates all invoice-linked fields: invoice no, print count, reprint
  // history, cashier, finalized state, payment history, and quick actions.
  // Only shown when the order has a finalized invoice.
  // ─────────────────────────────────────────────────────────────────────────
  (function _renderInvoiceSection(orderId) {
    var section  = document.getElementById('od-invoice-section');
    var divider  = document.getElementById('od-invoice-divider');
    if (!section) return;   // HTML not yet updated — graceful no-op

    // Query the link engine
    var state = null;
    if (typeof OrderInvoiceLinkEngine !== 'undefined') {
      try { state = OrderInvoiceLinkEngine.getDashboardState(orderId); } catch (_) {}
    }

    // Fallback: try InvoiceLifecycleManager directly
    if (!state && typeof InvoiceLifecycleManager !== 'undefined' && orderId) {
      try {
        var _ilmRec = InvoiceLifecycleManager.findByOrderId(orderId);
        if (_ilmRec && _ilmRec.invoiceNumber) {
          state = {
            invoiceNumber:    _ilmRec.invoiceNumber,
            printCount:       _ilmRec.printCount    || 1,
            printLabel:       _ilmRec.printLabel    || 'PRINT #1',
            cashierName:      _ilmRec.cashierName   || _ilmRec.cashier || '',
            paymentStatus:    _ilmRec.paymentStatus || 'pending',
            settlementStatus: _ilmRec.status === 'SETTLED' ? 'settled' : 'pending',
            reprintHistory:   (_ilmRec.printHistory || []).slice(1),
            finalizedAtIso:   _ilmRec.createdAtIso  || '',
            fraudFlag:        (_ilmRec.printCount   || 0) >= 3,
            actions:          ['reprint', 'viewInvoice', 'audit'],
          };
        }
      } catch (_) {}
    }

    if (!state) {
      // Order not yet finalized — hide invoice section
      section.style.display = 'none';
      if (divider) divider.style.display = 'none';

      return;
    }

    // Show the section
    section.style.display = '';
    if (divider) divider.style.display = '';

    // ── Populate fields ────────────────────────────────────────────────────
    var _setTxt = function (id, val) {
      var el = document.getElementById(id);
      if (el) el.textContent = val || '—';
    };

    _setTxt('od-invoice-number', state.invoiceNumber);
    _setTxt('od-invoice-print-count', state.printLabel + ' (' + state.printCount + ' total)');
    _setTxt('od-invoice-cashier', state.cashierName || '—');
    _setTxt('od-invoice-payment-status', state.paymentStatus || 'pending');
    _setTxt('od-invoice-settlement', state.settlementStatus || 'pending');

    // Finalized timestamp
    if (state.finalizedAtIso) {
      try {
        var _fd = new Date(state.finalizedAtIso);
        var _pad = function (n) { return String(n).padStart(2, '0'); };
        var _fmtTs = _pad(_fd.getDate()) + '/' + _pad(_fd.getMonth() + 1) + '/' + _fd.getFullYear()
          + ' ' + _pad(_fd.getHours()) + ':' + _pad(_fd.getMinutes());
        _setTxt('od-invoice-finalized-at', _fmtTs);
      } catch (_) { _setTxt('od-invoice-finalized-at', '—'); }
    } else {
      _setTxt('od-invoice-finalized-at', '—');
    }

    // Fraud badge
    var fraudBadge = document.getElementById('od-invoice-fraud-badge');
    if (fraudBadge) {
      fraudBadge.style.display = state.fraudFlag ? 'inline-flex' : 'none';
      fraudBadge.textContent   = '⚠ Excessive reprints';
    }

    // Print count badge colour
    var pcBadge = document.getElementById('od-invoice-print-badge');
    if (pcBadge) {
      pcBadge.textContent = '×' + state.printCount;
      pcBadge.className   = 'od-inv-print-badge' + (state.fraudFlag ? ' od-inv-print-badge--fraud' : state.printCount > 1 ? ' od-inv-print-badge--reprint' : '');
    }

    // ── Reprint history timeline ───────────────────────────────────────────
    var reprintList = document.getElementById('od-invoice-reprint-history');
    if (reprintList) {
      if (state.reprintHistory && state.reprintHistory.length > 0) {
        var _rHtml = '';
        state.reprintHistory.forEach(function (r) {
          var _rTs = '';
          if (r.ts) {
            try {
              var _rd = new Date(r.ts);
              var _p  = function (n) { return String(n).padStart(2, '0'); };
              _rTs = _p(_rd.getDate()) + '/' + _p(_rd.getMonth() + 1) + '/' + _rd.getFullYear()
                + ' ' + _p(_rd.getHours()) + ':' + _p(_rd.getMinutes());
            } catch (_) {}
          }
          var _fraudCls = r.count >= 3 ? ' od-inv-timeline--fraud' : '';
          _rHtml += '<div class="od-inv-timeline-item' + _fraudCls + '">'
            + '<span class="od-inv-timeline-dot' + _fraudCls + '"></span>'
            + '<div class="od-inv-timeline-body">'
            + '<span class="od-inv-timeline-label">' + (r.label || ('REPRINT #' + r.count)) + (r.count >= 3 ? ' ⚠' : '') + '</span>'
            + '<span class="od-inv-timeline-meta">' + (_rTs || '—') + (r.cashier ? ' — ' + r.cashier : '') + '</span>'
            + '</div></div>';
        });
        reprintList.innerHTML = _rHtml;
        reprintList.style.display = '';
      } else {
        reprintList.innerHTML = '<span class="od-inv-empty-sub">No reprints yet</span>';
      }
    }

    // ── Invoice quick-action buttons ───────────────────────────────────────
    var viewInvBtn = document.getElementById('od-invoice-view-btn');
    if (viewInvBtn) {
      viewInvBtn.onclick = function () {

        var url = '../settings/settings.html?section=invoice-ledger&invoice=' + encodeURIComponent(state.invoiceNumber);
        window.open(url, '_blank');
      };
    }

    var auditBtn = document.getElementById('od-invoice-audit-btn');
    if (auditBtn) {
      auditBtn.onclick = function () {

        var url = '../settings/settings.html?section=invoice-ledger&invoice=' + encodeURIComponent(state.invoiceNumber);
        window.open(url, '_blank');
      };
    }


  }(orderId));
  // ── END Phase 7H.7 Invoice Section ───────────────────────────────────────

  // ── Items ─────────────────────────────────────────────────────────────
  const tbody = document.getElementById('od-items-tbody');
  tbody.innerHTML = _buildItemsHTML(order);
}

// ── Build Items HTML ───────────────────────────────────────────────────────
function _buildItemsHTML(order) {
  // Priority 1: structured orderItems array (from API)
  if (Array.isArray(order.orderItems) && order.orderItems.length > 0) {
    return order.orderItems.map(item => {
      const name  = item.name  || item.item || 'Item';
      const qty   = parseInt(item.qty || item.quantity || 1, 10);
      const size  = item.size || '';
      // NOTE: item.price / item.totalPrice from counter.js's orderItems builder
      // is ALREADY the qty-inclusive line total (unit_price * qty) — see
      // counter.js _buildOrderContext(): `price: effectiveUnit * (i.qty || 1)`.
      // Only item.unit_price is a genuine per-unit value. Multiplying `price`
      // by qty again here double-counted quantity (bug: caused e.g. "pizza x38"
      // style inflated line totals in the read-only order drawer, since the
      // real qty gets squared: unit_price * qty * qty).
      const sub = parseFloat(
        item.price != null ? item.price :
        item.totalPrice != null ? item.totalPrice :
        (parseFloat(item.unit_price || 0) * qty)
      ) || 0;
      const sizeTag = size ? `<div class="od-item-size">${size.charAt(0).toUpperCase()+size.slice(1)}</div>` : '';
      return `<tr>
        <td><div class="od-item-name">${name}</div>${sizeTag}</td>
        <td class="od-item-qty">${qty}×</td>
        <td class="od-item-price">₹${sub > 0 ? sub.toLocaleString('en-IN') : '—'}</td>
      </tr>`;
    }).join('');
  }

  // Priority 2: parse food string
  // Format: "Butter Naan × 2, Paneer Butter Masala (Full) × 1"
  const foodStr = _normFoodStr(order.food);
  if (!foodStr || foodStr === '—') {
    return `<tr><td colspan="3" style="text-align:center;color:rgba(167,139,250,0.4);padding:16px;font-size:13px;">No items data</td></tr>`;
  }

  const parts = foodStr.split(',').map(s => s.trim()).filter(Boolean);
  let rows = '';
  let runningTotal = parseFloat(order['total_bill'] || 0);
  const equalShare = parts.length > 0 ? Math.round(runningTotal / parts.length) : 0;

  parts.forEach(part => {
    // Try to extract: "Name × qty" or "Name x qty"
    const match = part.match(/^(.+?)\s*[×x]\s*(\d+)\s*$/i);
    if (match) {
      const name = match[1].trim();
      const qty  = parseInt(match[2], 10);
      const sub  = equalShare * qty;
      rows += `<tr>
        <td><div class="od-item-name">${name}</div></td>
        <td class="od-item-qty">${qty}×</td>
        <td class="od-item-price">${sub > 0 ? '₹' + sub.toLocaleString('en-IN') : '—'}</td>
      </tr>`;
    } else {
      rows += `<tr>
        <td><div class="od-item-name">${part}</div></td>
        <td class="od-item-qty">1×</td>
        <td class="od-item-price">—</td>
      </tr>`;
    }
  });
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════════
//  CLICK HANDLERS — Attach to Both All Orders Table & New Orders Cards
//  Uses event delegation — no existing onclick attributes are touched.
// ═══════════════════════════════════════════════════════════════════════════

// ── All Orders Table rows (event delegation on container) ─────────────────
document.addEventListener('click', function(e) {
  // Check if click is inside a table row in all-orders-table
  const tr = e.target.closest('.all-orders-table tbody tr');
  if (tr) {
    // Don't trigger if clicking an action button
    if (e.target.closest('button, a, input, select')) return;
    // Find the order from window.orderMap using the order ID in the row
    const orderIdEl = tr.querySelector('.tbl-order-id');
    if (!orderIdEl) return;
    // tbl-order-id shows "#XXXXXXXX" (last 8 chars of orderId)
    const shortId = orderIdEl.textContent.replace('#', '').trim();
    const order = _findOrderByShortId(shortId);
    if (order) openOrderDrawer(order);
    return;
  }

  // ── New Orders Cards — .no-card ──────────────────────────────────────────
  const noCard = e.target.closest('.no-card');
  if (noCard) {
    if (e.target.closest('button, a, input, select')) return;
    const idEl = noCard.querySelector('.no-card-id');
    if (!idEl) return;
    const shortId = idEl.textContent.replace('#', '').trim();
    const order = _findOrderByShortId(shortId);
    if (order) openOrderDrawer(order);
    return;
  }

  // ── Expanded strip cards (renderCard) — .order-strip ────────────────────
  // Only the collapsed header row should trigger; expanded body clicks are fine
  const stripHeader = e.target.closest('.strip-header');
  if (stripHeader) {
    // We let the existing toggleStrip() run naturally,
    // but ALSO open drawer on double-click (non-disruptive)
    // Actually: open drawer only via dedicated "Detail" chip added below
    return;
  }
});

// ── Helper: find order by last-8-chars of orderId ────────────────────────
function _findOrderByShortId(shortId) {
  if (!shortId) return null;
  // Search window.orderMap (keyed by full orderId)
  if (window.orderMap) {
    for (const [key, order] of Object.entries(window.orderMap)) {
      if (key.toString().slice(-8) === shortId) return order;
    }
  }
  // Fallback: search allOrders array
  if (window.allOrders) {
    return window.allOrders.find(o => {
      const oid = (o['order id'] || o['order_id'] || '').toString();
      return oid.slice(-8) === shortId;
    }) || null;
  }
  return null;
}

// ── Visual affordance: add "View Details" indicator to table rows ──────────
// Runs after renderContainer is called (piggybacks on MutationObserver)
(function addDrawerAffordance() {
  const targetNode = document.getElementById('orders-container');
  if (!targetNode) return;

  const observer = new MutationObserver(() => {
    // Add a subtle "View Details" data attribute for CSS affordance
    targetNode.querySelectorAll('.all-orders-table tbody tr').forEach(tr => {
      if (!tr.dataset.odAffordance) {
        tr.dataset.odAffordance = '1';
        tr.title = 'Click row to view full order details';
      }
    });
  });

  observer.observe(targetNode, { childList: true, subtree: true });
}());
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7H.5 — Global Search UI Runtime
//  Wired to GlobalOrderSearchManager (global-order-search-manager.js)
//  Attached to the dashboard search bar injected in dashboard.html.
//
//  ARCHITECTURE:
//    GlobalSearchUI is a pure UI layer — zero business logic.
//    All search / indexing is delegated to GlobalOrderSearchManager.
//
//  FEATURES:
//    ✅ Realtime partial search (debounced 250 ms)
//    ✅ Advanced filter panel (date, mode, status, type, reprint, fraud)
//    ✅ Keyboard navigation (↑ ↓ Enter Escape)
//    ✅ Result panel: invoice no, order id, customer, amount, status, cashier, print count
//    ✅ Click-to-open: full invoice detail drawer
//    ✅ Fraud flag highlight
//    ✅ Reindex after every loadOrders() call
//    ✅ Electron-safe — no external deps
//
//  DUPLICATE PREVENTION:
//    Single global object GlobalSearchUI — guarded by _phase = '7H.5'
// ═══════════════════════════════════════════════════════════════════════════

;(function (global) {
  'use strict';

  if (global.GlobalSearchUI && global.GlobalSearchUI._phase === '7H.5') return;

  var _debounceTimer = null;
  var _currentQuery  = '';
  var _currentResults= [];
  var _focusIdx      = -1;

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function _el(id) { return document.getElementById(id); }

  function _fmtAmt(n) {
    return '₹' + (parseFloat(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function _fmtDate(ts) {
    if (!ts) return '—';
    try {
      var d = new Date(ts);
      if (isNaN(d.getTime())) return '—';
      return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) +
             ' ' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
    } catch (e) { return '—'; }
  }

  function _badge(text, cls) {
    return '<span class="gs-badge gs-badge-' + (cls || 'default') + '">' + text + '</span>';
  }

  function _statusBadge(result) {
    var st = result.invoiceStatus || result.paymentStatus || '';
    var map = {
      paid: 'success', saved: 'info', pending: 'warn',
      cancelled: 'danger', voided: 'danger', refunded: 'purple',
      printed_only: 'info', partial: 'warn',
    };
    return _badge(st.replace(/_/g,' ').toUpperCase(), map[st] || 'default');
  }

  // ─── Read filters ────────────────────────────────────────────────────────

  function _readFilters() {
    return {
      dateFrom:      (_el('gsf-from')     && _el('gsf-from').value)     || '',
      dateTo:        (_el('gsf-to')       && _el('gsf-to').value)       || '',
      paymentStatus: (_el('gsf-payment')  && _el('gsf-payment').value)  || '',
      paymentMode:   (_el('gsf-mode')     && _el('gsf-mode').value)     || '',
      invoiceStatus: (_el('gsf-status')   && _el('gsf-status').value)   || '',
      orderType:     (_el('gsf-type')     && _el('gsf-type').value)     || '',
      reprints:      !!(_el('gsf-reprints') && _el('gsf-reprints').checked),
      fraudOnly:     !!(_el('gsf-fraud')    && _el('gsf-fraud').checked),
    };
  }

  // ─── Run search ──────────────────────────────────────────────────────────

  function _run(query) {
    if (typeof GlobalOrderSearchManager === 'undefined') {

      return;
    }

    _currentQuery   = query;
    var filters     = _readFilters();
    _currentResults = GlobalOrderSearchManager.search(query, filters);
    _focusIdx       = -1;

    render(_currentResults, query);
  }

  // ─── Render results ──────────────────────────────────────────────────────

  function render(results, query) {
    var panel  = _el('gs-results-panel');
    var body   = _el('gs-results-body');
    var count  = _el('gs-results-count');
    var overlay= _el('gs-overlay');

    if (!panel || !body) return;

    if (!query && results.length === 0) {
      _hideResults();
      return;
    }

    // Update count
    if (count) count.textContent = results.length + ' result' + (results.length !== 1 ? 's' : '');

    // Build rows
    if (results.length === 0) {
      body.innerHTML =
        '<div class="gs-empty"><div class="gs-empty-icon">🔍</div>' +
        '<div class="gs-empty-text">No results for <strong>"' + _esc(query) + '"</strong></div>' +
        '<div class="gs-empty-sub">Try a different order ID, invoice number, name, or mobile.</div></div>';
    } else {
      var html = '';
      for (var i = 0; i < results.length; i++) {
        var r = results[i];
        var fraudCls = r.fraudFlag ? ' gs-row-fraud' : '';
        var focusCls = (i === _focusIdx) ? ' gs-row-focus' : '';

        var printInfo = r.printCount > 1
          ? '<span class="gs-reprint-chip">🖨 ' + r.printCount + ' prints</span>'
          : '';
        var fraudChip = r.fraudFlag
          ? '<span class="gs-fraud-chip">⚠ FRAUD FLAG</span>'
          : '';

        html += '<div class="gs-row' + fraudCls + focusCls + '" data-idx="' + i + '">' +
          '<div class="gs-row-top">' +
            '<span class="gs-row-inv">' + _esc(r.invoiceNumber || r.orderId || '—') + '</span>' +
            _statusBadge(r) +
            printInfo + fraudChip +
          '</div>' +
          '<div class="gs-row-mid">' +
            '<span class="gs-row-customer">' + _esc(r.customerName || '—') + '</span>' +
            (r.mobileNumber ? '<span class="gs-row-mobile">📞 ' + _esc(r.mobileNumber) + '</span>' : '') +
            (r.table ? '<span class="gs-row-table">🪑 ' + _esc(r.table) + '</span>' : '') +
            (r.cashier ? '<span class="gs-row-cashier">👤 ' + _esc(r.cashier) + '</span>' : '') +
          '</div>' +
          '<div class="gs-row-bot">' +
            '<span class="gs-row-amount">' + _fmtAmt(r.amount) + '</span>' +
            '<span class="gs-row-mode">' + (r.paymentMode ? '💳 ' + _esc(r.paymentMode) : '') + '</span>' +
            '<span class="gs-row-time">' + _fmtDate(r.createdAt) + '</span>' +
            '<span class="gs-row-ordid mono">' + _esc((r.orderId || '').slice(-8) || '—') + '</span>' +
          '</div>' +
        '</div>';
      }
      body.innerHTML = html;

      // Wire click handlers
      body.querySelectorAll('.gs-row').forEach(function (row) {
        row.addEventListener('click', function () {
          var idx = parseInt(row.getAttribute('data-idx'), 10);
          var result = _currentResults[idx];
          if (result) openInvDrawer(result);
        });
      });
    }

    // Show panel + overlay
    panel.style.display  = '';
    panel.classList.add('gs-results-panel-visible');
    if (overlay) { overlay.style.display = ''; overlay.classList.add('gs-overlay-visible'); }
  }

  function _hideResults() {
    var panel   = _el('gs-results-panel');
    var overlay = _el('gs-overlay');
    if (panel)   { panel.style.display = 'none'; panel.classList.remove('gs-results-panel-visible'); }
    if (overlay) { overlay.style.display = 'none'; overlay.classList.remove('gs-overlay-visible'); }
    _focusIdx = -1;
  }

  // ─── Invoice detail drawer ────────────────────────────────────────────────

  function openInvDrawer(result) {
    var drawer  = _el('gs-inv-drawer');
    var overlay = _el('gs-inv-overlay');
    var title   = _el('gs-inv-title');
    var badge   = _el('gs-inv-status-badge');
    var body    = _el('gs-inv-body');
    if (!drawer || !body) return;

    // Header
    if (title) title.textContent = result.invoiceNumber || result.orderId || 'Order Details';
    if (badge) {
      badge.textContent = (result.invoiceStatus || result.paymentStatus || '').toUpperCase();
      badge.className   = 'gs-inv-badge gs-badge-' + (result.paymentStatus === 'paid' ? 'success' : result.fraudFlag ? 'danger' : 'info');
    }

    // Build body
    var sections = [];

    // ── Section 1: Core info ──
    sections.push(_invSection('Order & Invoice', [
      ['Invoice No',      result.invoiceNumber   || '—'],
      ['Order ID',        result.orderId         || '—'],
      ['Customer',        result.customerName    || '—'],
      ['Mobile',          result.mobileNumber    || '—'],
      ['Table / Type',    result.table           || result.orderType || '—'],
      ['Order Type',      result.orderType       || '—'],
      ['Time',            _fmtDate(result.createdAt)],
    ]));

    // ── Section 2: Payment ──
    sections.push(_invSection('Payment', [
      ['Amount',          _fmtAmt(result.amount)],
      ['Payment Status',  result.paymentStatus   || '—'],
      ['Payment Mode',    result.paymentMode      || '—'],
      ['Invoice Status',  result.invoiceStatus    || '—'],
      ['Cashier',         result.cashier          || '—'],
    ]));

    // ── Section 3: Print audit ──
    sections.push(_invSection('Print Audit', [
      ['Print Count',     String(result.printCount || 1)],
      ['Print Label',     result.printLabel       || 'PRINT #1'],
      ['Last Reprint',    result.lastReprint ? _fmtDate(new Date(result.lastReprint).getTime()) : '—'],
      ['Fraud Flag',      result.fraudFlag ? '⚠ YES — Excessive reprints detected' : 'No'],
    ]));

    // ── Print History table ──
    if (Array.isArray(result.printHistory) && result.printHistory.length > 0) {
      var phRows = result.printHistory.map(function (ph) {
        return '<tr><td>' + _esc(ph.label || ph.printLabel || '—') + '</td>' +
               '<td>' + _fmtDate(ph.ts || ph.timestamp) + '</td>' +
               '<td>' + _esc(ph.cashier || '—') + '</td>' +
               '<td>' + _esc(ph.device  || '—') + '</td></tr>';
      }).join('');
      sections.push(
        '<div class="gs-inv-section">' +
        '<div class="gs-inv-section-title">Print History</div>' +
        '<table class="gs-inv-table"><thead><tr><th>Label</th><th>Time</th><th>Cashier</th><th>Device</th></tr></thead>' +
        '<tbody>' + phRows + '</tbody></table></div>'
      );
    }

    // ── Settlement history ──
    if (Array.isArray(result.settlementHistory) && result.settlementHistory.length > 0) {
      var shRows = result.settlementHistory.map(function (s) {
        return '<tr><td>' + _esc(s.mode || s.paymentMode || '—') + '</td>' +
               '<td>' + _fmtAmt(s.amount) + '</td>' +
               '<td>' + _fmtDate(s.ts || s.timestamp) + '</td>' +
               '<td>' + _esc(s.cashier || '—') + '</td></tr>';
      }).join('');
      sections.push(
        '<div class="gs-inv-section">' +
        '<div class="gs-inv-section-title">Settlement History</div>' +
        '<table class="gs-inv-table"><thead><tr><th>Mode</th><th>Amount</th><th>Time</th><th>Cashier</th></tr></thead>' +
        '<tbody>' + shRows + '</tbody></table></div>'
      );
    }

    // ── Audit trail ──
    if (Array.isArray(result.auditTrail) && result.auditTrail.length > 0) {
      var atRows = result.auditTrail.map(function (a) {
        return '<tr><td>' + _esc(a.action || '—') + '</td>' +
               '<td>' + _fmtDate(a.ts || a.timestamp) + '</td>' +
               '<td>' + _esc(a.actor || a.cashier || '—') + '</td></tr>';
      }).join('');
      sections.push(
        '<div class="gs-inv-section">' +
        '<div class="gs-inv-section-title">Audit Trail</div>' +
        '<table class="gs-inv-table"><thead><tr><th>Action</th><th>Time</th><th>By</th></tr></thead>' +
        '<tbody>' + atRows + '</tbody></table></div>'
      );
    }

    // ── Action buttons ──
    var actionsHtml = '';

    // If we have an orderId, wire-up "Open in Orders" to existing openOrderDrawer()
    if (result.orderId && typeof openOrderDrawer === 'function' && window.orderMap) {
      var rawOrder = window.orderMap[result.orderId] ||
        (window.allOrders && window.allOrders.find(function (o) {
          return (o['order id'] || o['order_id'] || '').toString() === result.orderId;
        }));
      if (rawOrder) {
        sections.push(
          '<div class="gs-inv-actions">' +
          '<button class="gs-action-btn gs-action-primary" onclick="(function(){'  +
            'GlobalSearchUI.closeInvDrawer();' +
            'setTimeout(function(){openOrderDrawer(window._gsLastRawOrder);},200);' +
          '})()">📋 Open in Orders</button>' +
          '</div>'
        );
        window._gsLastRawOrder = rawOrder;
      }
    }

    body.innerHTML = sections.join('');

    drawer.style.display  = '';
    drawer.classList.add('gs-inv-drawer-open');
    if (overlay) { overlay.style.display = ''; }
    document.body.style.overflow = 'hidden';
  }

  function closeInvDrawer() {
    var drawer  = _el('gs-inv-drawer');
    var overlay = _el('gs-inv-overlay');
    if (drawer)  { drawer.style.display = 'none'; drawer.classList.remove('gs-inv-drawer-open'); }
    if (overlay) { overlay.style.display = 'none'; }
    document.body.style.overflow = '';
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function _invSection(title, rows) {
    var html = '<div class="gs-inv-section"><div class="gs-inv-section-title">' + title + '</div><div class="gs-inv-grid">';
    rows.forEach(function (r) {
      html += '<div class="gs-inv-field"><div class="gs-inv-key">' + r[0] + '</div>' +
              '<div class="gs-inv-val">' + _esc(r[1]) + '</div></div>';
    });
    html += '</div></div>';
    return html;
  }

  function _esc(str) {
    return (str || '').toString()
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  function onInput(val) {
    var clearBtn = _el('gs-clear');
    if (clearBtn) clearBtn.style.display = val ? '' : 'none';

    if (_debounceTimer) clearTimeout(_debounceTimer);

    if (!val.trim()) {
      _hideResults();
      // [DASHBOARD SEARCH] Phase 7H.6 — restore full table when query cleared
      if (typeof renderAll === 'function') renderAll();
      return;
    }

    _debounceTimer = setTimeout(function () {
      _run(val.trim());
      // [DASHBOARD SEARCH] Phase 7H.6 — re-render dashboard rows with search filter applied

      if (typeof renderAll === 'function') renderAll();
    }, 250);
  }

  function onKeydown(e) {
    if (!_currentResults.length) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      _focusIdx = Math.min(_focusIdx + 1, _currentResults.length - 1);
      _highlightRow();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      _focusIdx = Math.max(_focusIdx - 1, 0);
      _highlightRow();
    } else if (e.key === 'Enter' && _focusIdx >= 0) {
      e.preventDefault();
      openInvDrawer(_currentResults[_focusIdx]);
    } else if (e.key === 'Escape') {
      clear();
    }
  }

  function _highlightRow() {
    var body = _el('gs-results-body');
    if (!body) return;
    body.querySelectorAll('.gs-row').forEach(function (r, i) {
      r.classList.toggle('gs-row-focus', i === _focusIdx);
      if (i === _focusIdx) r.scrollIntoView({ block: 'nearest' });
    });
  }

  function clear() {
    var input   = _el('gs-input');
    var clearBtn= _el('gs-clear');
    if (input)    input.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    _currentQuery   = '';
    _currentResults = [];
    _hideResults();
    closeFilters();
    // [DASHBOARD SEARCH] Phase 7H.6 — restore full dashboard table
    if (typeof renderAll === 'function') renderAll();
  }

  function closeResults() { _hideResults(); }

  function toggleFilters() {
    var panel = _el('gs-filters');
    if (!panel) return;
    var open = panel.style.display === 'none' || panel.style.display === '';
    panel.style.display = open ? '' : 'none';
    // Override: block is default, hide means none
    if (panel.style.display === '') {
      // toggle: check actual state
      panel.style.display = (panel.dataset.open === '1') ? 'none' : '';
      panel.dataset.open  = (panel.dataset.open === '1') ? '0' : '1';
    }
  }

  function closeFilters() {
    var panel = _el('gs-filters');
    if (panel) { panel.style.display = 'none'; if (panel.dataset) panel.dataset.open = '0'; }
  }

  function applyFilters() {
    if (_currentQuery) {
      _run(_currentQuery);
      // [DASHBOARD SEARCH] Phase 7H.6 — re-filter dashboard rows
      if (typeof renderAll === 'function') renderAll();
    }
  }

  function resetFilters() {
    ['gsf-from','gsf-to','gsf-payment','gsf-mode','gsf-status','gsf-type'].forEach(function (id) {
      var el = _el(id); if (el) el.value = '';
    });
    ['gsf-reprints','gsf-fraud'].forEach(function (id) {
      var el = _el(id); if (el) el.checked = false;
    });
    if (_currentQuery) {
      _run(_currentQuery);
      // [DASHBOARD SEARCH] Phase 7H.6 — re-filter dashboard rows
      if (typeof renderAll === 'function') renderAll();
    }
  }

  // ─── Hook into loadOrders() ───────────────────────────────────────────────
  // After every order load, rebuild the search index with fresh API data.

  document.addEventListener('DOMContentLoaded', function () {
    // Patch loadOrders to trigger index rebuild
    if (typeof window.loadOrders === 'function' && !window._gsLoadOrdersPatched) {
      var _origLoadOrders = window.loadOrders;
      window.loadOrders = function () {
        var result = _origLoadOrders.apply(this, arguments);
        // Give API response time to populate window.allOrders, then reindex
        setTimeout(function () {
          if (typeof GlobalOrderSearchManager !== 'undefined') {
            GlobalOrderSearchManager.rebuildIndex();
          }
        }, 1200);
        return result;
      };
      window._gsLoadOrdersPatched = true;

    }

    // Subscribe to search:index_updated to re-run current query
    if (typeof eventBus !== 'undefined') {
      eventBus.on('search:index_updated', function () {
        if (_currentQuery) {
          _run(_currentQuery);
          // [DASHBOARD SEARCH] Phase 7H.6 — re-filter dashboard rows after index update
          if (typeof renderAll === 'function') renderAll();
        }
      });

      // [DASHBOARD SEARCH] Phase 7H.6 — Trigger rebuildIndex on dashboard-level
      // lifecycle events not covered by GlobalOrderSearchManager's own listeners.
      // These events are emitted by dashboard.js (confirmOrder, markPaid, prepareOrder,
      // cancelOrder, reprintOrderFromDashboard) and cross-tab via BroadcastSync.
      var _rebuildOnDashboardEvent = function (evtName) {
        return function (payload) {

          if (typeof GlobalOrderSearchManager !== 'undefined') {
            GlobalOrderSearchManager.rebuildIndex();
          }
        };
      };
      eventBus.on('ORDER_CREATED',       _rebuildOnDashboardEvent('ORDER_CREATED'));
      eventBus.on('PAYMENT_SUCCESS',     _rebuildOnDashboardEvent('PAYMENT_SUCCESS'));
      eventBus.on('ORDER_UPDATED',       _rebuildOnDashboardEvent('ORDER_UPDATED'));
      eventBus.on('invoice:reprinted',   _rebuildOnDashboardEvent('invoice:reprinted'));
      eventBus.on('INVOICE_FINALIZED',   _rebuildOnDashboardEvent('INVOICE_FINALIZED'));

    }
  });

  // ─── Expose ───────────────────────────────────────────────────────────────

  // [DASHBOARD SEARCH UI] Phase 7H.6 — quick chip filter
  function quickFilter(key, el) {

    var chips = document.querySelectorAll('.gs-chip');
    chips.forEach(function(c){ c.classList.remove('gs-chip--active'); });
    if (el) el.classList.add('gs-chip--active');

    var statusEl   = document.getElementById('gsf-status');
    var paymentEl  = document.getElementById('gsf-payment');
    var reprintEl  = document.getElementById('gsf-reprints');

    if (statusEl)  statusEl.value     = '';
    if (paymentEl) paymentEl.value    = '';
    if (reprintEl) reprintEl.checked  = false;

    if      (key === 'paid')      { if (paymentEl)  paymentEl.value   = 'paid'; }
    else if (key === 'pending')   { if (paymentEl)  paymentEl.value   = 'pending'; }
    else if (key === 'cancelled') { if (statusEl)   statusEl.value    = 'cancelled'; }
    else if (key === 'reprinted') { if (reprintEl)  reprintEl.checked = true; }

    applyFilters();
  }

  /**
   * [DASHBOARD SEARCH] Phase 7H.6 — returns the active search query string.
   * Used by renderAll() to filter dashboard rows inline while the results
   * panel is open. Zero new state — reads _currentQuery already maintained.
   */
  function getActiveQuery() { return _currentQuery; }

  global.GlobalSearchUI = {
    _phase:         '7H.5',
    onInput:        onInput,
    onKeydown:      onKeydown,
    clear:          clear,
    closeResults:   closeResults,
    toggleFilters:  toggleFilters,
    closeFilters:   closeFilters,
    applyFilters:   applyFilters,
    resetFilters:   resetFilters,
    render:         render,
    openInvDrawer:  openInvDrawer,
    closeInvDrawer: closeInvDrawer,
    quickFilter:    quickFilter,
    getActiveQuery: getActiveQuery,  // [DASHBOARD SEARCH] Phase 7H.6
  };

}(window));