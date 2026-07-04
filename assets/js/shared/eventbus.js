// ═══════════════════════════════════════════════════════════════════════════
//  shared/eventbus.js — TableFlow Centralized Local Event Bus
//  Phase 6D.1 — BroadcastChannel + EventBus Realtime Sync
//  (Previously Phase 6C.1 — Frontend Foundation)
//
//  Architecture:
//    UI Action → eventBus.emit() → registered listeners → notify / sound / log
//                                ↓
//                        BroadcastSync bridge (broadcast-sync.js)
//                                ↓
//                   BroadcastChannel → other tabs/windows
//                                ↓
//                        eventBus.emit() in each receiving tab
//                                ↓
//                           UI updates instantly
//
//  Features:
//    • eventBus.emit(event, payload?)      — fire a named event
//    • eventBus.on(event, handler)         — subscribe to an event
//    • eventBus.off(event, handler)        — unsubscribe a specific handler
//    • eventBus.once(event, handler)       — subscribe for one fire only
//    • eventBus.clear(event?)              — remove all listeners (optionally for one event)
//    • eventBus.registeredEvents()         — list active event names (debugging)
//    • eventBus.listenerCount(event?)      — count listeners (Phase 6D.1 diagnostic)
//
//  Design rules:
//    • Zero UI, zero DOM manipulation — pure event routing
//    • No external dependencies
//    • Never throws synchronously — bad listeners are caught + logged
//    • All events logged with [EventBus] prefix for traceability
//    • Phase 6D.1: broadcast-sync.js intercepts eventBus.emit() automatically —
//      NO changes required to calling code anywhere in dashboard / kitchen /
//      intelligence. The bridge is entirely in broadcast-sync.js.
//    • Future Socket.IO bridge: attach socket.on() calls inside eventBus.on()
//      without touching any calling code
//
//  Canonical event names (defined as TF_EVENTS constants):
//    ORDER_CREATED, ORDER_UPDATED, ORDER_PREPARED, ORDER_CANCELLED
//    PAYMENT_SUCCESS, PAYMENT_FAILURE
//    PRINTER_ERROR, PRINTER_SUCCESS
//    SYNC_SUCCESS, SYNC_FAILURE, SYNC_OFFLINE
//    CONFIG_UPDATED, SESSION_EXPIRED
//    KDS_NEW_ORDER, KDS_ORDER_LATE
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Canonical Event Name Registry ───────────────────────────────────────
  // Reference these constants instead of raw strings to avoid typos.
  var TF_EVENTS = {
    // Order lifecycle
    ORDER_CREATED:    'ORDER_CREATED',
    ORDER_UPDATED:    'ORDER_UPDATED',
    ORDER_PREPARED:   'ORDER_PREPARED',
    ORDER_CANCELLED:  'ORDER_CANCELLED',

    // Payment (legacy — keep for backward compatibility)
    PAYMENT_SUCCESS:  'PAYMENT_SUCCESS',
    PAYMENT_FAILURE:  'PAYMENT_FAILURE',

    // Phase 7H.10 — Unified Payment Lifecycle Engine
    // Emitted by PaymentLifecycleEngine (payment-lifecycle-engine.js).
    // ⚠ These events carry a full paymentLifecycle object in every payload.
    //
    //   payment:initiated   → settlement popup confirmed; legs registered
    //                          payload: { invoiceNumber, orderId, totalAmount, payments[], settledBy }
    //   payment:partial     → partial payment accepted; remainder outstanding
    //                          payload: { invoiceNumber, orderId, paidAmount, pendingAmount, totalAmount, payments[] }
    //   payment:success     → FULL settlement confirmed (supersedes legacy PAYMENT_SUCCESS)
    //                          payload: { invoiceNumber, orderId, paymentLifecycle, paidAmount, payments[], settledBy }
    //                          NOTE: legacy PAYMENT_SUCCESS is ALSO emitted for backward compat
    //   payment:failed      → settlement attempt rejected / API error (invoice stays UNPAID; retry permitted)
    //                          payload: { invoiceNumber, orderId, reason, amount }
    //   payment:refunded    → previously paid invoice refunded
    //                          payload: { invoiceNumber, orderId, amount, reason, refundedBy }
    //   payment:cancelled   → invoice/order cancelled before full payment
    //                          payload: { invoiceNumber, orderId, reason, cancelledBy }
    //   PAYMENT_PARTIAL     → legacy; emitted by TableSessionManager.savePayment() on partial leg
    //                          payload: { tableId, paidAmount, remaining }
    //
    // Consumers:
    //   dashboard.js           — payment badge, revenue stats, drawer refresh
    //   invoice-ledger-ui.js   — ledger row status, payment timeline drawer
    //   invoice-ledger-manager.js — ledger entry paymentStatus + history
    //   order-invoice-link-engine.js — INVOICE_PAYMENT_SYNCED downstream event
    //   analytics / revenue engine — ONLY fire on payment:success (never partial/pending)
    //
    // CRITICAL RULES:
    //   Revenue MUST only update on payment:success — never on payment:partial/initiated.
    //   Duplicate payment:success for same invoice is blocked by _revenueEmitted guard.
    //   payment:failed does NOT lock the invoice — retry is always permitted.
    PAYMENT_INITIATED:   'payment:initiated',
    PAYMENT_PARTIAL_EV:  'payment:partial',
    PAYMENT_SUCCESS_EV:  'payment:success',
    PAYMENT_FAILED_EV:   'payment:failed',
    PAYMENT_REFUNDED:    'payment:refunded',
    PAYMENT_CANCELLED:   'payment:cancelled',
    PAYMENT_PARTIAL:     'PAYMENT_PARTIAL',   // legacy TableSessionManager event

    // Printer
    PRINTER_ERROR:    'PRINTER_ERROR',
    PRINTER_SUCCESS:  'PRINTER_SUCCESS',

    // Sync / connectivity
    SYNC_SUCCESS:     'SYNC_SUCCESS',
    SYNC_FAILURE:     'SYNC_FAILURE',
    SYNC_OFFLINE:     'SYNC_OFFLINE',

    // Config / session
    CONFIG_UPDATED:   'CONFIG_UPDATED',
    SESSION_EXPIRED:  'SESSION_EXPIRED',

    // Kitchen Display System
    KDS_NEW_ORDER:             'KDS_NEW_ORDER',
    KDS_ORDER_LATE:            'KDS_ORDER_LATE',
    // Phase 7E.5.1 — Kitchen ↔ Table ↔ Counter realtime sync
    KITCHEN_STATUS_UPDATED:    'KITCHEN_STATUS_UPDATED',

    // Phase 7E.5.3 — Kitchen Action Push Notifications
    // Emitted by kitchen.js when chef marks an order Preparing / Prepared / late.
    // Consumed by counter.js (toast) and table.js (badge/state).
    KITCHEN_PREPARING:    'KITCHEN_PREPARING',    // chef started cooking
    KITCHEN_READY:        'KITCHEN_READY',         // order ready for service
    KITCHEN_DELAY_ALERT:  'KITCHEN_DELAY_ALERT',   // order overdue at station

    // Phase 7E.6.4 — Discount Permissions
    DISCOUNT_APPROVED:      'DISCOUNT_APPROVED',
    DISCOUNT_OVERRIDE_USED: 'DISCOUNT_OVERRIDE_USED',

    // Phase 7F.DISCOUNT.INTEL.2 — Discount Intelligence Operations Feed
    DISCOUNT_BLOCKED:          'DISCOUNT_BLOCKED',           // unauthorized attempt
    DISCOUNT_INTEL_UPDATE:     'DISCOUNT_INTEL_UPDATE',      // single new feed event → prepend
    DISCOUNT_INTEL_HYDRATED:   'DISCOUNT_INTEL_HYDRATED',    // localStorage hydration complete → re-render

    // Phase 7G.1 — Order Lifecycle Engine events
    ORDER_DRAFT:          'order:draft',           // cart created / reset to draft
    ORDER_KOT_SENT:       'order:kot_sent',         // KOT dispatched to kitchen
    ORDER_PRINTED_ONLY:   'order:printed_only',     // bill printed, NOT saved (⚠ no analytics)
    ORDER_SAVED:          'order:saved',            // order saved + bill printed → analytics fire
    ORDER_COMPLETED:      'order:completed',        // payment settled
    ORDER_CANCELLED:      'order:cancelled',        // voided / cleared

    // Phase 7G.2 — Draft & Autosave System events
    // These are LOCAL-ONLY events — never affect reports, analytics, or revenue.
    DRAFT_CREATED:        'draft:created',          // new draft started (first item added or session opened)
    DRAFT_UPDATED:        'draft:updated',          // draft autosaved after cart mutation
    DRAFT_RESTORED:       'draft:restored',         // draft recovered after refresh / crash
    DRAFT_CLEARED:        'draft:cleared',          // draft safely removed (order finalized or user cleared)
    DRAFT_ABANDONED:      'draft:abandoned',        // stale draft detected and pruned

    // Phase 7G.3 — KOT Pipeline events
    // Emitted by KOTRuntime (kot-runtime.js). LOCAL-ONLY — never affect revenue.
    KOT_CREATED:          'kot:created',            // payload assembled, pre-print
    KOT_PRINTED:          'kot:printed',            // successfully dispatched to printer / kitchen
    KOT_REPRINTED:        'kot:reprinted',          // reprintKOT() completed
    KOT_FAILED:           'kot:failed',             // print or validation error
    KOT_RESTORED:         'kot:restored',           // KOT state recovered after refresh / reconnect

    // Phase 7G.4 — Print Runtime events
    // Emitted by ThermalPrintRuntime (thermal-print-runtime.js).
    //
    // CRITICAL RULES:
    //   bill:printed  → PRINT ONLY flow  ⚠ NEVER triggers analytics/revenue
    //   bill:saved    → PRINT & SAVE / KOT & PRINT  ✓ analytics already fired by OrderLifecycleEngine
    //   bill:reprinted→ reprintBill()    ⚠ NEVER triggers analytics/revenue/state change
    //   bill:failed   → any print error — payload includes { flow, error, billNumber }
    //   bill:restored → printed session recovered after refresh/crash/Electron restart
    //
    // Consumers:
    //   counter.js  — updates topnav badge, bill-status-banner, settleBtn visibility
    //   table.js    — updates table badge (printed / saved state)
    //   dashboard.js— refreshes order list (bill:saved only)
    BILL_PRINTED:   'bill:printed',     // bill printed, NOT saved — ⚠ no analytics
    BILL_SAVED:     'bill:saved',       // bill printed + order saved  ✓ analytics fired
    BILL_REPRINTED: 'bill:reprinted',   // bill reprinted — ⚠ no analytics, no state change
    BILL_FAILED:    'bill:failed',      // print error (any flow)
    BILL_RESTORED:  'bill:restored',    // printed session recovered (refresh / reconnect)

    // Phase 7H.3 — Print Sequence & Reprint Tracking (PrintSequenceManager)
    // Emitted by PrintSequenceManager on every print / reprint action.
    // ⚠ These events NEVER affect revenue, reports, analytics, or intelligence.
    //
    //   invoice:printed            → first print of a finalized invoice (Layer 3 = PRINT #1)
    //   invoice:reprinted          → reprint recorded — NO new invoice, NO revenue impact
    //   invoice:print_count_updated→ any print action incremented the counter (audit hook)
    //   invoice:audit_updated      → full audit entry written (cashier, device, timestamp)
    //   invoice:reprint_flagged    → printCount exceeded REPRINT_ALERT_THRESHOLD (fraud signal)
    //
    //   Consumers:
    //   dashboard.js — invoice ledger refresh
    //   intelligence.js — owner fraud control panel (future)
    //   broadcast-sync.js — cross-tab reprint notification
    INVOICE_PRINTED:             'invoice:printed',
    INVOICE_REPRINTED:           'invoice:reprinted',
    INVOICE_PRINT_COUNT_UPDATED: 'invoice:print_count_updated',
    INVOICE_AUDIT_UPDATED:       'invoice:audit_updated',
    INVOICE_REPRINT_FLAGGED:     'invoice:reprint_flagged',

    // Phase 7B.BILLING.4 — Live Billing Runtime Connection events
    // Emitted by BillingConfigManager when billing settings change.
    // Consumed by counter.js, print-helpers.js, invoice runtime, KOT runtime.
    //
    //   billing:runtime_connected   → BillingConfigManager connected all live POS systems on init
    //   billing:runtime_updated     → any billing setting changed — full config in payload
    //   billing:gst_runtime_updated → GST-specific change — { gstPercent, cgst, sgst, taxMode, gstEnabled }
    //   billing:print_runtime_updated  → print-affecting fields changed — { invoicePrefix, footerMsg, showGST, showFssai, showPhone }
    //   billing:invoice_runtime_updated → invoice numbering / prefix changed — { invoicePrefix, kotPrefix, orderPrefix, invoiceStart }
    BILLING_RUNTIME_CONNECTED:        'billing:runtime_connected',
    BILLING_RUNTIME_UPDATED:          'billing:runtime_updated',
    BILLING_GST_RUNTIME_UPDATED:      'billing:gst_runtime_updated',
    BILLING_PRINT_RUNTIME_UPDATED:    'billing:print_runtime_updated',
    BILLING_INVOICE_RUNTIME_UPDATED:  'billing:invoice_runtime_updated',

    // Phase 7B.BILLING.7 — Enterprise Print Engine events
    // Emitted by ThermalPrintRuntime and print-helpers.js throughout the print lifecycle.
    //
    //   print:started   → dispatched as soon as a print job begins (pre-build)
    //   print:rendered  → bill content built successfully, about to send to agent
    //   print:completed → print agent confirmed receipt (or Electron fallback OK)
    //   print:failed    → any error in the print pipeline (build or send)
    //   print:reprint   → reprint flow started (wraps bill:reprinted — no analytics)
    //
    // Payload shape (all events):
    //   { billNumber, orderId, table, flow, ts }
    //   print:failed also includes: { error }
    //   print:rendered also includes: { contentLength, showLogo, showGST }
    //   print:completed also includes: { printerName }
    PRINT_STARTED:    'print:started',
    PRINT_RENDERED:   'print:rendered',
    PRINT_COMPLETED:  'print:completed',
    PRINT_FAILED:     'print:failed',
    PRINT_REPRINT:    'print:reprint',

    // Phase 7G.SAVEFIX.5 — Intelligence & Report Reflection Pipeline events
    // Emitted by IntelligencePipeline (analytics-api.js) after a save is committed.
    // Consumed by intelligence.js, dashboard.js, and any report/analytics consumers.
    //
    //   reports:updated    → report + revenue caches invalidated; UI should re-fetch
    //   dashboard:updated  → dashboard metric tiles should refresh
    //   analytics:updated  → granular analytics (items, customers, payments) invalidated
    //   customer:updated   → CRM + customer intelligence caches invalidated
    //   revenue:updated    → Revenue Engine caches invalidated
    //   discount:tracked   → discount analytics registered for a saved order
    //
    // CRITICAL RULES:
    //   These events fire ONLY on order:saved and order:kot_sent.
    //   They NEVER fire on order:printed_only (bill:printed / PRINT ONLY).
    //   Firing on PRINT ONLY would create fake revenue — strictly forbidden.
    REPORTS_UPDATED:      'reports:updated',
    DASHBOARD_UPDATED:    'dashboard:updated',
    ANALYTICS_UPDATED:    'analytics:updated',
    CUSTOMER_UPDATED:     'customer:updated',
    REVENUE_UPDATED:      'revenue:updated',
    DISCOUNT_TRACKED:     'discount:tracked',

    // Phase 7B.BILLING.8 — Centralized Billing Storage Architecture events
    // Emitted by BillingConfigManager (billing-config-manager.js) only.
    // Consumed by any module that needs to react to raw storage operations
    // (e.g. diagnostics, sync indicators, offline persistence monitors).
    //
    //   billing:storage_loaded   → fired after load() reads + validates storage
    //   billing:storage_saved    → fired after save() writes PRIMARY_KEY successfully
    //   billing:storage_repaired → fired when corrupt / missing fields are recovered
    //   billing:storage_synced   → fired after manual sync() is called
    //
    // Payload for all events: { config } (full merged billing config object)
    // billing:storage_repaired also includes: { reason } (string)
    BILLING_STORAGE_LOADED:   'billing:storage_loaded',
    BILLING_STORAGE_SAVED:    'billing:storage_saved',
    BILLING_STORAGE_REPAIRED: 'billing:storage_repaired',
    BILLING_STORAGE_SYNCED:   'billing:storage_synced',

    // Phase 7H.5 — Global Order Search Engine
    // Emitted by GlobalOrderSearchManager on every index / query operation.
    // ⚠ These events NEVER affect revenue, analytics, or print state.
    //
    //   search:index_updated  → search index updated after any order/invoice lifecycle event
    //   search:query_executed → owner/admin executed a search query
    //   search:invoice_found  → invoice-based lookup resolved a result
    //   search:order_found    → order-based lookup resolved a result
    //
    // Consumers:
    //   dashboard.js — renders global search results panel
    //   invoice-ledger-ui.js — secondary search access
    SEARCH_INDEX_UPDATED: 'search:index_updated',
    SEARCH_QUERY_EXECUTED:'search:query_executed',
    SEARCH_INVOICE_FOUND: 'search:invoice_found',
    SEARCH_ORDER_FOUND:   'search:order_found',

    // Phase 7H.8 — Reprint Audit & Fraud Detection Runtime
    // Emitted by InvoiceFraudEngine (invoice-fraud-engine.js).
    // ⚠ These events NEVER affect revenue, reports, analytics, or intelligence.
    //
    //   fraud:flagged               → fraud rule triggered on a print/reprint action
    //                                 payload: { invoiceNumber, orderId, riskLevel, rules[], cashier, ts }
    //   fraud:print_blocked         → a print/reprint was blocked by the fraud engine
    //                                 payload: { invoiceNumber, orderId, reason, cashier, ts }
    //   fraud:unauthorized_attempt  → print attempt by a role without print authority
    //                                 payload: { invoiceNumber, orderId, cashier, role, ts }
    //
    // riskLevel values: 'safe' | 'suspicious' | 'high_risk'
    //
    // Consumers:
    //   invoice-ledger-manager.js  — enriches LedgerEntry with riskLevel + fraudFlags[]
    //   invoice-ledger-ui.js       — renders risk badge + fraud flags timeline in drawer
    //   dashboard (fraud alerts panel) — listens to fraud:flagged for admin toast/panel
    FRAUD_FLAGGED:              'fraud:flagged',
    FRAUD_PRINT_BLOCKED:        'fraud:print_blocked',
    FRAUD_UNAUTHORIZED_ATTEMPT: 'fraud:unauthorized_attempt',
  };

  // ─── Internal listener registry ──────────────────────────────────────────
  // Shape: { eventName: [ handlerFn, ... ] }
  var _listeners = {};

  // ─── Internal logger ─────────────────────────────────────────────────────
  function _log(msg, payload) {
    if (payload !== undefined) {
      console.log('[EventBus] ' + msg, payload);
    } else {
      console.log('[EventBus] ' + msg);
    }
  }

  function _warn(msg, err) {
    if (err !== undefined) {
      console.warn('[EventBus] ' + msg, err);
    } else {
      console.warn('[EventBus] ' + msg);
    }
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Subscribe to an event.
   * @param {string}   event    — event name (use TF_EVENTS constants)
   * @param {Function} handler  — called with (payload) when event fires
   * @returns {Function} unsubscribe — call to remove this specific handler
   */
  function on(event, handler) {
    if (typeof handler !== 'function') {
      _warn('on("' + event + '"): handler must be a function — ignored.');
      return function () {};
    }
    if (!_listeners[event]) _listeners[event] = [];
    _listeners[event].push(handler);
    _log('Subscribed → ' + event + ' (total listeners: ' + _listeners[event].length + ')');
    // Return an unsubscribe convenience function
    return function () { off(event, handler); };
  }

  /**
   * Subscribe for exactly one firing of an event.
   * @param {string}   event
   * @param {Function} handler
   * @returns {Function} unsubscribe
   */
  function once(event, handler) {
    function _wrapper(payload) {
      off(event, _wrapper);
      try { handler(payload); } catch (e) { _warn('once handler error on "' + event + '":', e); }
    }
    return on(event, _wrapper);
  }

  /**
   * Unsubscribe a specific handler from an event.
   * @param {string}   event
   * @param {Function} handler  — must be the exact same reference passed to on()
   */
  function off(event, handler) {
    if (!_listeners[event]) return;
    var before = _listeners[event].length;
    _listeners[event] = _listeners[event].filter(function (h) { return h !== handler; });
    var removed = before - _listeners[event].length;
    if (removed > 0) {
      _log('Unsubscribed ← ' + event + ' (' + removed + ' handler(s) removed)');
    }
  }

  /**
   * Remove all listeners, optionally for a specific event.
   * @param {string} [event] — if omitted, clears ALL listeners for ALL events
   */
  function clear(event) {
    if (event) {
      _listeners[event] = [];
      _log('Cleared all listeners for "' + event + '"');
    } else {
      _listeners = {};
      _log('Cleared ALL listeners for ALL events');
    }
  }

  /**
   * Fire an event, calling all registered handlers in subscription order.
   * Errors inside individual handlers are caught so one bad listener never
   * blocks the rest of the chain.
   *
   * @param {string} event    — event name (use TF_EVENTS constants)
   * @param {*}      [payload]— any value passed to each handler
   */
  function emit(event, payload) {
    var handlers = _listeners[event];
    var count    = handlers ? handlers.length : 0;

    _log('emit → ' + event + (count ? ' (' + count + ' listener(s))' : ' (no listeners)'),
         payload !== undefined ? payload : undefined);

    if (!count) return;

    // Snapshot before iteration — handlers may call off() mid-loop
    var snapshot = handlers.slice();
    for (var i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i](payload);
      } catch (err) {
        _warn('Handler #' + i + ' for "' + event + '" threw an error:', err);
      }
    }
  }

  /**
   * Count listeners for a specific event, or total across all events.
   * Phase 6D.1 diagnostic helper — used by BroadcastSync.status().
   * @param {string} [event] — if omitted, returns total across all events
   * @returns {number}
   */
  function listenerCount(event) {
    if (event) {
      return _listeners[event] ? _listeners[event].length : 0;
    }
    return Object.keys(_listeners).reduce(function (total, k) {
      return total + (_listeners[k] ? _listeners[k].length : 0);
    }, 0);
  }

  /**
   * List all currently registered event names (for debugging).
   * @returns {string[]}
   */
  function registeredEvents() {
    return Object.keys(_listeners).filter(function (k) { return _listeners[k].length > 0; });
  }

  // ─── Public object ────────────────────────────────────────────────────────
  var eventBus = {
    on:               on,
    once:             once,
    off:              off,
    clear:            clear,
    emit:             emit,
    registeredEvents: registeredEvents,
    listenerCount:    listenerCount,   // Phase 6D.1
  };

  // ─── Expose globally ─────────────────────────────────────────────────────
  global.eventBus  = eventBus;
  global.TF_EVENTS = TF_EVENTS;

  _log('✅ Event bus initialized (Phase 7H.10). TF_EVENTS registry loaded. Phase 7E.5.3 kitchen push events registered (KITCHEN_PREPARING, KITCHEN_READY, KITCHEN_DELAY_ALERT). Phase 7F.DISCOUNT.INTEL.2 discount intel events registered (DISCOUNT_BLOCKED, DISCOUNT_INTEL_UPDATE, DISCOUNT_INTEL_HYDRATED). Phase 7G.1 lifecycle events registered (order:draft, order:kot_sent, order:printed_only, order:saved, order:completed, order:cancelled). Phase 7G.2 draft autosave events registered (draft:created, draft:updated, draft:restored, draft:cleared, draft:abandoned). Phase 7G.3 KOT pipeline events registered (kot:created, kot:printed, kot:reprinted, kot:failed, kot:restored). Phase 7G.4 print runtime events registered (bill:printed, bill:saved, bill:reprinted, bill:failed, bill:restored). Phase 7B.BILLING.4 live billing runtime events registered (billing:runtime_connected, billing:runtime_updated, billing:gst_runtime_updated, billing:print_runtime_updated, billing:invoice_runtime_updated). Phase 7B.BILLING.7 enterprise print engine events registered (print:started, print:rendered, print:completed, print:failed, print:reprint). Phase 7B.BILLING.8 centralized storage events registered (billing:storage_loaded, billing:storage_saved, billing:storage_repaired, billing:storage_synced). Phase 7G.SAVEFIX.5 intelligence/report reflection pipeline events registered (reports:updated, dashboard:updated, analytics:updated, customer:updated, revenue:updated, discount:tracked). Phase 7H.3 print sequence audit events registered (invoice:printed, invoice:reprinted, invoice:print_count_updated, invoice:audit_updated, invoice:reprint_flagged). Phase 7H.8 fraud detection events registered (fraud:flagged, fraud:print_blocked, fraud:unauthorized_attempt). Phase 7H.10 payment lifecycle events registered (payment:initiated, payment:partial, payment:success, payment:failed, payment:refunded, payment:cancelled, PAYMENT_PARTIAL). BroadcastSync bridge ready (load broadcast-sync.js to activate).');

}(window));