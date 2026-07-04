

/* ── offline-queue.js ── */
// ══════════════════════════════════════════════════════════════════════════════
//  TableFlow — Offline Order Queue  (Phase 4B)
//  frontend/assets/js/shared/offline-queue.js
//
//  WHAT THIS FILE DOES:
//    • Queues counter orders locally when the backend is unreachable
//    • Survives app restart, Electron crash, and Windows restart (localStorage)
//    • Auto-syncs queued orders when connectivity is restored
//    • Prevents duplicate submission and double-sync via unique queue IDs
//    • Tracks per-order state: pending → syncing → synced | failed
//    • Shows a lightweight status indicator without touching existing UI layout
//    • Retries failed orders with exponential back-off (no UI freeze)
//    • Exposes window.TFOfflineQueue for use inside dashboard.js
//
//  LOAD ORDER (in HTML, after auth.js and before dashboard.js):
//    <script src="../assets/js/shared/auth.js"></script>
//    <script src="../assets/js/shared/offline-queue.js"></script>
//    <script src="../assets/js/dashboard.js"></script>
//
//  DEPENDS ON:
//    • auth.js   — getToken(), TF_API_BASE
//    • Nothing else; zero coupling to dashboard.js internals
//
//  DOES NOT TOUCH:
//    • Print architecture
//    • Kitchen flow
//    • Reports
//    • Any existing API routes
//    • Auth / session system (delegates entirely to auth.js)
// ══════════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Constants ───────────────────────────────────────────────────────────────

  /** localStorage key where the queue array is persisted */
  var QUEUE_KEY = 'tf_offline_queue';

  /** localStorage key for the last known connectivity state */
  var CONN_KEY  = 'tf_offline_conn';

  /**
   * How often (ms) the auto-sync loop checks for pending orders when online.
   * 8 s is gentle enough to avoid hammering; fast enough for staff.
   */
  var SYNC_INTERVAL_MS = 8000;

  /**
   * How often (ms) the network probe pings /api/health to re-detect connectivity.
   * Independent of the sync loop — fires even when queue is empty.
   */
  var PROBE_INTERVAL_MS = 6000;

  /**
   * Fetch timeout (ms) for the health probe and order POST.
   * 5 s is long enough for a slow local server; short enough not to block UI.
   */
  var FETCH_TIMEOUT_MS = 5000;

  /**
   * Maximum consecutive retry attempts before an order is marked 'failed'.
   * After MAX_RETRIES the order stays in the queue but is skipped until
   * resetFailedOrders() is called or the app restarts.
   */
  var MAX_RETRIES = 5;

  /**
   * Base delay (ms) for exponential back-off.
   * retry 1 = 4 s, 2 = 8 s, 3 = 16 s, 4 = 32 s, 5 = 64 s (capped at 120 s)
   */
  var BASE_RETRY_DELAY_MS = 4000;

  // ── Internal state ──────────────────────────────────────────────────────────

  /** In-memory copy of the queue; source of truth is localStorage */
  var _queue = [];

  /** true when we believe the backend is reachable */
  var _isOnline = false;

  /** true while a sync pass is actively running */
  var _syncing  = false;

  /** Interval handles — kept so they can be cleared on demand */
  var _syncTimer  = null;
  var _probeTimer = null;

  /** DOM element for the status bar (created once, appended to body) */
  var _statusEl = null;

  // ── Logging helpers ─────────────────────────────────────────────────────────

  function _log(msg)  { }
  function _warn(msg) { }
  function _err(msg)  { console.error('[OQ] ' + msg); }

  // ── Persistence helpers ─────────────────────────────────────────────────────

  function _loadQueue() {
    try {
      var raw = localStorage.getItem(QUEUE_KEY);
      _queue = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(_queue)) _queue = [];
    } catch (e) {
      _warn('Queue read error — resetting. ' + e);
      _queue = [];
    }
  }

  function _saveQueue() {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(_queue));
    } catch (e) {
      _warn('Queue write error: ' + e);
    }
  }

  // ── Queue ID generator ──────────────────────────────────────────────────────
  // Combines timestamp + 6 random hex chars for near-zero collision probability.

  function _newQueueId() {
    var rand = Math.random().toString(16).slice(2, 8);
    return 'OQ-' + Date.now() + '-' + rand;
  }

  // ── API base resolution ─────────────────────────────────────────────────────
  // Mirrors auth.js / api.js — works even if those files load in different order.

  function _apiBase() {
    if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
    if (typeof tfApiBase === 'function') return tfApiBase();
    var h = window.location.hostname;
    return (h === 'localhost' || h === '127.0.0.1')
      ? 'http://localhost:3000'
      : window.location.origin;
  }

  function _token() {
    if (typeof getToken === 'function') return getToken();
    return (
      localStorage.getItem('tf_token') ||
      localStorage.getItem('authToken') ||
      localStorage.getItem('token') ||
      ''
    );
  }

  // ── Fetch with timeout ──────────────────────────────────────────────────────

  function _fetchWithTimeout(url, options, timeoutMs) {
    timeoutMs = timeoutMs || FETCH_TIMEOUT_MS;
    return new Promise(function (resolve, reject) {
      var tid = setTimeout(function () {
        reject(new Error('Request timed out after ' + timeoutMs + 'ms'));
      }, timeoutMs);

      fetch(url, options).then(function (res) {
        clearTimeout(tid);
        resolve(res);
      }).catch(function (err) {
        clearTimeout(tid);
        reject(err);
      });
    });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  NETWORK PROBE
  //  Pings /api/health (unauthenticated, tiny response).
  //  Sets _isOnline and triggers a sync pass on transition to online.
  // ══════════════════════════════════════════════════════════════════════════════

  function _probe() {
    var url = _apiBase() + '/api/health';
    _fetchWithTimeout(url, { method: 'GET' }, FETCH_TIMEOUT_MS)
      .then(function (res) {
        if (res.ok || res.status === 404) {   // 404 = server up, route optional
          _setOnline(true);
        } else {
          _setOnline(false);
        }
      })
      .catch(function () {
        _setOnline(false);
      });
  }

  function _setOnline(state) {
    var wasOffline = !_isOnline;
    _isOnline = state;
    localStorage.setItem(CONN_KEY, state ? '1' : '0');

    if (state && wasOffline) {
      _log('Network restored — triggering sync pass.');
      _updateStatusBar();
      _syncPass();
    } else if (!state && !wasOffline) {
      _warn('Network lost — entering offline mode.');
      _updateStatusBar();
    } else {
      _updateStatusBar();
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  PUBLIC: enqueue
  //  Called by dashboard.js instead of fetch() when an order POST fails (offline).
  //  Also called proactively if we know we're offline before even trying.
  //
  //  @param {object} orderPayload  The exact body that would be sent to /api/orders
  //  @returns {string}  The generated queue ID
  // ══════════════════════════════════════════════════════════════════════════════

  function enqueue(orderPayload) {
    // Guard: duplicate order_id check — never queue the same order_id twice
    var existingIdx = _queue.findIndex(function (q) {
      return q.payload && q.payload.order_id && q.payload.order_id === orderPayload.order_id;
    });
    if (existingIdx !== -1) {
      _warn('Duplicate enqueue prevented — order_id already queued: ' + orderPayload.order_id);
      return _queue[existingIdx].queueId;
    }

    var entry = {
      queueId:     _newQueueId(),
      status:      'pending',      // pending | syncing | synced | failed
      retries:     0,
      lastAttempt: null,
      queuedAt:    new Date().toISOString(),
      payload:     orderPayload,   // frozen snapshot — never mutated
    };

    _queue.push(entry);
    _saveQueue();

    _log('Order queued. queueId=' + entry.queueId + ' order_id=' + (orderPayload.order_id || 'N/A') + ' total=₹' + (orderPayload.amount || 0));
    _updateStatusBar();

    return entry.queueId;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SYNC PASS
  //  Iterates queue entries with status=pending (or failed-but-retryable).
  //  Submits them one at a time (serial) to avoid race conditions.
  //  Marks each as syncing → synced | failed.
  // ══════════════════════════════════════════════════════════════════════════════

  function _syncPass() {
    if (_syncing)  { _log('Sync pass skipped — already running.'); return; }
    if (!_isOnline) { return; }

    // Find entries eligible for sync
    var pending = _queue.filter(function (e) {
      if (e.status === 'synced') return false;
      if (e.status === 'syncing') return false;  // avoid double-attempt
      if (e.status === 'failed' && e.retries >= MAX_RETRIES) return false;

      // Back-off: skip if last attempt was too recent
      if (e.lastAttempt && e.retries > 0) {
        var delay = Math.min(BASE_RETRY_DELAY_MS * Math.pow(2, e.retries - 1), 120000);
        var elapsed = Date.now() - new Date(e.lastAttempt).getTime();
        if (elapsed < delay) {
          _log('Back-off: skipping ' + e.queueId + ' — next retry in ' + Math.round((delay - elapsed) / 1000) + 's');
          return false;
        }
      }
      return true;
    });

    if (!pending.length) { return; }

    _syncing = true;
    _log('Sync pass starting — ' + pending.length + ' order(s) to sync.');
    _updateStatusBar();

    // Serial processing using promise chain
    var chain = Promise.resolve();
    pending.forEach(function (entry) {
      chain = chain.then(function () { return _syncOne(entry); });
    });

    chain.then(function () {
      _syncing = false;
      _log('Sync pass complete.');
      _updateStatusBar();
    }).catch(function (err) {
      _syncing = false;
      _err('Sync pass unexpected error: ' + err);
      _updateStatusBar();
    });
  }

  function _syncOne(entry) {
    // Mark as syncing in-memory and storage
    entry.status      = 'syncing';
    entry.lastAttempt = new Date().toISOString();
    _saveQueue();
    _updateStatusBar();

    _log('Syncing order queueId=' + entry.queueId + ' (attempt ' + (entry.retries + 1) + ')');

    var url     = _apiBase() + '/api/orders';
    var headers = {
      'Content-Type':  'application/json',
      'Authorization': 'Bearer ' + _token(),
    };

    return _fetchWithTimeout(url, {
      method:  'POST',
      headers: headers,
      body:    JSON.stringify(entry.payload),
    }, FETCH_TIMEOUT_MS)
    .then(function (res) {
      if (res.ok) {
        entry.status = 'synced';
        _saveQueue();
        _log('✅ Synced! queueId=' + entry.queueId + ' order_id=' + (entry.payload.order_id || ''));

        // Trigger KOT print if print is enabled and this is not an edit
        _tryKOT(entry);

        // Notify dashboard to refresh orders list
        _notifyDashboard(entry);

        // Show success toast
        _showSyncToast(entry);

        // Remove synced entry after a delay (keeps log visible briefly)
        setTimeout(function () {
          _queue = _queue.filter(function (q) { return q.queueId !== entry.queueId; });
          _saveQueue();
          _updateStatusBar();
        }, 5000);

        return;
      }

      // Non-OK HTTP — mark failed
      return res.json().catch(function () { return {}; }).then(function (data) {
        var msg = (data && data.message) ? data.message : ('HTTP ' + res.status);
        _markFailed(entry, msg);
      });
    })
    .catch(function (err) {
      _markFailed(entry, err.message || String(err));
    });
  }

  function _markFailed(entry, reason) {
    entry.retries++;
    entry.status = (entry.retries >= MAX_RETRIES) ? 'failed' : 'pending';
    _saveQueue();

    if (entry.status === 'failed') {
      _err('Order permanently failed after ' + MAX_RETRIES + ' retries. queueId=' + entry.queueId + ' reason=' + reason);
    } else {
      _warn('Sync failed (attempt ' + entry.retries + '/' + MAX_RETRIES + ') queueId=' + entry.queueId + ' — ' + reason);
    }
    _updateStatusBar();
  }

  // ── Post-sync helpers ───────────────────────────────────────────────────────

  function _tryKOT(entry) {
    try {
      if (typeof PRINT_ENABLED === 'undefined' || !PRINT_ENABLED) return;
      if (typeof printKOT !== 'function') return;
      printKOT({
        'order id':     entry.payload.order_id,
        'table number': entry.payload.table,
        'food':         entry.payload.items,
      }, null);
      _log('KOT triggered for synced order queueId=' + entry.queueId);
    } catch (e) {
      _warn('KOT trigger failed: ' + e);
    }
  }

  function _notifyDashboard(entry) {
    try {
      if (typeof loadOrders === 'function') {
        setTimeout(loadOrders, 800);
      }
    } catch (e) { /* safe */ }
  }

  function _showSyncToast(entry) {
    try {
      var msg = '✅ Offline order synced: ' + (entry.payload.order_id || entry.queueId);
      if (typeof showToast === 'function') {
        showToast(msg, 'success');
      } else {
        _log(msg);
      }
    } catch (e) { /* safe */ }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  STATUS BAR  (lightweight, non-intrusive)
  //  Injected into the page as a fixed bottom-right pill.
  //  Only visible when: offline, syncing, or pending orders exist.
  //  Disappears when online and queue is empty.
  // ══════════════════════════════════════════════════════════════════════════════

  function _ensureStatusBar() {
    if (_statusEl) return;

    _statusEl = document.createElement('div');
    _statusEl.id = 'tf-offline-status';
    _statusEl.style.cssText = [
      'position:fixed',
      'bottom:16px',
      'right:16px',
      'z-index:99999',
      'display:none',
      'align-items:center',
      'gap:8px',
      'padding:8px 14px',
      'border-radius:24px',
      'font-size:12px',
      'font-weight:600',
      'letter-spacing:.3px',
      'box-shadow:0 2px 12px rgba(0,0,0,.35)',
      'cursor:default',
      'user-select:none',
      'transition:opacity .3s',
    ].join(';');

    document.body.appendChild(_statusEl);
  }

  function _updateStatusBar() {
    _ensureStatusBar();
    if (!_statusEl) return;

    var pending  = _queue.filter(function (e) { return e.status === 'pending'; }).length;
    var syncing  = _queue.filter(function (e) { return e.status === 'syncing'; }).length;
    var failed   = _queue.filter(function (e) { return e.status === 'failed';  }).length;
    var total    = pending + syncing + failed;

    if (_isOnline && total === 0) {
      // All clear — hide bar
      _statusEl.style.display = 'none';
      return;
    }

    _statusEl.style.display = 'flex';

    if (!_isOnline) {
      _statusEl.style.background = '#b91c1c';
      _statusEl.style.color      = '#fff';
      var qTxt = total > 0 ? (' · ' + total + ' queued') : '';
      _statusEl.innerHTML = '📡 Offline Mode' + qTxt;
    } else if (syncing > 0 || _syncing) {
      _statusEl.style.background = '#d97706';
      _statusEl.style.color      = '#fff';
      _statusEl.innerHTML = '🔄 Syncing ' + (pending + syncing) + ' order(s)…';
    } else if (pending > 0) {
      _statusEl.style.background = '#1d4ed8';
      _statusEl.style.color      = '#fff';
      _statusEl.innerHTML = '📋 ' + pending + ' order(s) pending sync';
    } else if (failed > 0) {
      _statusEl.style.background = '#7c2d12';
      _statusEl.style.color      = '#fff';
      _statusEl.innerHTML = '⚠️ ' + failed + ' order(s) failed — tap to retry';
      _statusEl.style.cursor = 'pointer';
      _statusEl.onclick = function () { resetFailedOrders(); _syncPass(); };
      return;
    }

    _statusEl.style.cursor = 'default';
    _statusEl.onclick = null;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  PUBLIC: tryPlaceOrder
  //  Called from dashboard.js as a REPLACEMENT for the direct fetch to /api/orders.
  //  Tries the backend first; on failure, queues the order.
  //
  //  @param  {object}  payload    The order body (same as what dashboard.js sends)
  //  @returns {Promise<{ok:boolean, queued:boolean, queueId:string|null, data:object|null}>}
  // ══════════════════════════════════════════════════════════════════════════════

  function tryPlaceOrder(payload) {
    // If we already know we're offline, skip the fetch entirely
    if (!_isOnline) {
      var qid = enqueue(payload);
      _log('Offline: order queued immediately. queueId=' + qid);
      return Promise.resolve({ ok: false, queued: true, queueId: qid, data: null });
    }

    var url     = _apiBase() + '/api/orders';
    var headers = {
      'Content-Type':  'application/json',
      'Authorization': 'Bearer ' + _token(),
    };

    return _fetchWithTimeout(url, {
      method:  'POST',
      headers: headers,
      body:    JSON.stringify(payload),
    }, FETCH_TIMEOUT_MS)
    .then(function (res) {
      if (res.ok) {
        return res.json().then(function (data) {
          _log('Order placed online. order_id=' + (payload.order_id || ''));
          return { ok: true, queued: false, queueId: null, data: data };
        });
      }

      // Server returned an error — if it's auth/validation, don't queue
      if (res.status === 401 || res.status === 403 || res.status === 422 || res.status === 400) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          var msg = (d && d.message) ? d.message : ('HTTP ' + res.status);
          _warn('Order rejected by server (not queued): ' + msg);
          return { ok: false, queued: false, queueId: null, data: null, error: msg };
        });
      }

      // 5xx or other infra error — queue it
      _warn('Server error ' + res.status + ' — queuing order.');
      _setOnline(false);
      var qid2 = enqueue(payload);
      return { ok: false, queued: true, queueId: qid2, data: null };
    })
    .catch(function (err) {
      // Network error / timeout — queue it
      _warn('Network error (' + err.message + ') — queuing order. order_id=' + (payload.order_id || ''));
      _setOnline(false);
      var qid3 = enqueue(payload);
      return { ok: false, queued: true, queueId: qid3, data: null };
    });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  PUBLIC: resetFailedOrders
  //  Resets orders stuck in 'failed' back to 'pending' so they can be retried.
  // ══════════════════════════════════════════════════════════════════════════════

  function resetFailedOrders() {
    var count = 0;
    _queue.forEach(function (e) {
      if (e.status === 'failed') {
        e.status  = 'pending';
        e.retries = 0;
        count++;
      }
    });
    if (count) {
      _saveQueue();
      _log('Reset ' + count + ' failed order(s) to pending.');
      _updateStatusBar();
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  PUBLIC INSPECTION HELPERS
  // ══════════════════════════════════════════════════════════════════════════════

  function getPendingCount() {
    return _queue.filter(function (e) { return e.status === 'pending' || e.status === 'syncing'; }).length;
  }

  function getQueueSnapshot() {
    return _queue.map(function (e) { return Object.assign({}, e); });  // shallow copy
  }

  function isOnline() { return _isOnline; }

  // ══════════════════════════════════════════════════════════════════════════════
  //  INITIALISATION
  // ══════════════════════════════════════════════════════════════════════════════

  function _init() {
    _log('Initialising Phase 4B Offline Queue…');

    // 1. Restore queue from localStorage
    _loadQueue();

    // 2. Reset any 'syncing' entries left over from a crash
    //    (they were mid-flight when the app died — treat as pending)
    var stale = 0;
    _queue.forEach(function (e) {
      if (e.status === 'syncing') { e.status = 'pending'; stale++; }
    });
    if (stale) {
      _saveQueue();
      _log('Reset ' + stale + ' stale-syncing entry/entries to pending (crash recovery).');
    }

    // 3. Restore last known connectivity state (optimistic read — probe will correct it)
    _isOnline = localStorage.getItem(CONN_KEY) === '1';

    // 4. Start network probe loop
    _probeTimer = setInterval(_probe, PROBE_INTERVAL_MS);
    _probe();  // immediate first probe

    // 5. Start sync loop
    _syncTimer = setInterval(_syncPass, SYNC_INTERVAL_MS);

    // 6. Render status bar once DOM is ready
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _updateStatusBar);
    } else {
      _updateStatusBar();
    }

    _log('Init complete. Queue has ' + _queue.length + ' stored entry/entries.');
  }

  // ── Run init immediately ───────────────────────────────────────────────────
  _init();

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * window.TFOfflineQueue
   *
   * Usage in dashboard.js:
   *
   *   // Replace the direct fetch with:
   *   var result = await TFOfflineQueue.tryPlaceOrder(payload);
   *   if (result.queued) {
   *     showToast('📋 Order saved offline — will sync when connected.', 'info');
   *   } else if (!result.ok) {
   *     showToast('❌ ' + result.error, 'error');
   *   } else {
   *     // normal success path
   *   }
   */
  global.TFOfflineQueue = {
    tryPlaceOrder:     tryPlaceOrder,
    enqueue:           enqueue,
    resetFailedOrders: resetFailedOrders,
    getPendingCount:   getPendingCount,
    getQueueSnapshot:  getQueueSnapshot,
    isOnline:          isOnline,
  };

  _log('window.TFOfflineQueue registered.');

})(window);


/* ── window-controls.js ── */
// ══════════════════════════════════════════════════════════════════════
//  TableFlow — Window Controls  (Phase 6E)
//  frontend/assets/js/shared/window-controls.js
//
//  Role-aware multi-window launch buttons for the dashboard.
//
//  Renders:
//    • Kitchen button          — all roles that can access dashboard
//    • Customer Display button — all roles that can access dashboard
//    • Intelligence button     — ADMIN / OWNER / RESTAURANT ONLY
//                                NEVER rendered or callable for staff
//
//  Usage:
//    <script src="../assets/js/shared/auth.js"></script>
//    <script src="../assets/js/shared/window-controls.js"></script>
//
//  Then in your dashboard HTML, add a container:
//    <div id="tf-window-controls"></div>
//
//  Or call manually:
//    TFWindowControls.init('#tf-window-controls');
//
//  In Electron the buttons call window.tableflow.* (preload bridge).
//  In browser (dev / web preview) they navigate directly to the URL.
// ══════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Role constants ─────────────────────────────────────────────────
  // 7F.1B.4 — Intelligence access is now checked via TF_AUTH.can() or
  // by reading permission metadata. The ADMIN_ROLES set is kept as a
  // fallback for when auth.js is not yet loaded.
  const ADMIN_ROLES = new Set(['admin', 'restaurant', 'owner', 'superadmin']);

  // ── Is running inside Electron? ───────────────────────────────────
  // window.tableflow is exposed by preload.js via contextBridge.
  function _isElectron() {
    return !!(global.tableflow && typeof global.tableflow.openKitchen === 'function');
  }

  // ── Current role from auth.js ────────────────────────────────────
  function _role() {
    if (typeof getRole === 'function') return (getRole() || '').toLowerCase().trim();
    // Fallback: read directly from localStorage
    return (
      localStorage.getItem('role') ||
      (() => {
        try {
          const u = JSON.parse(localStorage.getItem('tf_user') || 'null');
          return (u && u.role) || '';
        } catch { return ''; }
      })()
    ).toLowerCase().trim();
  }

  // ── Can this session open the Intelligence panel? ────────────────
  // 7F.1B.4 — prefers TF_AUTH.can() (metadata-driven); ADMIN_ROLES is fallback
  function canAccessIntelligence() {
    if (typeof TF_AUTH !== 'undefined' && typeof TF_AUTH.can === 'function') {
      return TF_AUTH.can('viewIntelligence');
    }
    return ADMIN_ROLES.has(_role());
  }

  // ─────────────────────────────────────────────────────────────────
  //  OPEN KITCHEN
  // ─────────────────────────────────────────────────────────────────
  async function openKitchen(opts) {
    if (_isElectron()) {
      const result = await global.tableflow.openKitchen(opts || {});
      if (!result.ok) {
        console.error('[WindowControls] openKitchen failed:', result.reason);
        _showError('Could not open Kitchen Display.\n' + (result.reason || ''));
      }
      return result;
    }
    // Browser fallback
    window.open('../kitchen/kitchen.html', 'tf_kitchen');
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────
  //  OPEN CUSTOMER DISPLAY
  // ─────────────────────────────────────────────────────────────────
  async function openCustomer() {
    if (_isElectron()) {
      const result = await global.tableflow.openCustomer();
      if (!result.ok) {
        console.error('[WindowControls] openCustomer failed:', result.reason);
        _showError('Could not open Customer Display.\n' + (result.reason || ''));
      }
      return result;
    }
    window.open('../customer-display/customer.html', 'tf_customer');
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────
  //  OPEN INTELLIGENCE
  //
  //  STAFF HARD BLOCK — function refuses to proceed for staff.
  //  Even if a staff user somehow calls this function, the main
  //  process re-validates the role and rejects the IPC call.
  //  Double-layer protection.
  // ─────────────────────────────────────────────────────────────────
  async function openIntelligence() {
    // ── Layer 1: renderer-side role check ─────────────────────────
    if (!canAccessIntelligence()) {
            _showError('Intelligence is restricted to admin and owner accounts.');
      return { ok: false, code: 'ROLE_DENIED' };
    }

    if (_isElectron()) {
      // ── Layer 2: main process will re-validate role ────────────
      const result = await global.tableflow.openIntelligence({ role: _role() });
      if (!result.ok) {
        console.error('[WindowControls] openIntelligence denied by main:', result.code, result.message);
        _showError(result.message || 'Could not open Intelligence Panel.');
      }
      return result;
    }

    // Browser fallback (still guarded)
    window.open('../intelligence/intelligence.html', 'tf_intelligence');
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────
  //  RENDER BUTTONS  (called by init())
  //
  //  Produces the launch buttons DOM and injects into container.
  //  Intelligence button is OMITTED entirely for staff — not just
  //  hidden with CSS (which could be overridden by DevTools).
  // ─────────────────────────────────────────────────────────────────
  function _renderButtons(container) {
    const isAdmin = canAccessIntelligence();

    // Clear container
    container.innerHTML = '';

    // ── Kitchen button ─────────────────────────────────────────
    const kitchenBtn = _makeBtn({
      icon:    '🍳',
      label:   'Kitchen',
      title:   'Open Kitchen Display',
      cls:     'tf-win-btn tf-win-btn--kitchen',
      onClick: () => openKitchen(),
    });
    container.appendChild(kitchenBtn);

    // ── Customer Display button ─────────────────────────────────
    const customerBtn = _makeBtn({
      icon:    '🖥️',
      label:   'Customer Display',
      title:   'Open Customer Display',
      cls:     'tf-win-btn tf-win-btn--customer',
      onClick: () => openCustomer(),
    });
    container.appendChild(customerBtn);

    // ── Intelligence button — ONLY for admin/owner ──────────────
    // Staff users never see this button in the DOM at all.
    if (isAdmin) {
      const intelBtn = _makeBtn({
        icon:    '📊',
        label:   'Intelligence',
        title:   'Open Intelligence Panel',
        cls:     'tf-win-btn tf-win-btn--intelligence',
        onClick: () => openIntelligence(),
      });
      container.appendChild(intelBtn);
    }

    // ── Kitchen Fullscreen button ───────────────────────────────
    const fsBtn = _makeBtn({
      icon:    '⛶',
      label:   'Kitchen (Fullscreen)',
      title:   'Open Kitchen in Fullscreen / Kiosk Mode',
      cls:     'tf-win-btn tf-win-btn--kitchen-fs',
      onClick: () => openKitchen({ fullscreen: true }),
    });
    container.appendChild(fsBtn);
  }

  function _makeBtn({ icon, label, title, cls, onClick }) {
    const btn = document.createElement('button');
    btn.className = cls;
    btn.title     = title;
    btn.innerHTML = `<span class="tf-win-btn-icon">${icon}</span><span class="tf-win-btn-label">${label}</span>`;
    btn.addEventListener('click', onClick);
    return btn;
  }

  // ─────────────────────────────────────────────────────────────────
  //  INJECT STYLES  (minimal, overridable)
  // ─────────────────────────────────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('tf-win-ctrl-styles')) return;
    const style = document.createElement('style');
    style.id = 'tf-win-ctrl-styles';
    style.textContent = `
      .tf-win-controls {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: center;
      }
      .tf-win-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 14px;
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 8px;
        background: rgba(255,255,255,0.06);
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s, transform 0.1s;
        font-family: inherit;
        white-space: nowrap;
      }
      .tf-win-btn:hover {
        background: rgba(255,255,255,0.12);
        border-color: rgba(255,255,255,0.25);
        transform: translateY(-1px);
      }
      .tf-win-btn:active { transform: translateY(0); }
      .tf-win-btn-icon { font-size: 14px; line-height: 1; }

      /* Kitchen — emerald tint */
      .tf-win-btn--kitchen,
      .tf-win-btn--kitchen-fs {
        border-color: rgba(16,185,129,0.3);
        background: rgba(16,185,129,0.08);
      }
      .tf-win-btn--kitchen:hover,
      .tf-win-btn--kitchen-fs:hover {
        background: rgba(16,185,129,0.18);
        border-color: rgba(16,185,129,0.5);
      }

      /* Customer — blue tint */
      .tf-win-btn--customer {
        border-color: rgba(59,130,246,0.3);
        background: rgba(59,130,246,0.08);
      }
      .tf-win-btn--customer:hover {
        background: rgba(59,130,246,0.18);
        border-color: rgba(59,130,246,0.5);
      }

      /* Intelligence — violet tint — admin/owner ONLY */
      .tf-win-btn--intelligence {
        border-color: rgba(124,58,237,0.3);
        background: rgba(124,58,237,0.08);
      }
      .tf-win-btn--intelligence:hover {
        background: rgba(124,58,237,0.18);
        border-color: rgba(124,58,237,0.5);
      }
    `;
    document.head.appendChild(style);
  }

  // ─────────────────────────────────────────────────────────────────
  //  ERROR HELPER
  // ─────────────────────────────────────────────────────────────────
  function _showError(msg) {
    // Use existing notify system if available
    if (typeof showNotification === 'function') {
      showNotification(msg, 'error');
    } else if (typeof alert === 'function') {
      alert(msg);
    }
    console.error('[WindowControls]', msg);
  }

  // ─────────────────────────────────────────────────────────────────
  //  PUBLIC: init(selector)
  //  Renders window-control buttons into the given container.
  //  Defaults to '#tf-window-controls' if omitted.
  // ─────────────────────────────────────────────────────────────────
  function init(selector) {
    _injectStyles();
    const sel       = selector || '#tf-window-controls';
    const container = typeof sel === 'string'
      ? document.querySelector(sel)
      : sel;

    if (!container) {
            return;
    }

    container.classList.add('tf-win-controls');
    _renderButtons(container);
      }

  // ─────────────────────────────────────────────────────────────────
  //  PUBLIC API
  // ─────────────────────────────────────────────────────────────────
  global.TFWindowControls = {
    init,
    openKitchen,
    openCustomer,
    openIntelligence,
    canAccessIntelligence,
  };

})(window);