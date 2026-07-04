// ═══════════════════════════════════════════════════════════════════════════
//  shared/order-lifecycle-engine.js — TableFlow Phase 7H.3.B
//  Enterprise Order Lifecycle Engine
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//  Replaces the monolithic placeOrder() = save + print + analytics + revenue
//  pattern with a state-machine-based lifecycle. UI buttons only trigger
//  lifecycle actions; all business logic lives here.
//
//  ORDER STATES
//  ─────────────────────────────────────────────────────────────────────────
//    draft          →  temporary active cart (items being added)
//    kot_sent       →  KOT dispatched to kitchen; bill not yet printed
//    printed_only   →  bill printed but order NOT saved/finalized
//                      ⚠ NEVER updates reports / revenue / intelligence
//    saved          →  order saved + bill printed (affects all analytics)
//    completed      →  payment settled
//    cancelled      →  voided / cleared without sale
//
//  BUTTON → LIFECYCLE MAP
//  ─────────────────────────────────────────────────────────────────────────
//    KOT            →  sendKOT()          state: kot_sent
//    PRINT ONLY     →  printOnly()        state: printed_only  ⚠ no analytics
//    PRINT & SAVE   →  printAndSave()     state: saved         ✓ full analytics
//    KOT & PRINT    →  kotAndPrint()      state: saved         ✓ full analytics + KOT
//    CLEAR          →  clearDraft()       state: cancelled (or no-op for empty)
//
//  CENTRAL BUSINESS RULE
//  ─────────────────────────────────────────────────────────────────────────
//    ONLY states [saved, completed] trigger:
//      • eventBus ORDER_CREATED / ORDER_UPDATED
//      • AnalyticsHooks.trackOrder()
//      • CartAnalyticsHooks.trackCartCheckout()
//    printed_only MUST NEVER affect reports, revenue, or intelligence.
//
//  EVENT PIPELINE
//  ─────────────────────────────────────────────────────────────────────────
//    order:draft           emitted by createDraft()
//    order:kot_sent        emitted by sendKOT() / kotAndPrint()
//    order:printed_only    emitted by printOnly()  (⚠ no analytics listeners)
//    order:saved           emitted by printAndSave() / kotAndPrint()
//    order:completed       emitted by completeOrder()
//    order:cancelled       emitted by cancelOrder() / clearDraft()
//
//  COMPATIBILITY
//  ─────────────────────────────────────────────────────────────────────────
//    • Uses existing eventBus — does NOT create a second event system
//    • Delegates all actual print calls to existing printKOT() / printBill() /
//      generateBill() helpers in counter.js / print-helpers.js
//    • Delegates session writes to TableSessionManager
//    • Delegates analytics to AnalyticsHooks / CartAnalyticsHooks (guarded)
//    • Does NOT touch split-bill, discount, or permission logic
//    • Electron-safe: no Node.js APIs, no ESM imports
//
//  FUTURE-READY HOOKS (stubs only — not implemented this phase)
//  ─────────────────────────────────────────────────────────────────────────
//    • Offline queue  →  _offlineQueue stub
//    • Autosave       →  _autosaveDraft stub
//    • Crash recovery →  restoreDraft() stub
//    • Cloud sync     →  _cloudSync stub
//
//  USAGE
//  ─────────────────────────────────────────────────────────────────────────
//    Load AFTER eventbus.js:
//      <script src="shared/eventbus.js"></script>
//      <script src="shared/order-lifecycle-engine.js"></script>
//
//    Counter buttons call:
//      OrderLifecycleEngine.sendKOT(ctx)
//      OrderLifecycleEngine.printOnly(ctx)
//      OrderLifecycleEngine.printAndSave(ctx)
//      OrderLifecycleEngine.kotAndPrint(ctx)
//      OrderLifecycleEngine.clearDraft(ctx)
//
//    ctx shape (built by counter.js _buildOrderContext()):
//      {
//        orderId:       string,
//        table:         string,
//        items:         CartItem[],
//        total:         number,
//        name:          string,
//        phone:         string,
//        payment:       string,
//        source:        string,
//        billNumber:    string,
//        isTakeaway:    boolean,
//        isEdit:        boolean,
//      }
//
//  FILES MODIFIED BY THIS PHASE
//  ─────────────────────────────────────────────────────────────────────────
//    NEW:  frontend/assets/js/shared/order-lifecycle-engine.js  (this file)
//    MOD:  frontend/counter/counter.html  — new button layout
//    MOD:  frontend/counter/counter.js    — button handlers call this engine
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Valid lifecycle states ───────────────────────────────────────────────

  var STATES = {
    DRAFT:          'draft',
    KOT_SENT:       'kot_sent',
    PRINTED_ONLY:   'printed_only',
    SAVED:          'saved',
    COMPLETED:      'completed',
    CANCELLED:      'cancelled',
  };

  // States in which full analytics + revenue reporting should fire
  var ANALYTICS_STATES = [STATES.SAVED, STATES.COMPLETED];

  // ─── Internal order envelope ─────────────────────────────────────────────
  // Tracks the in-progress order state for the current counter session.
  // Reset on clearDraft() / completeOrder() / cancelOrder().

  var _currentState   = STATES.DRAFT;
  var _currentOrderId = null;
  var _stateHistory   = [];   // [{state, ts}] — for future crash recovery

  // ─── Phase 7H.3.B — Finalization flag ────────────────────────────────────
  // _finalizedOrderIds: Set of orderIds that have been fully finalized
  // (printAndSave / kotAndPrint completed). Counter is blocked from re-saving
  // these. Reprints can ONLY be triggered from Dashboard/Admin runtime.
  var _finalizedOrderIds = {};   // { [orderId]: { invoiceNumber, ts } }

  // ─── Logging ─────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) {
      console.log('[OrderLifecycle] ' + msg, data);
    } else {
      console.log('[OrderLifecycle] ' + msg);
    }
  }

  function _warn(msg, data) {
    if (data !== undefined) {
      console.warn('[OrderLifecycle] ' + msg, data);
    } else {
      console.warn('[OrderLifecycle] ' + msg);
    }
  }

  // ─── Phase 7H.3.B — Finalization helpers ─────────────────────────────────

  /**
   * _markFinalized(orderId, invoiceNumber)
   * Records an order as fully finalized. Counter will be blocked from
   * re-saving this orderId. Called after printAndSave / kotAndPrint succeed.
   */
  function _markFinalized(orderId, invoiceNumber) {
    if (!orderId) return;
    _finalizedOrderIds[orderId] = {
      invoiceNumber: invoiceNumber || '',
      ts: Date.now(),
    };
    console.log('[ORDER FINALIZED] orderId=' + orderId + ' invoiceNumber=' + (invoiceNumber || '(none)') + ' — counter reprint blocked');
  }

  /**
   * _isFinalized(orderId)
   * Returns true if this orderId has already been finalized.
   * Counter must NOT re-save or re-create analytics for finalized orders.
   */
  function _isFinalized(orderId) {
    return !!(orderId && _finalizedOrderIds[orderId]);
  }

  /**
   * isFinalized(orderId)
   * Public read-only query — counter.js can call before any action.
   */
  function isFinalized(orderId) {
    return _isFinalized(orderId);
  }

  // ─── State machine ────────────────────────────────────────────────────────

  /**
   * Advance internal state and record history.
   * @param {string} newState  — one of STATES values
   * @param {string} orderId
   */
  function _setState(newState, orderId) {
    var prev = _currentState;
    _currentState   = newState;
    _currentOrderId = orderId || _currentOrderId;
    _stateHistory.push({ state: newState, ts: Date.now(), orderId: _currentOrderId });
    _log('State: ' + prev + ' → ' + newState + (orderId ? '  [' + orderId + ']' : ''));
  }

  // ─── Event bus helper ────────────────────────────────────────────────────

  /**
   * Emit a lifecycle event on eventBus (if available).
   * event:  string  e.g. 'order:saved'
   * payload: object
   */
  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit(event, payload); } catch (e) { _warn('emit error for ' + event + ':', e); }
    }
  }

  // ─── Analytics dispatch — ONLY for saved/completed orders ────────────────

  /**
   * Fire AnalyticsHooks.trackOrder() and CartAnalyticsHooks.trackCartCheckout().
   * Called ONLY when state is SAVED or COMPLETED.
   * Never called for printed_only — prevents phantom revenue entries.
   */
  function _dispatchAnalytics(ctx) {
    var state = _currentState;
    if (ANALYTICS_STATES.indexOf(state) === -1) {
      _log('Analytics SKIPPED — state is "' + state + '" (not saved/completed)');
      return;
    }

    // Global ORDER_CREATED / ORDER_UPDATED for dashboard / broadcast sync
    if (typeof eventBus !== 'undefined') {
      try {
        eventBus.emit('ORDER_CREATED', {
          orderId: ctx.orderId,
          table:   ctx.table,
          total:   ctx.total,
          isEdit:  ctx.isEdit || false,
          _source: 'counter',
        });
        _log('→ emitted ORDER_CREATED (BroadcastSync will forward to dashboard)');
      } catch (e) { _warn('ORDER_CREATED emit error:', e); }
    }

    // AnalyticsHooks.trackOrder (dashboard intelligence)
    if (typeof AnalyticsHooks !== 'undefined') {
      try { AnalyticsHooks.trackOrder(ctx.items, ctx.orderId); } catch (e) {
        _warn('AnalyticsHooks.trackOrder error (non-critical):', e);
      }
    }

    // CartAnalyticsHooks.trackCartCheckout (cart analytics)
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartCheckout(ctx.items || [], ctx.orderId, ctx.table || null); } catch (e) {
        _warn('CartAnalyticsHooks.trackCartCheckout error (non-critical):', e);
      }
    }

    // 7G.SAVEFIX.2 — Emit PAYMENT_SUCCESS so Intelligence reports tab refreshes.
    // Intelligence listens to PAYMENT_SUCCESS for revenue/report refresh but NOT
    // ORDER_CREATED.  Emitting here (state-gated to saved/completed) closes that gap
    // without touching intelligence.js or creating a new event system.
    if (typeof eventBus !== 'undefined') {
      try {
        eventBus.emit('PAYMENT_SUCCESS', {
          orderId:  ctx.orderId,
          table:    ctx.table,
          total:    ctx.total,
          payments: ctx.payments || [],
          _source:  'counter',
        });
        console.log('[REPORT UPDATED] _dispatchAnalytics → PAYMENT_SUCCESS emitted → intelligence reports refresh triggered');
      } catch (e) { _warn('PAYMENT_SUCCESS (analytics dispatch) emit error:', e); }

      // Spec event pipeline — dashboard:updated, reports:updated, customer:updated
      try {
        eventBus.emit('dashboard:updated', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, _source: 'counter' });
        console.log('[DASHBOARD UPDATED] dashboard:updated emitted');
      } catch (e) { _warn('dashboard:updated emit error:', e); }

      try {
        eventBus.emit('reports:updated', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, _source: 'counter' });
        console.log('[REPORT UPDATED] reports:updated emitted');
      } catch (e) { _warn('reports:updated emit error:', e); }

      try {
        eventBus.emit('customer:updated', {
          orderId:   ctx.orderId,
          table:     ctx.table,
          total:     ctx.total,
          phone:     ctx.phone     || null,
          name:      ctx.name      || null,
          _source:   'counter',
        });
        console.log('[INTELLIGENCE UPDATED] customer:updated emitted → customer analytics refresh triggered');
      } catch (e) { _warn('customer:updated emit error:', e); }
    }
  }

  // ─── Backend save helper ─────────────────────────────────────────────────
  //
  // 7G.SAVEFIX.1 — Persists the order to the backend API.
  // Called from printAndSave() and kotAndPrint() BEFORE analytics fire.
  // Mirrors the save logic previously inside placeOrder().
  //
  // ctx shape (all fields provided by _buildOrderContext() in counter.js):
  //   orderId, billNumber, table, isTakeaway, name, phone, payment, source,
  //   items (billingItems), orderItems (structured), rawItems, total,
  //   isEdit, waiter, covers, seatSnapshot, notes
  //
  // Returns a Promise that resolves when the save is confirmed or queued.
  // Rejects on hard errors so the calling lifecycle method can surface them.

  function _saveOrderToBackend(ctx) {
    return new Promise(function (resolve, reject) {
      var base = (typeof tfApiBase === 'function') ? tfApiBase()
        : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
            ? 'http://localhost:3000' : window.location.origin);

      var token = (typeof getToken === 'function') ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');

      var headers = {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      };

      console.log('[SAVE MIGRATION] _saveOrderToBackend() — isEdit=' + ctx.isEdit + ' orderId=' + ctx.orderId);

      // ── EDIT path ────────────────────────────────────────────────────────
      if (ctx.isEdit && ctx.orderId) {
        fetch(base + '/api/orders/' + encodeURIComponent(ctx.orderId) + '/fields', {
          method: 'PATCH',
          headers: headers,
          body: JSON.stringify({
            customer:       ctx.name    || '',
            phone:          ctx.phone   || '',
            table:          ctx.table   || '',
            items:          ctx.items   || [],
            orderItems:     ctx.orderItems || ctx.items || [],
            amount:         ctx.total   || 0,
            payment_method: ctx.payment || 'Cash',
          }),
        })
        .then(function (res) {
          if (!res.ok) {
            return res.json().catch(function () { return {}; }).then(function (d) {
              throw new Error(d.message || ('HTTP ' + res.status));
            });
          }
          console.log('[ORDER SAVED] Edit saved — orderId=' + ctx.orderId);
          return res.json().catch(function () { return {}; });
        })
        .then(function (data) { resolve({ ok: true, data: data, queued: false }); })
        .catch(function (err) { reject(err); });
        return;
      }

      // ── NEW ORDER path ────────────────────────────────────────────────────
      // ── Phase 7H.3.B: Duplicate save guard ───────────────────────────────
      // If this orderId is already finalized (in-memory check), skip backend
      // POST entirely — the record already exists. This prevents the
      // "Order ID already exists" backend error on duplicate save attempts.
      if (_isFinalized(ctx.orderId)) {
        console.log('[FINALIZED CHECK] _saveOrderToBackend — orderId=' + ctx.orderId + ' already finalized. Skipping backend POST.');
        resolve({ ok: true, queued: false, skipped: true, reason: 'already_finalized' });
        return;
      }

      // PHASE 29: If ctx.status / ctx.paymentStatus are explicitly set (e.g. Takeaway
      // Settle & Print flow where order is Paid from creation), honour them.
      // Otherwise fall back to legacy 'Pending' / 'Unpaid' defaults.
      var _payloadStatus        = ctx.status        || 'Pending';
      var _payloadPaymentStatus = ctx.paymentStatus || 'Unpaid';

      var payload = {
        order_id:       ctx.orderId,
        customer:       ctx.name    || '',
        phone:          ctx.phone   || '',
        table:          ctx.table   || 'Takeaway',
        items:          ctx.items   || [],
        orderItems:     ctx.orderItems || ctx.items || [],
        amount:         ctx.total   || 0,
        payment_method: ctx.payment || 'Cash',
        paymentStatus:  _payloadPaymentStatus,
        source:         ctx.source  || 'counter',
        status:         _payloadStatus,
        // ── CANONICAL BILLING SNAPSHOT — Phase 37 ──────────────────────────
        // Persisted so dashboard reprint can use saved totals verbatim.
        // Counter is single source of truth; dashboard never recalculates.
        billingSnapshot: {
          baseSubtotal:  typeof ctx.baseSubtotal === 'number'  ? ctx.baseSubtotal  : 0,
          modifierTotal: typeof ctx.modifierTotal === 'number' ? ctx.modifierTotal : 0,
          taxTotal:      typeof ctx.taxTotal === 'number'      ? ctx.taxTotal      : 0,
          discountAmt:   typeof ctx.discountAmt === 'number'   ? ctx.discountAmt   : 0,
          discountType:  ctx.discountType  || '',
          discountValue: typeof ctx.discountValue === 'number' ? ctx.discountValue : 0,
          roundOffDiff:  typeof ctx.roundOffDiff === 'number'  ? ctx.roundOffDiff  : 0,
          roundOffRule:  ctx.roundOffRule  || 'none',
          grandTotal:    typeof ctx.grandTotal === 'number'    ? ctx.grandTotal    : (ctx.total || 0),
          paymentMode:   ctx.payment       || '',
        },
      };
      console.log('[PHASE 29] _saveOrderToBackend — status=' + _payloadStatus + ' paymentStatus=' + _payloadPaymentStatus + ' orderId=' + ctx.orderId);

      // Delegate to TFOfflineQueue if available (handles offline resilience)
      if (typeof TFOfflineQueue !== 'undefined') {
        var result;
        try {
          result = TFOfflineQueue.tryPlaceOrder(payload);
        } catch (e) {
          _warn('_saveOrderToBackend: TFOfflineQueue.tryPlaceOrder threw:', e);
          result = null;
        }
        if (result && typeof result.then === 'function') {
          result
            .then(function (r) {
              if (r && r.queued) {
                _log('[SAVE MIGRATION] Order queued offline — orderId=' + ctx.orderId);
                resolve({ ok: true, queued: true });
              } else if (!r || !r.ok) {
                reject(new Error((r && r.error) || 'Order submission failed'));
              } else {
                console.log('[ORDER SAVED] New order saved — orderId=' + ctx.orderId);
                resolve({ ok: true, queued: false });
              }
            })
            .catch(function (err) { reject(err); });
          return;
        }
      }

      // Direct fetch fallback
      fetch(base + '/api/orders', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
      })
      .then(function (res) {
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (d) {
            // ── Phase 7H.3.B: Handle duplicate orderId gracefully ────────────
            // HTTP 409 Conflict or message containing "already exists" means the
            // order was already saved on a previous attempt. Treat as success so
            // the print + analytics pipeline can continue without crashing.
            var msg = d.message || '';
            if (res.status === 409 || msg.toLowerCase().indexOf('already exists') !== -1) {
              console.log('[ORDER ID FIX] _saveOrderToBackend — duplicate order detected (409/already-exists). Treating as success — orderId=' + ctx.orderId);
              return { _duplicate: true };
            }
            throw new Error(msg || ('HTTP ' + res.status));
          });
        }
        console.log('[ORDER SAVED] New order saved — orderId=' + ctx.orderId);
        return res.json().catch(function () { return {}; });
      })
      .then(function (data) { resolve({ ok: true, data: data, queued: false }); })
      .catch(function (err) { reject(err); });
    });
  }

  // ─── Print helpers ───────────────────────────────────────────────────────

  /**
   * Dispatch a KOT print. Delegates to existing printKOT() in print-helpers.
   * @param {object} ctx  order context
   */
  function _doPrintKOT(ctx) {
    if (typeof PRINT_ENABLED === 'undefined' || !PRINT_ENABLED) {
      _log('KOT print skipped — PRINT_ENABLED is false/undefined');
      return;
    }
    if (typeof printKOT !== 'function') {
      _warn('printKOT() not found — KOT not printed');
      return;
    }
    try {
      printKOT(
        { 'order id': ctx.orderId, 'table number': ctx.table, food: ctx.items },
        null
      );
      _log('KOT printed for order ' + ctx.orderId);
    } catch (e) { _warn('printKOT error:', e); }
  }

  /**
   * Dispatch a bill print. Delegates to generateBill() / printBill() chain.
   * Returns a Promise that resolves when printing is done (or rejects on error).
   * @param {object} ctx      order context
   * @param {Element} [btn]   button element to restore on async completion
   */
  function _doPrintBill(ctx, btn) {
    return new Promise(function (resolve, reject) {
      if (typeof PRINT_ENABLED === 'undefined' || !PRINT_ENABLED) {
        _log('Bill print skipped — PRINT_ENABLED is false/undefined');
        return resolve({ printed: false });
      }

      // ── Phase 7H.3.B: ORDER ID FIX ───────────────────────────────────────
      // orderId  = the permanent ORD-XXXXXXXXXX identifier (never changes)
      // billNumber = the internal session print label (e.g. BILL-XXXXXX)
      // invoiceNumber = the finalized customer-facing number (e.g. BILL-2025-26-0027)
      // These are THREE distinct identities — NEVER merge them.
      console.log('[ORDER ID FIX] _doPrintBill — orderId=' + ctx.orderId + ' billNumber=' + (ctx.billNumber || '(none)') + ' invoiceNumber=' + (ctx.invoiceNumber || '(none)'));

      // [PRINT USING CANONICAL SNAPSHOT] — pass ALL authoritative billing fields from ctx.
      // ctx is built by _buildOrderContext() which reads from window.currentOrder snapshot.
      // Without these fields generateBill() falls back to its own GST recalculation
      // which diverges from the counter UI total.
      var orderForBill = {
        orderId:       ctx.orderId,                                    // permanent Order ID (ORD-...)
        billNumber:    ctx.billNumber    || ctx.orderId,               // session print label
        invoiceNumber: ctx.invoiceNumber || ctx.billNumber || '',      // finalized invoice number
        printLabel:    ctx.printLabel    || '',                        // PRINT #1 / REPRINT #N
        name:          ctx.name    || '',
        phone:         ctx.phone   || '',
        payment:       ctx.payment || 'Cash',
        table:         ctx.table   || 'Takeaway',
        items:         ctx.items   || [],
        // [CANONICAL BILLING SNAPSHOT] — all totals from window.currentOrder via _buildOrderContext
        total:         ctx.grandTotal    || ctx.total    || 0,
        baseSubtotal:  ctx.baseSubtotal  || 0,
        modifierTotal: ctx.modifierTotal || 0,
        taxTotal:      ctx.taxTotal      || 0,
        grandTotal:    ctx.grandTotal    || ctx.total    || 0,
        roundOffDiff:  ctx.roundOffDiff  || 0,
        roundedTotal:  ctx.roundedTotal  || ctx.grandTotal || ctx.total || 0,
        exactTotal:    ctx.exactTotal    || ctx.grandTotal || ctx.total || 0,
        roundOffRule:  ctx.roundOffRule  || 'none',
        // [CHARGES FIX] — carry charges from ctx (_buildOrderContext reads from _takeawayCharges / TSM)
        chargesTotal:  typeof ctx.chargesTotal === 'number' ? ctx.chargesTotal : 0,
        chargesList:   Array.isArray(ctx.chargesList) ? ctx.chargesList : [],
      };

      try {
        if (typeof generateBill === 'function') {
          var result = generateBill(orderForBill, btn || null);
          if (result && typeof result.then === 'function') {
            result
              .then(function () { resolve({ printed: true }); })
              .catch(function (err) {
                _warn('generateBill async error:', err);
                resolve({ printed: false, error: err });
              });
            return;
          }
          // Sync result
          if (result && String(result).trim()) {
            if (typeof printBill === 'function') {
              printBill(result, btn || null, ctx.billNumber || '');
            } else if (global.electronAPI && typeof global.electronAPI.printBill === 'function') {
              global.electronAPI.printBill(result);
            }
            return resolve({ printed: true });
          }
        } else if (typeof generateThermalBill === 'function') {
          var content = generateThermalBill(orderForBill);
          if (content && typeof printBill === 'function') {
            printBill(content, btn || null, ctx.billNumber || '');
            return resolve({ printed: true });
          }
        }
        resolve({ printed: false });
      } catch (e) {
        _warn('_doPrintBill error:', e);
        resolve({ printed: false, error: e });
      }
    });
  }

  // ─── Session helpers ─────────────────────────────────────────────────────

  function _recordSessionBillPrint(ctx) {
    if (ctx.isTakeaway) return;
    if (typeof TableSessionManager === 'undefined') return;
    try {
      TableSessionManager.saveBill(ctx.table, ctx.billNumber);
      _log('Session bill recorded: table=' + ctx.table + ' bill=' + ctx.billNumber);
    } catch (e) { _warn('TableSessionManager.saveBill error:', e); }
  }

  function _setSessionStatus(tableId, status) {
    if (!tableId || tableId === 'Takeaway') return;
    if (typeof TableSessionManager === 'undefined') return;
    // 7G.SAVEFIX.4 — 'saved' is not a valid TableSessionManager status.
    // Map it to 'printed' (bill printed + order saved = same session state).
    var mappedStatus = (status === 'saved') ? 'printed' : status;
    try {
      TableSessionManager.setStatus(tableId, mappedStatus);
    } catch (e) { _warn('TableSessionManager.setStatus error:', e); }
  }

  // ─── 7G.SAVEFIX.4: Table Runtime Reflection ──────────────────────────────
  //
  // Emits the full spec event pipeline after every save/KOT action so that
  // table.js, the dashboard, and all cross-tab listeners reflect the new state
  // instantly without a backend poll or page reload.
  //
  // Spec events: table:updated, table:occupied, table:running, table:completed,
  //              seat:updated, session:updated
  //
  // Called after every _setSessionStatus() to guarantee event order:
  //   _setSessionStatus → TABLE_STATUS_CHANGED (via TableSessionManager)
  //                     → updateTableRuntime   → table:updated + state-specific event
  //
  function _updateTableRuntime(ctx, lifecycleStatus) {
    if (!ctx || !ctx.table || ctx.table === 'Takeaway' || ctx.isTakeaway) return;

    var tableId = ctx.table;
    var payload = {
      tableId:     tableId,
      orderId:     ctx.orderId  || null,
      billNumber:  ctx.billNumber || null,
      total:       ctx.total    || 0,
      status:      lifecycleStatus,
      _source:     'order-lifecycle-engine',
      _ts:         Date.now(),
    };

    console.log('[TABLE REFLECTION] _updateTableRuntime → table=' + tableId + ' status=' + lifecycleStatus);

    // Always emit table:updated (catches all transition types)
    _emit('table:updated', payload);

    // Emit state-specific table event
    if (lifecycleStatus === 'running' || lifecycleStatus === 'kot_sent') {
      _emit('table:running', payload);
      console.log('[LIVE TABLE RUNTIME] table:running emitted — table=' + tableId);
    } else if (lifecycleStatus === 'printed' || lifecycleStatus === 'saved') {
      _emit('table:occupied', payload);
      console.log('[LIVE TABLE RUNTIME] table:occupied emitted — table=' + tableId);
    } else if (lifecycleStatus === 'completed' || lifecycleStatus === 'paid') {
      _emit('table:completed', payload);
      console.log('[LIVE TABLE RUNTIME] table:completed emitted — table=' + tableId);
    }

    // Seat runtime update — emit seat:updated with snapshot if available
    if (ctx.seatSnapshot && Array.isArray(ctx.seatSnapshot) && ctx.seatSnapshot.length) {
      _emit('seat:updated', {
        tableId:      tableId,
        seatSnapshot: ctx.seatSnapshot,
        orderId:      ctx.orderId || null,
        _source:      'order-lifecycle-engine',
      });
      console.log('[SEAT UPDATE] seat:updated emitted — table=' + tableId + ' seats=' + ctx.seatSnapshot.length);
    }

    // Session runtime update
    _emit('session:updated', {
      tableId: tableId,
      orderId: ctx.orderId  || null,
      total:   ctx.total    || 0,
      status:  lifecycleStatus,
      _source: 'order-lifecycle-engine',
    });
    console.log('[SESSION UPDATE] session:updated emitted — table=' + tableId);
  }

  // ─── Order context validator ──────────────────────────────────────────────
  //
  // 7G.SAVEFIX.3 — Validates ctx before KOT / print / save operations.
  // Returns { ok: true } on success, { ok: false, error: string } on failure.
  // Prevents partial saves from corrupt / empty order contexts.
  //
  function _validateCtx(ctx) {
    if (!ctx) {
      return { ok: false, error: 'Order context is missing' };
    }
    if (!ctx.orderId) {
      return { ok: false, error: 'Order context missing orderId' };
    }
    if (!ctx.items || !ctx.items.length) {
      return { ok: false, error: 'Cannot save/print an empty order' };
    }
    if (typeof ctx.total !== 'number' || ctx.total < 0) {
      return { ok: false, error: 'Invalid order total' };
    }
    return { ok: true };
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * createDraft()
   * Called implicitly when items are added to a fresh cart.
   * Resets internal state to 'draft'. Safe to call multiple times.
   */
  function createDraft(orderId) {
    _setState(STATES.DRAFT, orderId || null);
    _emit('order:draft', { orderId: _currentOrderId });
    _log('Draft created');
  }

  /**
   * updateState(newState)
   * Manual state override — used by counter.js session-restore paths.
   * @param {string} newState
   * @param {string} [orderId]
   */
  function updateState(newState, orderId) {
    if (!STATES[newState.toUpperCase().replace(':', '_')]) {
      // Accept raw value if it matches a STATES value
      var valid = Object.values ? Object.values(STATES) : Object.keys(STATES).map(function(k){return STATES[k];});
      if (valid.indexOf(newState) === -1) {
        _warn('updateState: unknown state "' + newState + '" — ignored');
        return false;
      }
    }
    _setState(newState, orderId || null);
    return true;
  }

  /**
   * sendKOT(ctx)
   * KOT-only: dispatches kitchen ticket, sets session status = kot_sent.
   * Does NOT save order to reports / revenue / analytics.
   *
   * @param {object} ctx   order context from counter.js _buildOrderContext()
   */
  function sendKOT(ctx) {
    _log('sendKOT() called', { orderId: ctx.orderId, table: ctx.table });

    _doPrintKOT(ctx);
    _setSessionStatus(ctx.table, 'kot_sent');

    // Mark ActiveCart if available
    if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
      ActiveCart.markStatus('kot_sent');
    }

    _setState(STATES.KOT_SENT, ctx.orderId);
    // 7G.SAVEFIX.4: Emit table:running so table view reflects KOT-active tables
    _updateTableRuntime(ctx, 'kot_sent');
    _emit('order:kot_sent', { orderId: ctx.orderId, table: ctx.table });

    _log('✅ sendKOT complete — state=kot_sent, NO analytics fired');
  }

  /**
   * printOnly(ctx)
   * Print bill ONLY — does NOT save, does NOT update analytics/revenue/reports.
   * Use for "print a working bill" without finalising the sale.
   *
   * ⚠ CRITICAL: This function MUST NOT call _dispatchAnalytics(). Doing so
   * would create phantom revenue entries for orders that may be voided.
   *
   * @param {object} ctx   order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function printOnly(ctx, btn) {
    _log('printOnly() called — NO analytics will fire', { orderId: ctx.orderId });

    _setState(STATES.PRINTED_ONLY, ctx.orderId);

    return _doPrintBill(ctx, btn).then(function (result) {
      // Record session status as 'printed' so table badge updates,
      // but do NOT call _dispatchAnalytics — no reports, no revenue.
      if (!ctx.isTakeaway) {
        _recordSessionBillPrint(ctx);
      }

      // Mark ActiveCart status
      if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
        ActiveCart.markStatus('printed');
      }

      _emit('order:printed_only', { orderId: ctx.orderId, table: ctx.table, billNumber: ctx.billNumber });

      _log('✅ printOnly complete — state=printed_only, analytics SKIPPED ⚠');
      return result;
    }).catch(function (err) {
      _warn('printOnly error:', err);
      throw err;
    });
  }

  /**
   * saveOrder(ctx)
   * Save order to reports / revenue / analytics WITHOUT printing.
   * Useful for billing-only shops where no physical printer is attached.
   *
   * @param {object} ctx   order context
   */
  function saveOrder(ctx) {
    _log('saveOrder() called', { orderId: ctx.orderId, table: ctx.table });

    // ── Phase 7H.5 FIX: Create invoice for save-without-print path ──────────
    if (typeof InvoiceLifecycleManager !== 'undefined' && typeof InvoiceLifecycleManager.createInvoice === 'function') {
      try {
        var _invRec = InvoiceLifecycleManager.createInvoice({
          orderId:     ctx.orderId,
          table:       ctx.table       || '',
          total:       ctx.total       || 0,
          cashier:     ctx.cashier     || '',
          orderType:   ctx.isTakeaway  ? 'takeaway' : 'dine-in',
          paymentMode: ctx.payment     || '',
          customerName: ctx.name       || '',
          mobileNumber: ctx.phone      || '',
        });
        if (_invRec && _invRec.invoiceNumber) {
          ctx.invoiceNumber = _invRec.invoiceNumber;
          console.log('[INVOICE ENGINE] saveOrder — invoice created:', _invRec.invoiceNumber);
        }
      } catch (_e) { _warn('saveOrder — createInvoice error (non-fatal):', _e); }
    }

    _setSessionStatus(ctx.table, 'saved');

    if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
      ActiveCart.markStatus('kot_sent'); // best approximation for saved-without-print
    }

    _setState(STATES.SAVED, ctx.orderId);
    console.log('[TABLE UPDATED] saveOrder → order state=saved');

    // 7G.SAVEFIX.4: Emit full table runtime reflection events
    _updateTableRuntime(ctx, 'printed');

    // ✓ Analytics fires for saved state
    _dispatchAnalytics(ctx);
    _emit('order:saved', { orderId: ctx.orderId, table: ctx.table, total: ctx.total });
    console.log('[ORDER SAVED] saveOrder complete — dashboard/intelligence/reports will refresh via event pipeline');

    _log('✅ saveOrder complete — state=saved, analytics fired');
  }

  /**
   * printAndSave(ctx, btn)
   * PRINT BILL + SAVE ORDER — the primary "finalise sale" action.
   * Prints bill AND fires full analytics pipeline.
   *
   * Flow:
   *   1. Print bill (generateBill / printBill)
   *   2. Record session bill print → status = 'printed'
   *   3. Set state = saved
   *   4. _dispatchAnalytics() → ORDER_CREATED + AnalyticsHooks + CartAnalyticsHooks
   *   5. emit order:saved
   *
   * @param {object} ctx   order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function printAndSave(ctx, btn) {
    _log('printAndSave() called', { orderId: ctx.orderId, table: ctx.table });
    console.log('[SAVE MIGRATION] printAndSave() → _saveOrderToBackend + print + analytics');

    // ── Phase 7H.3.B: Finalization guard ─────────────────────────────────────
    // If this orderId was already finalized, block re-save completely.
    // Counter staff must use Dashboard for any reprints.
    if (_isFinalized(ctx.orderId)) {
      var _existingInvNum = _finalizedOrderIds[ctx.orderId] && _finalizedOrderIds[ctx.orderId].invoiceNumber;
      console.log('[FINALIZED CHECK] printAndSave — orderId=' + ctx.orderId + ' already finalized | invoice=' + _existingInvNum);
      console.log('[COUNTER REPRINT BLOCKED] printAndSave — duplicate save blocked for orderId=' + ctx.orderId);
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print & Save'; }
      if (typeof showToast === 'function') {
        showToast('Invoice already finalized. Please use dashboard for reprint.', 'warning');
      }
      return Promise.resolve({ blocked: true, reason: 'already_finalized', orderId: ctx.orderId });
    }

    // 7G.SAVEFIX.1: Save to backend FIRST, then print, then analytics.
    // Saving first ensures the record exists even if print fails mid-way.
    return _saveOrderToBackend(ctx)
      .then(function (saveResult) {
        console.log('[ORDER SAVED] printAndSave backend save complete', saveResult);

        // ── Phase 7H.5 FIX: Create finalized invoice AFTER backend save ────
        // InvoiceLifecycleManager.createInvoice() assigns the permanent
        // invoice number (Layer 2) and emits invoice:created → InvoiceLedgerManager.
        // Must run BEFORE _doPrintBill() so the bill prints the correct number.
        if (typeof InvoiceLifecycleManager !== 'undefined' && typeof InvoiceLifecycleManager.createInvoice === 'function') {
          try {
            // Check if invoice already exists for this orderId BEFORE calling createInvoice
            // createInvoice() is idempotent — returns existing record if orderId already has one.
            // We need to know if it was pre-existing so we can call recordReprint() instead
            // of treating it as PRINT #1.
            var _existingInv = InvoiceLifecycleManager.findByOrderId(ctx.orderId);
            var _invRecord = InvoiceLifecycleManager.createInvoice({
              orderId:     ctx.orderId,
              table:       ctx.table       || '',
              total:       ctx.total       || 0,
              cashier:     ctx.cashier     || '',
              orderType:   ctx.isTakeaway  ? 'takeaway' : 'dine-in',
              paymentMode: ctx.payment     || '',
              customerName: ctx.name       || '',
              mobileNumber: ctx.phone      || '',
            });
            if (_invRecord && _invRecord.invoiceNumber) {
              ctx.invoiceNumber = _invRecord.invoiceNumber;

              if (_existingInv && _existingInv.invoiceNumber) {
                // ── 7H.3.A FIX: existing invoice — this is a REPRINT, not first print ──
                // Increment the print count and get the new label.
                var _cashierName = ctx.cashier || (typeof currentUserName !== 'undefined' ? currentUserName : '') || '';
                var _reprintedRecord = InvoiceLifecycleManager.recordReprint(_invRecord.invoiceNumber, _cashierName);
                ctx.printLabel = (_reprintedRecord && _reprintedRecord.printLabel) || ('REPRINT #' + ((_invRecord.printCount || 1) + 1));
                console.log('[INVOICE ENGINE] printAndSave — REPRINT detected for existing invoice:', _invRecord.invoiceNumber, '| printLabel:', ctx.printLabel, '| orderId:', ctx.orderId);
              } else {
                // Genuinely new invoice — PRINT #1
                ctx.printLabel = _invRecord.printLabel || 'PRINT #1';
                console.log('[INVOICE ENGINE] printAndSave — NEW invoice created:', _invRecord.invoiceNumber, '| orderId:', ctx.orderId);
              }
            }
          } catch (_invErr) {
            _warn('printAndSave — InvoiceLifecycleManager.createInvoice() error (non-fatal):', _invErr);
          }
        } else {
          _warn('printAndSave — InvoiceLifecycleManager not available; invoice number not assigned.');
        }

        return _doPrintBill(ctx, btn);
      })
      .then(function (result) {
        _recordSessionBillPrint(ctx);

        if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
          ActiveCart.markStatus('printed');
        }

        _setState(STATES.SAVED, ctx.orderId);
        console.log('[TABLE UPDATED] printAndSave → order state=saved, table/session reflected');

        // ── Phase 7H.3.B: Mark this orderId as finalized ─────────────────────
        // From this point on, counter will be blocked from re-saving this order.
        // All future reprints must go through Dashboard/Admin panel.
        _markFinalized(ctx.orderId, ctx.invoiceNumber || '');
        console.log('[INVOICE FINALIZED] orderId=' + ctx.orderId + ' | invoice=' + (ctx.invoiceNumber || '(none)') + ' | printLabel=' + (ctx.printLabel || 'PRINT #1'));

        // 7G.SAVEFIX.4: Emit full table runtime reflection events
        _updateTableRuntime(ctx, 'printed');

        // ✓ Full analytics + event pipeline fires for saved state
        // _dispatchAnalytics emits: ORDER_CREATED, PAYMENT_SUCCESS, dashboard:updated,
        //   reports:updated, customer:updated — covers all downstream consumers.
        _dispatchAnalytics(ctx);
        _emit('order:saved', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, billNumber: ctx.billNumber });
        _emit('bill:saved', { orderId: ctx.orderId, invoiceNumber: ctx.invoiceNumber || '', table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });
        _emit('bill:printed', { orderId: ctx.orderId, table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });

        // ── FIX D (Takeaway Ledger Paid Sync) ──────────────────────────────
        // Problem: PaymentLifecycleEngine.settle() runs BEFORE printAndSave(), so
        // at settle time the invoice doesn't exist yet → ledger entry not found →
        // paymentStatus stays PENDING forever.
        // Fix: at this point invoice:created has already fired (createInvoice above)
        // and the ledger entry exists. If ctx.status is Paid (takeaway settle flow),
        // directly patch the ledger entry + re-emit payment:success with invoiceNumber.
        if ((ctx.paymentStatus === 'Paid' || ctx.status === 'Paid') && ctx.invoiceNumber) {
          try {
            if (typeof InvoiceLedgerManager !== 'undefined') {
              var _fixDentry = InvoiceLedgerManager.findByInvoiceNo(ctx.invoiceNumber);
              if (_fixDentry && _fixDentry.paymentStatus !== 'paid') {
                _fixDentry.paymentStatus  = 'paid';
                _fixDentry.invoiceStatus  = 'paid';
                _fixDentry.paidAmount     = ctx.total || _fixDentry.amount || 0;
                _fixDentry.pendingAmount  = 0;
                _fixDentry.settledAt      = Date.now();
                _fixDentry.paymentMode    = ctx.payment || _fixDentry.paymentMode || 'cash';
                _fixDentry._updatedAt     = Date.now();
                console.log('[FIX D] Ledger entry patched to PAID — invoice=' + ctx.invoiceNumber + ' orderId=' + ctx.orderId);
              }
            }
            if (typeof eventBus !== 'undefined') {
              eventBus.emit('payment:success', {
                invoiceNumber : ctx.invoiceNumber,
                orderId       : ctx.orderId,
                paymentStatus : 'paid',
                payments      : ctx.payments || [{ method: ctx.payment || 'cash', amount: ctx.total || 0 }],
                amount        : ctx.total || 0,
                paidAmount    : ctx.total || 0,
                pendingAmount : 0,
                totalAmount   : ctx.total || 0,
                ts            : Date.now(),
                _source       : 'ole:printAndSave:fixD',
              });
              console.log('[FIX D] payment:success re-emitted with invoiceNumber=' + ctx.invoiceNumber);
            }
          } catch (_fixDerr) {
            console.warn('[FIX D] Ledger paid sync error (non-critical):', _fixDerr);
          }
        }
        // ── END FIX D ──────────────────────────────────────────────────────
        console.log('[DASHBOARD UPDATED] printAndSave → ORDER_CREATED + PAYMENT_SUCCESS emitted → dashboard/intelligence sync triggered');
        console.log('[PRINT & SAVE] ✅ Complete — saved + printed + all downstream notified | invoice:', ctx.invoiceNumber || '(none)');

        _log('✅ printAndSave complete — state=saved, analytics fired');
        return result;
      })
      .catch(function (err) {
        _warn('printAndSave error:', err);
        throw err;
      });
  }

  /**
   * kotAndPrint(ctx, btn)
   * KOT + PRINT BILL + SAVE ORDER — full dine-in flow.
   *
   * Flow:
   *   1. Print KOT
   *   2. Set session status = kot_sent
   *   3. Print bill
   *   4. Record session bill → status = 'printed'
   *   5. Set state = saved
   *   6. _dispatchAnalytics()
   *   7. emit order:kot_sent then order:saved
   *
   * @param {object} ctx   order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function kotAndPrint(ctx, btn) {
    _log('kotAndPrint() called', { orderId: ctx.orderId, table: ctx.table });
    console.log('[KOT & PRINT] kotAndPrint() start — orderId=' + (ctx && ctx.orderId) + ' table=' + (ctx && ctx.table));

    // ── Phase 7H.3.B: Finalization guard ─────────────────────────────────────
    // If this orderId was already finalized, block re-save completely.
    if (_isFinalized(ctx.orderId)) {
      var _existingInvNum = _finalizedOrderIds[ctx.orderId] && _finalizedOrderIds[ctx.orderId].invoiceNumber;
      console.log('[FINALIZED CHECK] kotAndPrint — orderId=' + ctx.orderId + ' already finalized | invoice=' + _existingInvNum);
      console.log('[COUNTER REPRINT BLOCKED] kotAndPrint — duplicate save blocked for orderId=' + ctx.orderId);
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🖨️</span> KOT & Print'; }
      if (typeof showToast === 'function') {
        showToast('Invoice already finalized. Please use dashboard for reprint.', 'warning');
      }
      return Promise.resolve({ blocked: true, reason: 'already_finalized', orderId: ctx.orderId });
    }

    // 7G.SAVEFIX.3 — Validate order context before doing anything.
    // Prevents partial saves or KOTs from corrupt/empty order contexts.
    var validation = _validateCtx(ctx);
    if (!validation.ok) {
      _warn('kotAndPrint() validation failed: ' + validation.error);
      return Promise.reject(new Error(validation.error));
    }

    console.log('[SAVE MIGRATION] kotAndPrint() → _saveOrderToBackend + KOT status + print + analytics');

    // KOT print skipped — KOTRuntime (Phase 7G.3) already dispatched it before calling kotAndPrint().
    // Emit kot:created here to complete the spec event pipeline.
    _setSessionStatus(ctx.table, 'kot_sent');
    _emit('kot:created', { orderId: ctx.orderId, table: ctx.table });
    _emit('order:kot_sent', { orderId: ctx.orderId, table: ctx.table });
    console.log('[KOT CREATED] kot:created emitted — orderId=' + ctx.orderId + ' table=' + ctx.table);

    // 7G.SAVEFIX.1: Save to backend FIRST, then print bill, then analytics.
    return _saveOrderToBackend(ctx)
      .then(function (saveResult) {
        console.log('[ORDER SAVED] kotAndPrint backend save complete', saveResult);

        // ── Phase 7H.5 FIX: Create finalized invoice AFTER backend save ────
        // Same logic as printAndSave — invoice number must exist before bill prints.
        if (typeof InvoiceLifecycleManager !== 'undefined' && typeof InvoiceLifecycleManager.createInvoice === 'function') {
          try {
            var _invRecord = InvoiceLifecycleManager.createInvoice({
              orderId:     ctx.orderId,
              table:       ctx.table       || '',
              total:       ctx.total       || 0,
              cashier:     ctx.cashier     || '',
              orderType:   ctx.isTakeaway  ? 'takeaway' : 'dine-in',
              paymentMode: ctx.payment     || '',
              customerName: ctx.name       || '',
              mobileNumber: ctx.phone      || '',
            });
            if (_invRecord && _invRecord.invoiceNumber) {
              ctx.invoiceNumber = _invRecord.invoiceNumber;
              ctx.printLabel    = _invRecord.printLabel || 'PRINT #1';
              console.log('[INVOICE ENGINE] kotAndPrint — invoice created:', _invRecord.invoiceNumber, '| orderId:', ctx.orderId);
            }
          } catch (_invErr) {
            _warn('kotAndPrint — InvoiceLifecycleManager.createInvoice() error (non-fatal):', _invErr);
          }
        } else {
          _warn('kotAndPrint — InvoiceLifecycleManager not available; invoice number not assigned.');
        }

        return _doPrintBill(ctx, btn);
      })
      .then(function (result) {
        _recordSessionBillPrint(ctx);

        if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
          ActiveCart.markStatus('printed');
        }

        _setState(STATES.SAVED, ctx.orderId);
        console.log('[TABLE UPDATED] kotAndPrint → order state=saved, table/session reflected');

        // ── Phase 7H.3.B: Mark this orderId as finalized ─────────────────────
        _markFinalized(ctx.orderId, ctx.invoiceNumber || '');
        console.log('[INVOICE FINALIZED] kotAndPrint — orderId=' + ctx.orderId + ' | invoice=' + (ctx.invoiceNumber || '(none)') + ' | printLabel=' + (ctx.printLabel || 'PRINT #1'));

        // 7G.SAVEFIX.4: Emit full table runtime reflection events
        _updateTableRuntime(ctx, 'printed');

        // ✓ Full analytics fires for saved state.
        // _dispatchAnalytics emits: ORDER_CREATED, PAYMENT_SUCCESS, dashboard:updated,
        //   reports:updated, customer:updated — covers all downstream consumers.
        _dispatchAnalytics(ctx);

        _emit('order:saved', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, billNumber: ctx.billNumber });
        _emit('bill:saved', { orderId: ctx.orderId, invoiceNumber: ctx.invoiceNumber || '', table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });
        _emit('bill:printed', { orderId: ctx.orderId, table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });
        console.log('[DASHBOARD UPDATED] kotAndPrint → ORDER_CREATED + PAYMENT_SUCCESS emitted → dashboard/intelligence sync triggered');
        console.log('[REPORT UPDATED] kotAndPrint → reports:updated emitted via _dispatchAnalytics');
        console.log('[KOT & PRINT] ✅ Complete — KOT sent + saved + printed + all downstream notified | invoice:', ctx.invoiceNumber || '(none)');

        _log('✅ kotAndPrint complete — state=saved, analytics fired');
        return result;
      })
      .catch(function (err) {
        _warn('kotAndPrint error:', err);
        throw err;
      });
  }

  /**
   * completeOrder(ctx)
   * Advance state to 'completed' after payment settlement.
   * Called from confirmSettlement() after payment is saved.
   *
   * @param {object} ctx   { orderId, table, total, payments }
   */
  function completeOrder(ctx) {
    _log('completeOrder() called', { orderId: ctx.orderId, table: ctx.table });

    _setSessionStatus(ctx.table, 'paid');

    if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
      ActiveCart.markStatus('settled');
    }

    _setState(STATES.COMPLETED, ctx.orderId);

    // 7G.SAVEFIX.4: Emit full table runtime reflection for completion
    _updateTableRuntime(ctx, 'completed');

    if (typeof eventBus !== 'undefined') {
      try {
        eventBus.emit('PAYMENT_SUCCESS', {
          orderId:  ctx.orderId,
          table:    ctx.table,
          total:    ctx.total,
          payments: ctx.payments || [],
          _source:  'counter',
        });
      } catch (e) { _warn('PAYMENT_SUCCESS emit error:', e); }
    }

    _emit('order:completed', { orderId: ctx.orderId, table: ctx.table, total: ctx.total });
    _log('✅ completeOrder — state=completed');
  }

  /**
   * cancelOrder(ctx)
   * Mark order as cancelled/void. Does NOT affect reports or revenue.
   * @param {object} ctx   { orderId, table, reason }
   */
  function cancelOrder(ctx) {
    _log('cancelOrder() called', { orderId: ctx.orderId, reason: ctx.reason });

    _setSessionStatus(ctx.table, 'voided');

    _setState(STATES.CANCELLED, ctx.orderId);

    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit('ORDER_CANCELLED', { orderId: ctx.orderId, table: ctx.table, _source: 'counter' }); } catch (e) {}
    }

    _emit('order:cancelled', { orderId: ctx.orderId, table: ctx.table, reason: ctx.reason || '' });
    _log('✅ cancelOrder — state=cancelled');
  }

  /**
   * clearDraft()
   * Safe cart reset — removes temporary draft, emits cancellation if needed.
   * Does NOT affect analytics (no sale occurred).
   * @param {object} [ctx]   optional { orderId, table }
   */
  function clearDraft(ctx) {
    var orderId = (ctx && ctx.orderId) || _currentOrderId;
    _log('clearDraft() called' + (orderId ? ' [' + orderId + ']' : ''));

    // Only emit cancelled if an actual draft/kot_sent was in progress
    if (_currentState === STATES.DRAFT || _currentState === STATES.KOT_SENT) {
      _emit('order:cancelled', { orderId: orderId, table: (ctx && ctx.table) || null, reason: 'clear' });
    }

    // Full state reset
    _currentState   = STATES.DRAFT;
    _currentOrderId = null;
    _stateHistory   = [];

    _log('✅ clearDraft complete — envelope reset to draft');
  }

  // ─── Query helpers ────────────────────────────────────────────────────────

  /** @returns {string} current lifecycle state */
  function getState() { return _currentState; }

  /** @returns {string|null} current order ID */
  function getOrderId() { return _currentOrderId; }

  /**
   * shouldFireAnalytics()
   * Returns true if the current state warrants analytics/revenue updates.
   * Counter.js can call this as a guard before any manual analytics dispatch.
   * @returns {boolean}
   */
  function shouldFireAnalytics() {
    return ANALYTICS_STATES.indexOf(_currentState) !== -1;
  }

  // ─── Future-ready stubs ───────────────────────────────────────────────────
  // These are intentionally no-ops in Phase 7G.1.
  // Phase 7G.2 (offline/autosave/cloud) will implement them.

  /** Restore a draft from crash-recovery storage (Phase 7G.2) */
  function restoreDraft(snapshot) {
    _log('[STUB] restoreDraft — not yet implemented (Phase 7G.2)');
    return false;
  }

  /** Persist draft to offline queue (Phase 7G.2) */
  function _offlineQueue(ctx) {
    // Stub — Phase 7G.2
  }

  /** Autosave draft (Phase 7G.2) */
  function _autosaveDraft(ctx) {
    // Stub — Phase 7G.2
  }

  // ─── Diagnostics ─────────────────────────────────────────────────────────

  /**
   * status()
   * Returns current engine state for debugging.
   * @returns {{ state: string, orderId: string|null, history: Array }}
   */
  function status() {
    return {
      state:   _currentState,
      orderId: _currentOrderId,
      history: _stateHistory.slice(),
      analyticsWillFire: shouldFireAnalytics(),
    };
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.OrderLifecycleEngine = {
    // State constants (readonly reference)
    STATES: STATES,

    // Core lifecycle methods
    createDraft:    createDraft,
    updateState:    updateState,
    saveOrder:      saveOrder,
    printOnly:      printOnly,
    printAndSave:   printAndSave,
    sendKOT:        sendKOT,
    kotAndPrint:    kotAndPrint,
    completeOrder:  completeOrder,
    cancelOrder:    cancelOrder,
    clearDraft:     clearDraft,

    // 7G.SAVEFIX.3 — Order context validation (usable by counter.js before calling lifecycle methods)
    validateOrder:  _validateCtx,

    // Phase 7H.3.B — Finalization authority
    isFinalized:    isFinalized,

    // Queries
    getState:             getState,
    getOrderId:           getOrderId,
    shouldFireAnalytics:  shouldFireAnalytics,

    // Future stubs
    restoreDraft: restoreDraft,

    // Diagnostics
    status: status,
  };

  _log('✅ OrderLifecycleEngine loaded — Phase 7H.3.B | States: ' + Object.values
    ? Object.keys(STATES).map(function(k){return STATES[k];}).join(', ')
    : ''
  );

}(window));