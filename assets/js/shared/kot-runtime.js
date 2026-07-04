// ═══════════════════════════════════════════════════════════════════════════
//  shared/kot-runtime.js — TableFlow Phase 7G.3
//  Enterprise Kitchen Order Ticket (KOT) Runtime
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//  Centralised KOT engine that decouples kitchen dispatch from:
//    • billing runtime (printAndSave / printOnly)
//    • save runtime   (ORDER_CREATED / AnalyticsHooks)
//    • UI buttons     (counter.js delegates here, not the reverse)
//
//  Works ON TOP OF Phase 7G.1 (OrderLifecycleEngine) and 7G.2 (Autosave).
//
//  PUBLIC API  (window.KOTRuntime)
//  ─────────────────────────────────────────────────────────────────────────
//    sendKOT(ctx)              → Promise<{ok, kotId}>
//    reprintKOT(ctx)           → Promise<{ok, kotId}>
//    updateKOTState(kotId, st) → void
//    validateKOT(ctx)          → {valid, errors[]}
//    getKOTState(kotId)        → object|null
//    getLastKOT()              → object|null
//    clearSession()            → void           — call on table clear
//
//  KOT PAYLOAD (sent to printKOT / kitchen)
//  ─────────────────────────────────────────────────────────────────────────
//  {
//    kotId:       string,    — unique per KOT dispatch
//    orderId:     string,
//    table:       string,
//    seats:       Array,     — from SeatCartEngine (if seat-mode)
//    waiter:      object,
//    items:       Array,     — enriched cart items (variant/modifier/combo aware)
//    modifiers:   Array,     — flat modifier list across all items
//    combos:      Array,     — flat combo list
//    notes:       string,
//    covers:      number,
//    source:      string,    — 'dine-in' | 'takeaway' | 'delivery'
//    timestamps:  { created: ms, sent: ms },
//    status:      'pending' | 'sent' | 'reprinted' | 'failed',
//    _version:    '7G.3',
//  }
//
//  EVENT PIPELINE  (via existing eventBus — no duplicate event system)
//  ─────────────────────────────────────────────────────────────────────────
//    kot:created    — KOT payload assembled, pre-print
//    kot:printed    — KOT successfully dispatched to printer
//    kot:reprinted  — reprintKOT() completed
//    kot:failed     — print or validation error
//    kot:restored   — KOT state restored after refresh / reconnect
//
//  DUPLICATE PREVENTION
//  ─────────────────────────────────────────────────────────────────────────
//    • Each sendKOT() generates a new kotId (timestamp-based unique)
//    • A cooldown window (RESEND_COOLDOWN_MS) blocks double-taps
//    • reprintKOT() reuses the last kotId — clearly labelled "REPRINT"
//    • Session state stored in sessionStorage (survives soft nav, clears on tab close)
//    • validateKOT() guards against empty carts and stale table mapping
//
//  OFFLINE PREPARATION (stubs — not fully implemented this phase)
//  ─────────────────────────────────────────────────────────────────────────
//    • _offlineQueue stub is present for Phase 7G.4
//    • Architecture is retry-ready: failed KOTs are tracked with status='failed'
//
//  COMPATIBILITY
//  ─────────────────────────────────────────────────────────────────────────
//    • Uses existing printKOT() from print-helpers.js / counter.js
//    • Uses existing eventBus (eventbus.js) — NEVER creates a second bus
//    • Uses existing TableSessionManager.setStatus() for table state
//    • Uses existing SeatCartEngine.getSeatedCartSnapshot() when seat mode active
//    • Electron-safe: no Node APIs, no ESM imports
//    • Load AFTER eventbus.js and order-lifecycle-engine.js
//
//  LOAD ORDER IN HTML
//  ─────────────────────────────────────────────────────────────────────────
//    eventbus.js
//    order-lifecycle-engine.js
//    kot-runtime.js
//    counter.js   (calls KOTRuntime.sendKOT / reprintKOT)
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Constants ────────────────────────────────────────────────────────────

  var VERSION            = '7G.3';
  var RESEND_COOLDOWN_MS = 2500;   // block double-tap within this window
  var SESSION_KEY        = 'tf_kot_session';

  // ─── In-memory KOT registry ───────────────────────────────────────────────
  // { kotId → kotRecord }
  var _kotRegistry   = {};
  var _lastKotId     = null;
  var _lastSentAt    = 0;        // epoch ms — duplicate-tap guard

  // ─── Logging ─────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) {
      console.log('[KOTRuntime 7G.3] ' + msg, data);
    } else {
      console.log('[KOTRuntime 7G.3] ' + msg);
    }
  }

  function _warn(msg, data) {
    if (data !== undefined) {
      console.warn('[KOTRuntime 7G.3] ⚠ ' + msg, data);
    } else {
      console.warn('[KOTRuntime 7G.3] ⚠ ' + msg);
    }
  }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try {
        eventBus.emit(event, payload);
      } catch (e) {
        _warn('emit error for ' + event + ':', e);
      }
    }
  }

  // ─── KOT ID generator ────────────────────────────────────────────────────

  function _newKotId() {
    return 'KOT-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
  }

  // ─── Session persistence (sessionStorage) ────────────────────────────────

  function _saveSession(record) {
    try {
      var existing = _readSession() || {};
      existing[record.kotId] = record;
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(existing));
    } catch (e) {
      _warn('sessionStorage write error:', e);
    }
  }

  function _readSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function _updateSessionRecord(kotId, patch) {
    try {
      var existing = _readSession() || {};
      if (existing[kotId]) {
        Object.assign(existing[kotId], patch);
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(existing));
      }
    } catch (e) {
      _warn('sessionStorage update error:', e);
    }
  }

  // ─── Build KOT payload ────────────────────────────────────────────────────

  /**
   * _buildKOTPayload(ctx, kotId)
   * Transforms an order context (from _buildOrderContext in counter.js)
   * into a full KOT data payload suitable for the kitchen.
   *
   * Enriches items with:
   *   • seat annotation (SeatCartEngine, if seat mode active)
   *   • variant names
   *   • modifiers flat list
   *   • combo sub-items (ComboCartManager, if present)
   *   • addon lines
   */
  function _buildKOTPayload(ctx, kotId) {
    var now      = Date.now();
    var isSeat   = (typeof SeatCartEngine !== 'undefined') && SeatCartEngine.isSeatMode();
    var seats    = isSeat ? SeatCartEngine.getAllSeats() : [];

    // ── Enrich raw items ──────────────────────────────────────────────────
    var allItems    = [];
    var allModifiers = [];
    var allCombos   = [];

    var rawItems = ctx.rawItems || ctx.items || [];

    rawItems.forEach(function (i) {
      // Variant label
      var variantLabel = i.variantName || (i.variant && i.variant.name) || i.size || null;
      var displayName  = variantLabel ? (i.name + ' (' + variantLabel + ')') : i.name;

      // Modifiers
      var modifiers = Array.isArray(i.modifiers) ? i.modifiers : [];
      if (modifiers.length) {
        modifiers.forEach(function (m) {
          allModifiers.push({ itemKey: i.key, name: m.name, price: m.price || 0 });
        });
      }

      // Combo sub-items
      var comboLines = [];
      if (i.isCombo && typeof ComboCartManager !== 'undefined' &&
          typeof ComboCartManager.buildComboKOTLines === 'function') {
        comboLines = ComboCartManager.buildComboKOTLines(i) || [];
        comboLines.forEach(function (cl) { allCombos.push(cl); });
      }

      // Addon lines
      var addons = Array.isArray(i.selectedAddons) ? i.selectedAddons : [];

      allItems.push({
        key:           i.key || (i.name + '-' + now),
        name:          displayName,
        baseName:      i.name,
        qty:           i.qty || 1,
        price:         typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0),
        size:          i.size || '',
        category:      i.category || '',
        modifiers:     modifiers,
        addons:        addons,
        comboLines:    comboLines,
        isCombo:       !!i.isCombo,
        station:       i.station || '',      // future kitchen-section routing
        _seatId:       i._seatId   || null,
        _seatName:     i._seatName || null,
        notes:         i.notes || '',
      });
    });

    // ── Notes: collect from ctx + any item-level notes ────────────────────
    var orderNotes = ctx.notes || '';

    // ── Source classification ─────────────────────────────────────────────
    var source = ctx.isTakeaway ? 'takeaway' : 'dine-in';
    if (ctx.source === 'delivery') source = 'delivery';

    return {
      kotId:      kotId,
      orderId:    ctx.orderId,
      billNumber: ctx.billNumber || '',
      table:      ctx.table || 'Takeaway',
      seats:      seats.map(function (s) {
        return { seatId: s.seatId, seatName: s.seatName };
      }),
      waiter:     ctx.waiter || null,
      covers:     Number(ctx.covers) || 0,
      items:      allItems,
      modifiers:  allModifiers,
      combos:     allCombos,
      notes:      orderNotes,
      source:     source,
      name:       ctx.name  || '',
      phone:      ctx.phone || '',
      timestamps: {
        created: now,
        sent:    now,
      },
      status:    'pending',
      _version:  VERSION,
    };
  }

  // ─── Validation ───────────────────────────────────────────────────────────

  /**
   * validateKOT(ctx)
   * Returns { valid: boolean, errors: string[] }
   * Guards against: empty cart, missing table mapping, stale session.
   */
  function validateKOT(ctx) {
    var errors = [];

    if (!ctx) {
      errors.push('No order context provided');
      return { valid: false, errors: errors };
    }

    var items = ctx.rawItems || ctx.items || [];
    if (!items.length) {
      errors.push('Cart is empty — add at least one item');
    }

    // Seat mode: check table exists in session
    if (!ctx.isTakeaway) {
      if (!ctx.table || ctx.table === '') {
        errors.push('No table selected');
      } else if (typeof TableSessionManager !== 'undefined') {
        var sess = TableSessionManager.get(ctx.table);
        if (!sess) {
          errors.push('Table session not found — open the table before sending KOT');
        } else if (sess.status === 'paid') {
          errors.push('Table is already paid — start a new session');
        }
      }
    }

    return { valid: errors.length === 0, errors: errors };
  }

  // ─── Core dispatch ────────────────────────────────────────────────────────

  /**
   * _dispatchToPrinter(payload)
   * Calls the existing printKOT() helper.
   * Returns { ok: boolean, error? }.
   */
  function _dispatchToPrinter(payload) {
    // printKOT() signature: printKOT({ 'order id': id, 'table number': table, food: items }, btn)
    var legacyArg = {
      'order id':      payload.kotId,
      'table number':  payload.table,
      food:            payload.items,
    };

    if (typeof printKOT !== 'function') {
      _warn('printKOT() not found — KOT not printed to hardware');
      return { ok: false, error: 'printKOT not available' };
    }

    try {
      printKOT(legacyArg, null);
      return { ok: true };
    } catch (e) {
      _warn('printKOT() threw:', e);
      return { ok: false, error: e.message || String(e) };
    }
  }

  // ─── Public: sendKOT ─────────────────────────────────────────────────────

  /**
   * sendKOT(ctx)
   * Full KOT dispatch pipeline:
   *   1. validateKOT()
   *   2. Duplicate-tap guard (RESEND_COOLDOWN_MS)
   *   3. Build payload
   *   4. emit kot:created
   *   5. Dispatch to printer
   *   6. Update KOT state → 'sent' or 'failed'
   *   7. Update TableSessionManager status → 'kot_sent'
   *   8. Delegate state update to OrderLifecycleEngine
   *   9. emit kot:printed / kot:failed
   *
   * @param {object} ctx  order context from _buildOrderContext()
   * @returns {Promise<{ok: boolean, kotId: string, errors?: string[]}>}
   */
  function sendKOT(ctx) {
    return new Promise(function (resolve) {
      _log('sendKOT() called', { orderId: ctx && ctx.orderId, table: ctx && ctx.table });

      // ── Phase 43.5 — Permission guard ───────────────────────────────────
      // Check send_kot before any work. KOTPermissionGuard also wraps this
      // function at the outer level; this inner guard defends against direct
      // calls to KOTRuntime.sendKOT() that bypass the guard wrapper.
      var _canSend = true;
      if (typeof global.PermissionEngine !== 'undefined' && typeof global.PermissionEngine.can === 'function') {
        _canSend = global.PermissionEngine.can('send_kot');
      } else if (typeof global.KOTPermissionGuard !== 'undefined') {
        _canSend = global.KOTPermissionGuard.can('send_kot');
      }
      if (!_canSend) {
        var _role = localStorage.getItem('role') || '(unknown)';
        _warn('sendKOT() BLOCKED — permission: send_kot | role: ' + _role);
        _emit('kot:failed', { reason: 'permission_denied', permission: 'send_kot', role: _role, ctx: ctx });
        return resolve({ ok: false, kotId: null, errors: ['Permission denied: send_kot'] });
      }

      // ── Validation ──────────────────────────────────────────────────────
      var validation = validateKOT(ctx);
      if (!validation.valid) {
        _warn('Validation failed:', validation.errors);
        _emit('kot:failed', { reason: 'validation', errors: validation.errors, ctx: ctx });
        return resolve({ ok: false, kotId: null, errors: validation.errors });
      }

      // ── Duplicate-tap guard ──────────────────────────────────────────────
      var now = Date.now();
      if (now - _lastSentAt < RESEND_COOLDOWN_MS) {
        _warn('Double-tap blocked — cooldown active (' + RESEND_COOLDOWN_MS + 'ms)');
        return resolve({ ok: false, kotId: _lastKotId, errors: ['KOT already sent recently — please wait'] });
      }

      // ── Build payload ────────────────────────────────────────────────────
      var kotId   = _newKotId();
      var payload = _buildKOTPayload(ctx, kotId);

      // ── Register in memory ───────────────────────────────────────────────
      _kotRegistry[kotId] = payload;
      _lastKotId  = kotId;
      _lastSentAt = now;

      // ── Emit kot:created ─────────────────────────────────────────────────
      _emit('kot:created', payload);

      // ── Print ────────────────────────────────────────────────────────────
      var printResult = _dispatchToPrinter(payload);

      if (printResult.ok) {
        payload.status = 'sent';
        payload.timestamps.sent = Date.now();
        _saveSession(payload);

        // ── Table session status ──────────────────────────────────────────
        if (!ctx.isTakeaway && typeof TableSessionManager !== 'undefined') {
          try {
            TableSessionManager.setStatus(ctx.table, 'kot_sent');
            _log('TableSession status → kot_sent for table:', ctx.table);
          } catch (e) {
            _warn('TableSessionManager.setStatus error:', e);
          }
        }

        // ── Lifecycle engine ──────────────────────────────────────────────
        if (typeof OrderLifecycleEngine !== 'undefined') {
          try {
            OrderLifecycleEngine.sendKOT(ctx);
          } catch (e) {
            _warn('OrderLifecycleEngine.sendKOT error:', e);
          }
        }

        // ── emit kot:printed ──────────────────────────────────────────────
        _emit('kot:printed', { kotId: kotId, orderId: ctx.orderId, table: ctx.table });
        _log('✅ sendKOT complete — kotId:', kotId);
        return resolve({ ok: true, kotId: kotId });

      } else {
        payload.status = 'failed';
        _saveSession(payload);
        _emit('kot:failed', { kotId: kotId, reason: 'print_error', error: printResult.error });
        _warn('KOT print failed:', printResult.error);
        return resolve({ ok: false, kotId: kotId, errors: [printResult.error] });
      }
    });
  }

  // ─── Public: reprintKOT ──────────────────────────────────────────────────

  /**
   * reprintKOT(ctx)
   * Reprints the last KOT for this session (or builds a fresh one from ctx).
   * Always emits kot:reprinted — never kot:created.
   * Does NOT update order state or analytics.
   *
   * @param {object} ctx   order context
   * @returns {Promise<{ok: boolean, kotId: string}>}
   */
  function reprintKOT(ctx) {
    return new Promise(function (resolve) {
      _log('reprintKOT() called', { table: ctx && ctx.table });

      // ── Phase 43.5 — Permission guard ───────────────────────────────────
      var _canPrint = true;
      if (typeof global.PermissionEngine !== 'undefined' && typeof global.PermissionEngine.can === 'function') {
        _canPrint = global.PermissionEngine.can('print_kot');
      } else if (typeof global.KOTPermissionGuard !== 'undefined') {
        _canPrint = global.KOTPermissionGuard.can('print_kot');
      }
      if (!_canPrint) {
        var _role = localStorage.getItem('role') || '(unknown)';
        _warn('reprintKOT() BLOCKED — permission: print_kot | role: ' + _role);
        _emit('kot:failed', { reason: 'permission_denied', permission: 'print_kot', role: _role, ctx: ctx });
        return resolve({ ok: false, kotId: null, errors: ['Permission denied: print_kot'] });
      }

      var kotId = _lastKotId;
      var payload;

      if (kotId && _kotRegistry[kotId]) {
        // Reuse existing payload — annotate as reprint
        payload = Object.assign({}, _kotRegistry[kotId], {
          status:    'reprinted',
          _reprint:  true,
          timestamps: Object.assign({}, _kotRegistry[kotId].timestamps, { reprinted: Date.now() }),
        });
      } else {
        // No previous KOT — build fresh from ctx and mark as reprint
        kotId   = _newKotId();
        payload = _buildKOTPayload(ctx, kotId);
        payload.status   = 'reprinted';
        payload._reprint = true;
      }

      var printResult = _dispatchToPrinter(payload);

      if (printResult.ok) {
        _kotRegistry[payload.kotId] = payload;
        _saveSession(payload);
        _emit('kot:reprinted', { kotId: payload.kotId, orderId: ctx.orderId, table: ctx.table });
        _log('✅ reprintKOT complete — kotId:', payload.kotId);
        return resolve({ ok: true, kotId: payload.kotId });
      } else {
        _emit('kot:failed', { kotId: payload.kotId, reason: 'reprint_error', error: printResult.error });
        _warn('KOT reprint failed:', printResult.error);
        return resolve({ ok: false, kotId: payload.kotId });
      }
    });
  }

  // ─── Public: updateKOTState ──────────────────────────────────────────────

  /**
   * updateKOTState(kotId, newStatus)
   * Manually update the state of a KOT record.
   * Valid statuses: 'pending' | 'sent' | 'reprinted' | 'failed' | 'restored'
   *
   * @param {string} kotId
   * @param {string} newStatus
   */
  function updateKOTState(kotId, newStatus) {
    var valid = ['pending', 'sent', 'reprinted', 'failed', 'restored'];
    if (valid.indexOf(newStatus) === -1) {
      _warn('updateKOTState: unknown status "' + newStatus + '" — ignored');
      return;
    }

    if (_kotRegistry[kotId]) {
      _kotRegistry[kotId].status = newStatus;
      _updateSessionRecord(kotId, { status: newStatus });
      _log('KOT ' + kotId + ' → state: ' + newStatus);
    } else {
      _warn('updateKOTState: kotId not found in registry:', kotId);
    }
  }

  // ─── Public: restore ─────────────────────────────────────────────────────

  /**
   * restoreFromSession()
   * Re-hydrate KOT registry from sessionStorage after refresh / reconnect.
   * Call once at page load (e.g. from counter.js DOMContentLoaded).
   */
  function restoreFromSession() {
    var saved = _readSession();
    var count = 0;

    Object.keys(saved).forEach(function (kotId) {
      var rec = saved[kotId];
      if (rec && rec.kotId) {
        _kotRegistry[kotId] = rec;
        _lastKotId = kotId;  // last key wins — good enough for reprint
        count++;
      }
    });

    if (count > 0) {
      _log('Restored ' + count + ' KOT record(s) from sessionStorage');
      _emit('kot:restored', { count: count, kotIds: Object.keys(saved) });
    }

    return count;
  }

  // ─── Public: clearSession ────────────────────────────────────────────────

  /**
   * clearSession()
   * Wipe KOT session state for the current counter session.
   * Called on clearOrder / table close / new seating.
   */
  function clearSession() {
    _kotRegistry = {};
    _lastKotId   = null;
    _lastSentAt  = 0;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch (e) {}
    _log('KOT session cleared');
  }

  // ─── Public: getters ─────────────────────────────────────────────────────

  function getKOTState(kotId) {
    return _kotRegistry[kotId] || null;
  }

  function getLastKOT() {
    return _lastKotId ? (_kotRegistry[_lastKotId] || null) : null;
  }

  // ─── Offline queue stub (Phase 7G.4) ─────────────────────────────────────

  /**
   * _offlineQueue(payload)
   * Stub for offline KOT queuing (Phase 7G.4 — delayed kitchen sync).
   * When offline detection is added, sendKOT will call this instead of
   * _dispatchToPrinter when no connection is available.
   */
  function _offlineQueue(payload) {
    // Stub — Phase 7G.4 will implement:
    //   1. Detect offline state (navigator.onLine / WebSocket health)
    //   2. Push payload to an IndexedDB/localStorage queue
    //   3. On reconnect, drain queue → _dispatchToPrinter each payload
    //   4. Emit kot:printed after each successful retry
    _log('[STUB] _offlineQueue — not yet implemented (Phase 7G.4)');
  }

  // ─── Auto-restore on load ────────────────────────────────────────────────

  // Restore any persisted KOT session immediately so reprint works after refresh
  restoreFromSession();

  // ─── Expose globally ─────────────────────────────────────────────────────

  global.KOTRuntime = {
    // Core
    sendKOT:           sendKOT,
    reprintKOT:        reprintKOT,
    updateKOTState:    updateKOTState,
    validateKOT:       validateKOT,

    // Restore
    restoreFromSession: restoreFromSession,
    clearSession:       clearSession,

    // Query
    getKOTState:  getKOTState,
    getLastKOT:   getLastKOT,

    // Diagnostics
    _registry: function () { return Object.assign({}, _kotRegistry); },
  };

  _log('✅ KOTRuntime loaded — Phase 7G.3 | Events: kot:created, kot:printed, kot:reprinted, kot:failed, kot:restored | Duplicate guard: ' + RESEND_COOLDOWN_MS + 'ms cooldown');

}(window));