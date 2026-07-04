// ═══════════════════════════════════════════════════════════════════════════
//  shared/table-draft-sync.js — Phase 53.2: Dine-In Draft Persistence
//  NextGenAutomations POS
//
//  PURPOSE:
//    Bridges dine-in table sessions from localStorage-only to MongoDB-backed
//    so all devices see the same live session state.
//
//  ARCHITECTURE:
//    TableSessionManager (localStorage) ──► table-draft-sync.js ──► MongoDB
//                                              ▲                        │
//                                              │    (Device B loads)    ▼
//                                         counter.js ◄── loadDraftFromServer()
//
//  AUTHORITY MODEL:
//    MongoDB DraftSession is the single source of truth for dine-in.
//    localStorage is a write-through cache only.
//    Takeaway: UNCHANGED — localStorage only, no MongoDB draft.
//
//  LOAD ORDER (must load after table-session-manager.js):
//    1. eventbus.js
//    2. auth.js
//    3. api.js          (provides tfPost, tfGet, tfPatch, tfDelete, tfApiBase)
//    4. session-manager.js
//    5. table-session-manager.js
//    6. table-draft-sync.js   ← THIS FILE
//    7. counter.js / table.js
//
//  PUBLIC API  (window.TableDraftSync):
//    TableDraftSync.pushDraft(tableId, session)  → void  (debounced, 400ms)
//    TableDraftSync.loadDraft(tableId)           → Promise<session|null>
//    TableDraftSync.deleteDraft(tableId)         → void  (fire-and-forget)
//    TableDraftSync.isEnabled()                  → boolean
//    TableDraftSync.setEnabled(bool)             → void
//
//  EVENTS OBSERVED (from TableSessionManager via EventBus):
//    TABLE_CART_UPDATED       — item added/removed/qty changed
//    TABLE_STATUS_CHANGED     — status transitions (running→kot_sent etc.)
//    TABLE_SESSION_OPENED     — first item added, session created
//    TABLE_SESSION_CLOSED     — session destroyed (close/clear/paid)
//    TABLE_COVERS_UPDATED     — cover count changed
//
//  DOES NOT TOUCH:
//    ✗ Takeaway orders (no tableId or tableId === 'Takeaway')
//    ✗ Billing calculations
//    ✗ Settlement / invoice logic
//    ✗ KOT printing
//    ✗ Roles & permissions
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-init ─────────────────────────────────────────────
  if (global.TableDraftSync) {
    console.log('[TableDraftSync] Already loaded — skipping re-init.');
    return;
  }

  // ── Config ──────────────────────────────────────────────────────────────────
  var PUSH_DEBOUNCE_MS = 400;   // debounce window for cart mutations
  var API_PATH         = '/api/dine-in-draft';
  var ENABLED          = true;  // master toggle — set false to disable sync

  // ── Internal state ──────────────────────────────────────────────────────────
  var _debounceTimers = {};   // { tableId: timeoutId }
  var _inFlight       = {};   // { tableId: boolean }  — prevent race conditions

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function _isDineIn(tableId) {
    // Takeaway indicators: no tableId, empty string, or literal 'Takeaway'
    return !!(tableId && tableId !== 'Takeaway' && tableId !== '');
  }

  function _apiBase() {
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000'
      : global.location.origin;
  }

  function _token() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
  }

  function _headers() {
    return {
      'Content-Type':  'application/json',
      'Authorization': 'Bearer ' + _token(),
    };
  }

  // ── Push draft to MongoDB (debounced per table) ─────────────────────────────

  /**
   * Immediately pushes the session snapshot to MongoDB.
   * Called after the debounce timer fires or forced (e.g. on status change).
   *
   * @param {string} tableId
   * @param {Object} session — full TableSessionManager session object
   */
  function _pushNow(tableId, session) {
    if (!ENABLED || !_isDineIn(tableId)) return;
    if (!session || !session.tableId) return;

    // Prevent concurrent requests for the same table
    if (_inFlight[tableId]) {
      // Reschedule after a short delay so this write isn't lost
      clearTimeout(_debounceTimers[tableId]);
      _debounceTimers[tableId] = setTimeout(function () {
        _pushNow(tableId, session);
      }, 300);
      return;
    }

    _inFlight[tableId] = true;

    // Build the draft payload — include everything a Device B needs to
    // fully reconstruct the session without touching billing logic.
    var payload = {
      tableId:       session.tableId,
      sessionId:     session.sessionId || '',
      status:        session.status || 'available',
      startedAt:     session.startedAt || null,
      updatedAt:     session.updatedAt || Date.now(),
      cart:          Array.isArray(session.cart) ? session.cart : [],
      meta:          session.meta || {},
      subtotal:      session.subtotal || 0,
      gst:           session.gst || 0,
      amount:        session.amount || 0,
      finalTotal:    session.finalTotal || session.amount || 0,
      covers:        session.covers || 0,
      waiter:        session.waiter || '',
      pricing:       session.pricing || null,
      billPrinted:   session.billPrinted || false,
      billNumber:    session.billNumber || '',
      orderId:       session.orderId || '',
      paymentStatus: session.paymentStatus || 'unpaid',
      kitchen:       session.kitchen || null,
    };

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    fetch(url, {
      method:  'PUT',
      headers: _headers(),
      body:    JSON.stringify(payload),
    })
    .then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          console.warn('[TableDraftSync] Push failed for', tableId, '— HTTP', res.status, t.slice(0, 100));
        });
      }
      console.log('[TableDraftSync] ✅ Draft pushed to MongoDB —', tableId,
        '| status:', payload.status, '| items:', payload.cart.length,
        '| ₹' + payload.amount);
    })
    .catch(function (err) {
      console.warn('[TableDraftSync] Network error pushing draft for', tableId, ':', err.message);
    })
    .finally(function () {
      _inFlight[tableId] = false;
    });
  }

  /**
   * Debounced push — coalesces rapid cart mutations into a single API call.
   * Status transitions (kot_sent, printed, etc.) bypass debounce for immediacy.
   *
   * @param {string}  tableId
   * @param {Object}  session
   * @param {boolean} [immediate=false]  — skip debounce for status changes
   */
  function pushDraft(tableId, session, immediate) {
    if (!ENABLED || !_isDineIn(tableId)) return;
    if (!session) {
      // Try to read from TableSessionManager if no session provided
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        session = global.TableSessionManager.get(tableId);
      }
    }
    if (!session) return;

    clearTimeout(_debounceTimers[tableId]);

    if (immediate) {
      _pushNow(tableId, session);
    } else {
      _debounceTimers[tableId] = setTimeout(function () {
        // Re-read latest session at fire time so we get the most up-to-date cart
        var latestSession = session;
        if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
          latestSession = global.TableSessionManager.get(tableId) || session;
        }
        _pushNow(tableId, latestSession);
      }, PUSH_DEBOUNCE_MS);
    }
  }

  // ── Load draft from MongoDB ──────────────────────────────────────────────────

  /**
   * Fetch a draft session from MongoDB for the given table.
   * Returns a Promise that resolves to the session object or null.
   *
   * Used by counter.js on load: if the local localStorage session is empty,
   * this fetches any existing session from another device.
   *
   * @param {string} tableId
   * @returns {Promise<Object|null>}
   */
  function loadDraft(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return Promise.resolve(null);

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    return fetch(url, {
      method:  'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (res.status === 404) return null;  // no draft — table was available
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      if (!data || !data.draft) return null;
      console.log('[TableDraftSync] 📥 Draft loaded from MongoDB —', tableId,
        '| status:', data.draft.status,
        '| items:', (data.draft.cart || []).length,
        '| ₹' + (data.draft.amount || 0),
        '| waiter:', data.draft.waiter || '(none)');
      return data.draft;
    })
    .catch(function (err) {
      console.warn('[TableDraftSync] Could not load draft for', tableId, ':', err.message);
      return null;
    });
  }

  // ── Delete draft from MongoDB ────────────────────────────────────────────────

  /**
   * Delete the MongoDB draft for a table (called when session is closed/paid).
   * Fire-and-forget — errors are logged but never surfaced to UI.
   *
   * @param {string} tableId
   */
  function deleteDraft(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return;

    // Cancel any pending push for this table
    clearTimeout(_debounceTimers[tableId]);
    delete _debounceTimers[tableId];
    delete _inFlight[tableId];

    // Phase 53.2 FIX: also wipe localStorage so startupPush cannot
    // re-push the draft back to MongoDB after a manual/programmatic delete.
    try {
      var lsKey = 'tf_table_session:' + tableId;
      localStorage.removeItem(lsKey);
      console.log('[TableDraftSync] 🗑️  Local session cleared —', tableId);
    } catch (_e) {}

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    fetch(url, {
      method:  'DELETE',
      headers: _headers(),
    })
    .then(function (res) {
      if (res.ok || res.status === 404) {
        console.log('[TableDraftSync] 🗑️  Draft deleted from MongoDB —', tableId);
      } else {
        console.warn('[TableDraftSync] Delete failed for', tableId, '— HTTP', res.status);
      }
    })
    .catch(function (err) {
      console.warn('[TableDraftSync] Network error deleting draft for', tableId, ':', err.message);
    });
  }

  // ── EventBus listener hooks ──────────────────────────────────────────────────
  // These hooks observe TableSessionManager events and sync to MongoDB.
  // All hooks are dine-in only — takeaway events are silently ignored.

  function _attachEventListeners() {
    // Helper to attach to either EventBus or eventBus (both conventions used)
    var bus = global.EventBus || global.eventBus;
    if (!bus || typeof bus.on !== 'function') {
      // EventBus not yet loaded — retry shortly
      setTimeout(_attachEventListeners, 200);
      return;
    }

    // ── Cart mutations (debounced push) ──────────────────────────────────────
    bus.on('TABLE_CART_UPDATED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);  // read latest from TSM, debounced
    });

    // ── Status transitions (immediate push — critical state changes) ─────────
    bus.on('TABLE_STATUS_CHANGED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;

      var closedStatuses = ['paid'];  // 'available' handled by CLOSED event
      if (payload.status === 'available') {
        // Table freed — delete the draft
        deleteDraft(payload.tableId);
        return;
      }
      if (closedStatuses.indexOf(payload.status) !== -1) {
        // Paid — delete draft (order has been persisted via placeOrder)
        deleteDraft(payload.tableId);
        return;
      }
      // All other transitions (running, kot_sent, printed, pending, on_hold)
      // push immediately so Device B sees the new status without delay
      pushDraft(payload.tableId, null, true);
    });

    // ── Session opened (first item added) ─────────────────────────────────────
    bus.on('TABLE_SESSION_OPENED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);
    });

    // ── Session closed (clear table / payment complete) ───────────────────────
    bus.on('TABLE_SESSION_CLOSED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      deleteDraft(payload.tableId);
    });

    // ── Covers updated ────────────────────────────────────────────────────────
    bus.on('TABLE_COVERS_UPDATED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);
    });

    // ── Transfer: source deleted, target pushed ────────────────────────────────
    bus.on('TABLE_TRANSFERRED', function (payload) {
      if (!payload) return;
      if (payload.fromTableId && _isDineIn(payload.fromTableId)) {
        deleteDraft(payload.fromTableId);
      }
      if (payload.toTableId && _isDineIn(payload.toTableId)) {
        pushDraft(payload.toTableId, null, true);
      }
    });

    // ── Discount / charges applied ────────────────────────────────────────────
    bus.on('DISCOUNT_APPLIED',    function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('DISCOUNT_REMOVED',    function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('CHARGE_APPLIED',      function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('CHARGE_REMOVED',      function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('ITEM_DISCOUNT_APPLIED', function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('KITCHEN_STATUS_UPDATED', function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, true); });

    // ── Merge complete — primary table updated, secondaries deleted ───────────
    bus.on('TABLE_MERGED', function (payload) {
      if (!payload) return;
      if (payload.primaryTableId && _isDineIn(payload.primaryTableId)) {
        pushDraft(payload.primaryTableId, null, true);
      }
      if (Array.isArray(payload.mergedTableIds)) {
        payload.mergedTableIds.forEach(function (id) {
          if (_isDineIn(id)) deleteDraft(id);
        });
      }
    });

    console.log('[TableDraftSync] ✅ EventBus listeners attached — monitoring dine-in session events.');
  }

  // ── Hydrate localStorage from a MongoDB draft ──────────────────────────────

  /**
   * Given a draft object returned from loadDraft(), write it into
   * TableSessionManager (localStorage) so counter.js can restore normally.
   *
   * This is the key Device B path:
   *   loadDraft() → hydrateLocal() → counter.js reads localStorage → UI populated
   *
   * @param {string} tableId
   * @param {Object} draft  — draft object from MongoDB
   * @returns {boolean} true if hydrated, false if skipped
   */
  function hydrateLocal(tableId, draft) {
    if (!draft || !draft.cart) return false;
    if (!global.TableSessionManager || typeof global.TableSessionManager.open !== 'function') {
      console.warn('[TableDraftSync] hydrateLocal: TableSessionManager not loaded');
      return false;
    }

    // Phase 53.2 FIX: prefer whichever copy is newer (server or local).
    // Old logic blindly skipped hydration if ANY local items existed — this
    // caused Device B to show stale "running" status with 0 items because its
    // localStorage had an older/empty session that blocked the server draft.
    var existing = global.TableSessionManager.get(tableId);
    if (existing && existing.cart && existing.cart.length > 0) {
      var localTs  = existing.updatedAt  || 0;
      var serverTs = draft.updatedAt     || 0;
      if (localTs >= serverTs) {
        // Local is current — skip (Device A is active on this same device)
        console.log('[TableDraftSync] hydrateLocal skipped — local is newer for', tableId,
          '| local:', localTs, '>= server:', serverTs);
        return false;
      }
      // Server is newer — overwrite stale local data (cross-device restore)
      console.log('[TableDraftSync] hydrateLocal overwriting stale local with server draft for', tableId,
        '| server:', serverTs, '> local:', localTs);
    }

    // Write draft into localStorage via a direct storage write
    // (bypass TableSessionManager.open/saveCart to avoid triggering
    //  push-back events, which would create a feedback loop)
    try {
      var key = 'tf_table_session:' + tableId;
      var toStore = {
        tableId:       draft.tableId       || tableId,
        sessionId:     draft.sessionId     || ('RC' + Date.now().toString(36).toUpperCase()),
        status:        draft.status        || 'running',
        startedAt:     draft.startedAt     || null,
        updatedAt:     draft.updatedAt     || Date.now(),
        cart:          Array.isArray(draft.cart) ? draft.cart : [],
        meta:          draft.meta          || {},
        subtotal:      draft.subtotal      || 0,
        gst:           draft.gst           || 0,
        amount:        draft.amount        || 0,
        finalTotal:    draft.finalTotal    || draft.amount || 0,
        covers:        draft.covers        || 0,
        waiter:        draft.waiter        || '',
        pricing:       draft.pricing       || null,
        billPrinted:   draft.billPrinted   || false,
        billNumber:    draft.billNumber    || '',
        orderId:       draft.orderId       || '',
        paymentStatus: draft.paymentStatus || 'unpaid',
        kitchen:       draft.kitchen       || null,
        _hydratedFromDraft: true,   // flag so counter.js can detect cross-device restore
        _hydratedAt: Date.now(),
      };
      localStorage.setItem(key, JSON.stringify(toStore));
      console.log('[TableDraftSync] ✅ Hydrated local session from MongoDB draft —', tableId,
        '| status:', toStore.status,
        '| items:', toStore.cart.length,
        '| waiter:', toStore.waiter || '(none)',
        '| covers:', toStore.covers,
        '| ₹' + toStore.amount);
      return true;
    } catch (e) {
      console.warn('[TableDraftSync] hydrateLocal write error for', tableId, ':', e.message);
      return false;
    }
  }

  /**
   * Full cross-device restore flow:
   *   1. Check if local session exists and has items → if yes, skip (local wins)
   *   2. Fetch draft from MongoDB
   *   3. If found, write to localStorage (hydrateLocal)
   *   4. Return the hydrated session (or null)
   *
   * This is the primary entry point for counter.js on load.
   *
   * @param {string} tableId
   * @returns {Promise<Object|null>} — the draft session, or null if nothing found
   */
  function restoreFromServer(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return Promise.resolve(null);

    return loadDraft(tableId).then(function (draft) {
      if (!draft || !draft.cart || draft.cart.length === 0) return null;

      // Compare updatedAt: if MongoDB draft is newer than local, use it.
      var local = null;
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        local = global.TableSessionManager.get(tableId);
      }
      var localUpdatedAt  = (local && local.updatedAt)  ? local.updatedAt  : 0;
      var serverUpdatedAt = (draft && draft.updatedAt)  ? draft.updatedAt  : 0;

      if (local && local.cart && local.cart.length > 0 && localUpdatedAt >= serverUpdatedAt) {
        console.log('[TableDraftSync] restoreFromServer: local is current — skipping for', tableId);
        return null;
      }

      console.log('[TableDraftSync] restoreFromServer: server draft newer — hydrating', tableId,
        '| server:', serverUpdatedAt, '| local:', localUpdatedAt);
      var ok = hydrateLocal(tableId, draft);
      return ok ? draft : null;
    });
  }

  // ── Live sync (Device B) ──────────────────────────────────────────────────
  // Phase 64.0: SSE-based — replaces 4s polling (POLL_INTERVAL_MS).
  // Connects to /api/counter/events and listens for draft:updated / draft:cleared.
  // On draft:updated: fetches full draft via restoreFromServer() and applies to UI.
  // On draft:cleared: fires local TABLE_SESSION_CLOSED so UI goes to available.
  // EventSource auto-reconnects on network interruption — no manual retry needed.
  // A 60s watchdog forces reconnect if no ping received (proxy/idle timeout guard).

  var _sseEs          = null;   // EventSource instance
  var _sseTableId     = null;   // currently watched table
  var _sseLastPing    = 0;      // last ping timestamp for watchdog
  var _sseWatchdog    = null;   // setInterval for reconnect watchdog

  function _connectDraftSse(tableId) {
    // Close any existing connection first
    if (_sseEs) {
      try { _sseEs.close(); } catch (_) {}
      _sseEs = null;
    }
    if (_sseWatchdog) { clearInterval(_sseWatchdog); _sseWatchdog = null; }

    var token = _token();
    if (!token) {
      console.warn('[TableDraftSync] No token — SSE not started for', tableId);
      return;
    }

    var url = _apiBase() + '/api/counter/events?token=' + encodeURIComponent(token);
    _sseEs = new global.EventSource(url);

    _sseEs.addEventListener('draft:updated', function (e) {
      try {
        var data = JSON.parse(e.data);
        // Only act on events for our currently watched table
        if (!data.tableId || data.tableId !== _sseTableId) return;

        // SSE payload is metadata only — fetch full draft from server
        restoreFromServer(_sseTableId).then(function (draft) {
          if (!draft) return;
          _applyDraftToUI(_sseTableId, draft);
        });
      } catch (err) {
        console.warn('[TableDraftSync] draft:updated parse error:', err.message);
      }
    });

    _sseEs.addEventListener('draft:cleared', function (e) {
      try {
        var data = JSON.parse(e.data);
        if (!data.tableId || data.tableId !== _sseTableId) return;

        // Another device cleared this table — wipe local and notify UI
        try { localStorage.removeItem('tf_table_session:' + _sseTableId); } catch (_e) {}
        var bus = global.EventBus || global.eventBus;
        if (bus && typeof bus.emit === 'function') {
          bus.emit('TABLE_SESSION_CLOSED',  { tableId: _sseTableId, reason: 'remote_clear' });
          bus.emit('TABLE_STATUS_CHANGED',  { tableId: _sseTableId, status: 'available' });
        }
        console.log('[TableDraftSync] SSE draft:cleared — local session wiped for', _sseTableId);
      } catch (err) {
        console.warn('[TableDraftSync] draft:cleared parse error:', err.message);
      }
    });

    _sseEs.addEventListener('ping', function () {
      _sseLastPing = Date.now();
    });

    _sseEs.onerror = function () {
      // EventSource will auto-reconnect; log only
      console.warn('[TableDraftSync] SSE error — EventSource will auto-reconnect for', tableId);
    };

    // 60s watchdog: if no ping received, force-reconnect (handles silent proxy drops)
    _sseLastPing = Date.now();
    _sseWatchdog = setInterval(function () {
      if (_sseLastPing && (Date.now() - _sseLastPing) > 60000) {
        console.warn('[TableDraftSync] SSE watchdog: no ping in 60s — reconnecting for', _sseTableId);
        if (_sseTableId) _connectDraftSse(_sseTableId);
      }
    }, 30000);

    console.log('[TableDraftSync] SSE started for table', tableId, '| /api/counter/events');
  }

  function startPolling(tableId) {
    stopPolling();
    if (!ENABLED || !_isDineIn(tableId)) return;
    _sseTableId = tableId;
    _connectDraftSse(tableId);
  }

  function stopPolling() {
    if (_sseEs) {
      try { _sseEs.close(); } catch (_) {}
      _sseEs = null;
    }
    if (_sseWatchdog) { clearInterval(_sseWatchdog); _sseWatchdog = null; }
    _sseTableId  = null;
    _sseLastPing = 0;
    console.log('[TableDraftSync] SSE stopped');
  }

  function _applyDraftToUI(tableId, draft) {
    try {
      if (typeof selectedItems !== 'undefined' && Array.isArray(draft.cart)) {
        selectedItems = draft.cart.slice();
      }
      hydrateLocal(tableId, draft);

      if (typeof brandSub !== 'undefined' && brandSub) {
        if (draft.status === 'kot_sent') {
          brandSub.textContent = 'Dine In ' + String.fromCharCode(8212) + ' Table ' + tableId + '  KOT Sent';
          brandSub.style.color = '#eab308';
        } else if (draft.status === 'printed') {
          var _bref = draft.billNumber ? ('  #' + draft.billNumber) : '';
          brandSub.textContent = 'Dine In ' + String.fromCharCode(8212) + ' Table ' + tableId + '  Bill Printed' + _bref;
          brandSub.style.color = '#60a5fa';
        }
      }

      if (typeof _syncUI === 'function')                         _syncUI();
      if (typeof _refreshSettleButtonVisibility === 'function')  _refreshSettleButtonVisibility();
      if (typeof _updateLifecycleButtons === 'function')         _updateLifecycleButtons();

      console.log('[TableDraftSync] Poll: UI updated from server for', tableId,
        '| items:', draft.cart.length, '| status:', draft.status);
    } catch (e) {
      console.warn('[TableDraftSync] Poll: UI update error:', e.message);
    }
  }

  // ── Enable / disable ─────────────────────────────────────────────────────────

  function isEnabled() { return ENABLED; }

  function setEnabled(val) {
    ENABLED = !!val;
    console.log('[TableDraftSync] Sync ' + (ENABLED ? 'ENABLED' : 'DISABLED'));
  }

  // ── Init ─────────────────────────────────────────────────────────────────────

  // Attach listeners immediately — EventBus is loaded before this file.
  // Retry if not ready yet.
  function _init() {
    var bus = global.EventBus || global.eventBus;
    if (!bus || typeof bus.on !== 'function') {
      setTimeout(_init, 100);
      return;
    }
    _attachEventListeners();

    // Startup push: push any already-active dine-in sessions on page load.
    // Phase 53.2 FIX: first verify MongoDB — if no server draft exists for a
    // tableId, wipe local storage instead of blindly re-pushing stale data.
    setTimeout(function () {
      try {
        var PREFIX = 'tf_table_session:';
        var localTables = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k || k.indexOf(PREFIX) !== 0) continue;
          var tid = k.slice(PREFIX.length);
          if (!_isDineIn(tid)) continue;
          var s = null;
          try { s = JSON.parse(localStorage.getItem(k)); } catch (_e) {}
          if (s && Array.isArray(s.cart) && s.cart.length > 0) {
            localTables.push({ tableId: tid, session: s });
          }
        }

        if (localTables.length === 0) return;

        // Fetch all active MongoDB drafts first, then decide per table
        fetch(_apiBase() + API_PATH, { method: 'GET', headers: _headers() })
          .then(function (res) { return res.ok ? res.json() : { drafts: [] }; })
          .then(function (data) {
            var serverIds = {};
            var list = (data && Array.isArray(data.drafts)) ? data.drafts : [];
            list.forEach(function (d) { serverIds[d.tableId] = true; });

            localTables.forEach(function (entry) {
              if (serverIds[entry.tableId]) {
                // MongoDB has this draft — push local to stay in sync
                console.log('[TableDraftSync] Startup push for', entry.tableId,
                  '| items:', entry.session.cart.length, '| status:', entry.session.status);
                pushDraft(entry.tableId, entry.session, false);
              } else {
                // No MongoDB draft — stale local data, delete it
                console.log('[TableDraftSync] Startup: no server draft for', entry.tableId,
                  '— clearing stale local session.');
                try { localStorage.removeItem(PREFIX + entry.tableId); } catch (_e) {}
              }
            });
          })
          .catch(function (err) {
            // Network error — fall back to push to avoid data loss
            console.warn('[TableDraftSync] Startup fetch error, falling back to push:', err.message);
            localTables.forEach(function (entry) {
              pushDraft(entry.tableId, entry.session, false);
            });
          });
      } catch (e) {
        console.warn('[TableDraftSync] Startup push error:', e.message);
      }
    }, 600);
  }

  _init();

  // ── Expose globally ───────────────────────────────────────────────────────────
  global.TableDraftSync = {
    pushDraft:          pushDraft,
    loadDraft:          loadDraft,
    deleteDraft:        deleteDraft,
    hydrateLocal:       hydrateLocal,
    restoreFromServer:  restoreFromServer,
    startPolling:       startPolling,
    stopPolling:        stopPolling,
    isEnabled:          isEnabled,
    setEnabled:         setEnabled,
  };

  console.log('[TableDraftSync] ✅ Phase 64.0 — Dine-In Draft Persistence loaded (SSE-based sync).',
    '| Takeaway: unchanged | Dine-in: MongoDB-backed + SSE real-time');

}(window));