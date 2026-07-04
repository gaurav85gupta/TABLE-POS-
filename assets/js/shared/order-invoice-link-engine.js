// ═══════════════════════════════════════════════════════════════════════════
//  shared/order-invoice-link-engine.js — TableFlow / NextGenAutomations POS
//  Phase 7H.7 — Invoice ↔ Dashboard Runtime Linking Engine
//
//  WHAT THIS FILE IS:
//    The CENTRAL ORDER ↔ INVOICE LINK ENGINE.
//    Maintains the authoritative bidirectional mapping:
//
//      orderId  ↔  invoiceNumber  ↔  dashboardRow  ↔  ledgerEntry  ↔  paymentRuntime
//
//    Every finalized invoice, payment update, reprint, or status change
//    instantly reflects in the dashboard, ledger, counter, and all consumers.
//
//  ARCHITECTURE:
//    This engine is a PURE SYNC COORDINATOR — zero UI, zero DOM, zero analytics.
//    It bridges existing systems:
//      ✅ InvoiceLifecycleManager  (invoice records + print sequence)
//      ✅ InvoiceLedgerManager     (admin ledger index)
//      ✅ GlobalOrderSearchManager (unified search index)
//      ✅ OrderLifecycleEngine     (order state machine)
//      ✅ eventBus                 (all cross-system events)
//
//  SINGLE SOURCE OF TRUTH RULE:
//    InvoiceLifecycleManager owns all invoice records.
//    This engine only reads from ILM and routes events — never duplicates storage.
//
//  LINK MAP (in-memory, reconstructed from ILM + ledger on init):
//    _linkMap[orderId] = {
//      orderId, invoiceNumber, invoiceId (alias invoiceNumber),
//      printCount, cashierName, paymentStatus, settlementStatus,
//      reprintHistory, finalizedTimestamp, dashboardLinked, ledgerLinked
//    }
//
//  EVENTS CONSUMED (from existing eventBus):
//    invoice:created              → link orderId ↔ invoiceNumber, notify dashboard
//    invoice:reprinted            → update printCount + reprintHistory, notify dashboard
//    invoice:print_count_updated  → safety-net sync for print count
//    invoice:voided               → mark cancelled in link map
//    invoice:linked               → update paymentStatus in link map
//    order:completed              → mark settlementStatus = settled
//    order:saved                  → ensure link map entry exists (fallback)
//    order:cancelled              → mark cancelled
//    bill:saved                   → fallback link creation if ILM missed it
//    PAYMENT_SUCCESS              → update paymentStatus in link map
//
//  EVENTS EMITTED (all via existing eventBus):
//    INVOICE_FINALIZED            → dashboard row should show Paid + Reprint + invoice state
//    INVOICE_REPRINT_SYNCED       → dashboard row + ledger updated after reprint
//    INVOICE_PAYMENT_SYNCED       → payment status reflected in dashboard + ledger
//    ORDER_INVOICE_LINKED         → bidirectional link established (orderId ↔ invoiceNumber)
//
//  DEBUG LOG PREFIXES:
//    [INVOICE LINK]   — invoice ↔ order mapping operations
//    [DASHBOARD LINK] — dashboard row sync notifications
//    [LEDGER LINK]    — ledger sync operations
//    [ORDER MAP]      — link map state changes
//    [REPRINT LINK]   — reprint tracking
//    [SYNC ENGINE]    — cross-system sync operations
//
//  DUPLICATE PREVENTION:
//    ✅ Single global instance guard (_phase = '7H.7')
//    ✅ eventBus listeners registered exactly once
//    ✅ In-memory link map — O(1) lookup, no duplicate storage
//    ✅ All writes delegate to ILM / LedgerManager — never double-writes
//
//  REVENUE SAFETY:
//    ✅ This engine NEVER fires analytics, ORDER_CREATED, or PAYMENT_SUCCESS
//       on its own — it only READS those events and routes sync notifications.
//    ✅ Reprint sync NEVER creates new invoice numbers or revenue entries.
//
//  LOAD ORDER:
//    1. shared/eventbus.js
//    2. shared/billing-config-manager.js
//    3. shared/invoice-lifecycle-manager.js
//    4. shared/invoice-ledger-manager.js
//    5. shared/global-order-search-manager.js
//    6. shared/order-lifecycle-engine.js
//    7. shared/order-invoice-link-engine.js   ← this file
//    8. dashboard.js / counter.js
//
//  PUBLIC API:
//    OrderInvoiceLinkEngine.getLink(orderId)            → LinkEntry | null
//    OrderInvoiceLinkEngine.getLinkByInvoice(invoiceNo) → LinkEntry | null
//    OrderInvoiceLinkEngine.isFinalized(orderId)        → boolean
//    OrderInvoiceLinkEngine.getDashboardState(orderId)  → DashboardState object
//    OrderInvoiceLinkEngine.rebuildLinks()              → void (crash recovery)
//    OrderInvoiceLinkEngine.status()                    → DiagnosticObject
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.OrderInvoiceLinkEngine && global.OrderInvoiceLinkEngine._phase === '7H.7') {
    console.log('[SYNC ENGINE] OrderInvoiceLinkEngine already loaded (Phase 7H.7) — skipping re-init.');
    return;
  }

  // ─── Internal link map ───────────────────────────────────────────────────
  //  _linkByOrder[orderId]         → LinkEntry
  //  _linkByInvoice[invoiceNumber] → orderId   (reverse index)

  var _linkByOrder   = {};   // orderId → LinkEntry
  var _linkByInvoice = {};   // invoiceNumber → orderId
  var _initDone      = false;
  var _listenersRegistered = false;

  // ─── Logging ─────────────────────────────────────────────────────────────

  function _log(prefix, msg, data) {
    var full = '[' + prefix + '] ' + msg;
    if (data !== undefined) console.log(full, data);
    else console.log(full);
  }

  function _warn(prefix, msg, data) {
    var full = '[' + prefix + '] ' + msg;
    if (data !== undefined) console.warn(full, data);
    else console.warn(full);
  }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('SYNC ENGINE', 'emit failed for ' + event, e); }
    }
  }

  // ─── Build a LinkEntry from an ILM record ────────────────────────────────

  function _buildLinkEntry(record) {
    if (!record || !record.orderId || !record.invoiceNumber) return null;

    var reprintHistory = [];
    if (record.printHistory && record.printHistory.length > 1) {
      // All entries after the first are reprints
      reprintHistory = record.printHistory.slice(1).map(function (p) {
        return {
          count:    p.count,
          label:    p.label,
          cashier:  p.cashier || '',
          ts:       p.ts,
          tsIso:    p.tsIso  || new Date(p.ts).toISOString(),
        };
      });
    }

    return {
      orderId:            record.orderId,
      invoiceNumber:      record.invoiceNumber,
      invoiceId:          record.invoiceNumber,          // alias per spec
      printCount:         record.printCount     || 1,
      printLabel:         record.printLabel     || 'PRINT #1',
      cashierName:        record.cashierName    || record.cashier || '',
      paymentStatus:      record.paymentStatus  || 'pending',
      settlementStatus:   record.status         === 'SETTLED' ? 'settled' : 'pending',
      reprintHistory:     reprintHistory,
      finalizedTimestamp: record.createdAt      || 0,
      finalizedAtIso:     record.createdAtIso   || '',
      status:             record.status         || 'ACTIVE',
      table:              record.table          || '',
      total:              record.total          || 0,
      orderType:          record.orderType      || '',
      paymentMode:        record.paymentMode    || '',
      dashboardLinked:    true,
      ledgerLinked:       true,
      _updatedAt:         Date.now(),
    };
  }

  // ─── Upsert a LinkEntry ───────────────────────────────────────────────────

  function _upsert(record, source) {
    if (!record || !record.orderId || !record.invoiceNumber) return null;

    var entry = _buildLinkEntry(record);
    if (!entry) return null;

    var existed = !!_linkByOrder[record.orderId];
    _linkByOrder[record.orderId]          = entry;
    _linkByInvoice[record.invoiceNumber]  = record.orderId;

    if (!existed) {
      _log('ORDER MAP', 'Link established: orderId=' + record.orderId + ' ↔ invoice=' + record.invoiceNumber + ' (source=' + (source || 'unknown') + ')');
      _log('INVOICE LINK', 'orderId=' + record.orderId + '\ninvoice=' + record.invoiceNumber);
    }

    return entry;
  }

  // ─── Resolve ILM record for an orderId ───────────────────────────────────

  function _resolveILMRecord(orderId) {
    if (typeof InvoiceLifecycleManager === 'undefined') return null;
    try { return InvoiceLifecycleManager.findByOrderId(orderId) || null; }
    catch (e) { return null; }
  }

  function _resolveILMRecordByInvoice(invoiceNumber) {
    if (typeof InvoiceLifecycleManager === 'undefined') return null;
    try { return InvoiceLifecycleManager.findByInvoiceNumber(invoiceNumber) || null; }
    catch (e) { return null; }
  }

  // ─── PUBLIC: getLink(orderId) ─────────────────────────────────────────────

  /**
   * Returns the LinkEntry for a given orderId.
   * Performs a live ILM fallback if not in the in-memory map.
   * @param {string} orderId
   * @returns {LinkEntry|null}
   */
  function getLink(orderId) {
    if (!orderId) return null;

    // Fast path — in-memory map
    if (_linkByOrder[orderId]) return _linkByOrder[orderId];

    // Fallback — try ILM
    var record = _resolveILMRecord(orderId);
    if (record) return _upsert(record, 'getLink-fallback');

    return null;
  }

  /**
   * Returns the LinkEntry for a given invoiceNumber.
   * @param {string} invoiceNumber
   * @returns {LinkEntry|null}
   */
  function getLinkByInvoice(invoiceNumber) {
    if (!invoiceNumber) return null;
    var orderId = _linkByInvoice[invoiceNumber];
    if (orderId) return _linkByOrder[orderId] || null;

    // Fallback — try ILM
    var record = _resolveILMRecordByInvoice(invoiceNumber);
    if (record) return _upsert(record, 'getLinkByInvoice-fallback');

    return null;
  }

  /**
   * Returns true if this orderId has been finalized (invoice created).
   * @param {string} orderId
   * @returns {boolean}
   */
  function isFinalized(orderId) {
    if (!orderId) return false;
    if (_linkByOrder[orderId]) return true;
    // Delegate to OrderLifecycleEngine for in-session check
    if (typeof OrderLifecycleEngine !== 'undefined' && typeof OrderLifecycleEngine.isFinalized === 'function') {
      return OrderLifecycleEngine.isFinalized(orderId);
    }
    return false;
  }

  /**
   * getDashboardState(orderId)
   *
   * Returns the full dashboard-display state for a finalized order.
   * Used by _populateDrawer() in dashboard.js to render the Invoice section.
   *
   * Returns null if the order is not yet finalized.
   *
   * @param {string} orderId
   * @returns {DashboardState|null}
   *   {
   *     invoiceNumber, printCount, printLabel, cashierName,
   *     paymentStatus, settlementStatus, reprintHistory,
   *     finalizedAtIso, fraudFlag, actions: ['reprint','viewInvoice','audit']
   *   }
   */
  function getDashboardState(orderId) {
    var link = getLink(orderId);
    if (!link) return null;

    var fraudFlag = link.printCount >= 3;   // matches InvoiceLedgerManager.REPRINT_ALERT_THRESHOLD

    var actions = [];
    if (link.printCount >= 1) {
      actions.push('reprint');
      actions.push('viewInvoice');
      actions.push('audit');
    }

    return {
      invoiceNumber:     link.invoiceNumber,
      printCount:        link.printCount,
      printLabel:        link.printLabel,
      cashierName:       link.cashierName,
      paymentStatus:     link.paymentStatus,
      settlementStatus:  link.settlementStatus,
      reprintHistory:    link.reprintHistory,
      finalizedAtIso:    link.finalizedAtIso,
      fraudFlag:         fraudFlag,
      actions:           actions,
    };
  }

  // ─── EVENT HANDLERS ───────────────────────────────────────────────────────

  /**
   * Handle invoice:created — link established for first time.
   * Emits INVOICE_FINALIZED so dashboard rows update immediately.
   */
  function _onInvoiceCreated(data) {
    if (!data || !data.invoiceNumber) return;

    _log('INVOICE LINK', 'invoice:created received — invoice=' + data.invoiceNumber + ' orderId=' + (data.orderId || '(none)'));

    // Fetch full record from ILM
    var record = _resolveILMRecordByInvoice(data.invoiceNumber);
    if (!record && data.orderId) record = _resolveILMRecord(data.orderId);

    if (!record) {
      // Build minimal record from event payload (ILM may not be ready yet)
      record = {
        orderId:       data.orderId       || '',
        invoiceNumber: data.invoiceNumber,
        cashierName:   data.cashierName   || data.cashier || '',
        cashier:       data.cashierName   || data.cashier || '',
        table:         data.table         || '',
        total:         data.total         || 0,
        printCount:    1,
        printLabel:    'PRINT #1',
        printHistory:  [{ count:1, label:'PRINT #1', cashier: data.cashierName || data.cashier || '', ts: data.ts || Date.now() }],
        createdAt:     data.ts            || Date.now(),
        createdAtIso:  new Date(data.ts   || Date.now()).toISOString(),
        paymentStatus: 'pending',
        status:        'ACTIVE',
      };
    }

    if (!record.orderId) {
      _warn('INVOICE LINK', 'invoice:created — cannot establish link without orderId (invoice=' + data.invoiceNumber + ')');
      return;
    }

    var entry = _upsert(record, 'invoice:created');
    if (!entry) return;

    // Emit INVOICE_FINALIZED — dashboard rows react to this
    _emit('INVOICE_FINALIZED', {
      orderId:       entry.orderId,
      invoiceNumber: entry.invoiceNumber,
      printCount:    entry.printCount,
      printLabel:    entry.printLabel,
      cashierName:   entry.cashierName,
      finalizedAtIso: entry.finalizedAtIso,
      _source:       'order-invoice-link-engine',
    });

    // Emit ORDER_INVOICE_LINKED for any other consumers
    _emit('ORDER_INVOICE_LINKED', {
      orderId:       entry.orderId,
      invoiceNumber: entry.invoiceNumber,
      _source:       'order-invoice-link-engine',
    });

    _log('DASHBOARD LINK', 'dashboard row synced — orderId=' + entry.orderId + ' invoice=' + entry.invoiceNumber);
    _log('LEDGER LINK', 'ledger entry linked — invoice=' + entry.invoiceNumber);
    console.log('[INVOICE LINK] orderId=' + entry.orderId + '\ninvoice=' + entry.invoiceNumber);
  }

  /**
   * Handle invoice:reprinted — update print count + reprint history.
   * Emits INVOICE_REPRINT_SYNCED so dashboard badge + ledger update.
   */
  function _onInvoiceReprinted(data) {
    if (!data || !data.invoiceNumber) return;

    _log('REPRINT LINK', 'invoice:reprinted received — invoice=' + data.invoiceNumber + ' printCount=' + data.printCount + ' cashier=' + (data.cashier || '?'));

    // Fetch latest from ILM
    var record = _resolveILMRecordByInvoice(data.invoiceNumber);
    var entry;

    if (record) {
      entry = _upsert(record, 'invoice:reprinted');
    } else {
      // Patch existing link entry directly
      var orderId = _linkByInvoice[data.invoiceNumber];
      if (orderId && _linkByOrder[orderId]) {
        entry = _linkByOrder[orderId];
        var count = data.printCount || (entry.printCount + 1);
        var label = data.printLabel || ('REPRINT #' + count);
        entry.printCount = count;
        entry.printLabel = label;
        entry.reprintHistory = entry.reprintHistory || [];
        entry.reprintHistory.push({
          count:   count,
          label:   label,
          cashier: data.cashier || '',
          ts:      data.ts      || Date.now(),
          tsIso:   new Date(data.ts || Date.now()).toISOString(),
        });
        entry._updatedAt = Date.now();
      }
    }

    if (!entry) {
      _warn('REPRINT LINK', 'No link entry found for invoice=' + data.invoiceNumber + ' — reprint sync skipped');
      return;
    }

    // Emit INVOICE_REPRINT_SYNCED — dashboard badge updates, ledger refreshes
    _emit('INVOICE_REPRINT_SYNCED', {
      orderId:       entry.orderId,
      invoiceNumber: data.invoiceNumber,
      printCount:    entry.printCount,
      printLabel:    entry.printLabel,
      cashier:       data.cashier || entry.cashierName,
      fraudFlag:     entry.printCount >= 3,
      _source:       'order-invoice-link-engine',
    });

    _log('REPRINT LINK', 'reprint sync complete — invoice=' + data.invoiceNumber + ' printCount=' + entry.printCount + ' orderId=' + entry.orderId);
    _log('DASHBOARD LINK', 'dashboard row synced after reprint — orderId=' + entry.orderId);
  }

  /**
   * Handle invoice:print_count_updated — safety net (fires alongside reprinted).
   * Skipped if entry was updated within the last 500ms (debounce against invoice:reprinted).
   */
  function _onPrintCountUpdated(data) {
    if (!data || !data.invoiceNumber || !data.printCount) return;
    var orderId = _linkByInvoice[data.invoiceNumber];
    if (!orderId) return;
    var entry = _linkByOrder[orderId];
    if (!entry) return;
    // Debounce: if already updated within 500ms, skip
    if (entry._updatedAt && (Date.now() - entry._updatedAt) < 500) return;

    var record = _resolveILMRecordByInvoice(data.invoiceNumber);
    if (record) _upsert(record, 'print_count_updated');
  }

  /**
   * Handle invoice:voided
   */
  function _onInvoiceVoided(data) {
    if (!data || !data.invoiceNumber) return;
    var orderId = _linkByInvoice[data.invoiceNumber];
    if (!orderId || !_linkByOrder[orderId]) return;
    var entry = _linkByOrder[orderId];
    entry.status         = 'CANCELLED';
    entry.paymentStatus  = 'cancelled';
    entry._updatedAt     = Date.now();
    _log('ORDER MAP', 'invoice voided — link status=CANCELLED | invoice=' + data.invoiceNumber);
  }

  /**
   * Handle invoice:linked (payment attached)
   */
  function _onInvoiceLinked(data) {
    if (!data || !data.invoiceNumber) return;
    var orderId = _linkByInvoice[data.invoiceNumber];
    if (!orderId || !_linkByOrder[orderId]) return;
    var entry = _linkByOrder[orderId];
    if (data.paymentStatus) entry.paymentStatus = data.paymentStatus;
    if (data.paymentMode)   entry.paymentMode   = data.paymentMode;
    entry._updatedAt = Date.now();

    _emit('INVOICE_PAYMENT_SYNCED', {
      orderId:       orderId,
      invoiceNumber: data.invoiceNumber,
      paymentStatus: entry.paymentStatus,
      paymentMode:   entry.paymentMode,
      _source:       'order-invoice-link-engine',
    });

    _log('DASHBOARD LINK', 'payment sync — orderId=' + orderId + ' paymentStatus=' + entry.paymentStatus);
  }

  /**
   * Handle order:completed — mark settled
   */
  function _onOrderCompleted(data) {
    if (!data || !data.orderId) return;
    var entry = _linkByOrder[data.orderId];
    if (!entry) return;
    entry.settlementStatus = 'settled';
    entry.paymentStatus    = 'paid';
    entry._updatedAt       = Date.now();

    _emit('INVOICE_PAYMENT_SYNCED', {
      orderId:          data.orderId,
      invoiceNumber:    entry.invoiceNumber,
      paymentStatus:    'paid',
      settlementStatus: 'settled',
      _source:          'order-invoice-link-engine',
    });

    _log('DASHBOARD LINK', 'order:completed — orderId=' + data.orderId + ' settlement=settled');
  }

  /**
   * Handle PAYMENT_SUCCESS — update paymentStatus in link map
   */
  function _onPaymentSuccess(data) {
    if (!data || !data.orderId) return;
    var entry = _linkByOrder[data.orderId];
    if (!entry) return;
    entry.paymentStatus = 'paid';
    entry._updatedAt    = Date.now();

    _emit('INVOICE_PAYMENT_SYNCED', {
      orderId:       data.orderId,
      invoiceNumber: entry.invoiceNumber,
      paymentStatus: 'paid',
      _source:       'order-invoice-link-engine',
    });
  }

  /**
   * Handle order:saved / bill:saved — ensure link map entry exists.
   * These are fallback handlers for cases where invoice:created may arrive
   * out of order (e.g., ILM event deferred).
   */
  function _onOrderSaved(data) {
    if (!data || !data.orderId) return;
    if (_linkByOrder[data.orderId]) return; // already linked
    // Try ILM
    var record = _resolveILMRecord(data.orderId);
    if (record && record.invoiceNumber) {
      _upsert(record, 'order:saved-fallback');
      _log('SYNC ENGINE', 'Fallback link created via order:saved for orderId=' + data.orderId);
    }
  }

  /**
   * Handle order:cancelled
   */
  function _onOrderCancelled(data) {
    if (!data || !data.orderId) return;
    var entry = _linkByOrder[data.orderId];
    if (!entry) return;
    entry.status = 'CANCELLED';
    entry._updatedAt = Date.now();
  }

  // ─── Register event listeners (once) ─────────────────────────────────────

  function _registerEventListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined' || typeof eventBus.on !== 'function') {
      _warn('SYNC ENGINE', 'eventBus not available — retrying in 400 ms');
      setTimeout(_registerEventListeners, 400);
      return;
    }
    _listenersRegistered = true;

    // Invoice lifecycle events (from InvoiceLifecycleManager)
    eventBus.on('invoice:created',              _onInvoiceCreated);
    eventBus.on('invoice:reprinted',            _onInvoiceReprinted);
    eventBus.on('invoice:print_count_updated',  _onPrintCountUpdated);
    eventBus.on('invoice:voided',               _onInvoiceVoided);
    eventBus.on('invoice:linked',               _onInvoiceLinked);

    // Order lifecycle events (from OrderLifecycleEngine)
    eventBus.on('order:saved',      _onOrderSaved);
    eventBus.on('order:completed',  _onOrderCompleted);
    eventBus.on('order:cancelled',  _onOrderCancelled);

    // bill:saved fallback (emitted by OLE printAndSave / kotAndPrint)
    eventBus.on('bill:saved', function (data) {
      if (data && data.orderId && data.invoiceNumber && !_linkByOrder[data.orderId]) {
        _onOrderSaved(data);
      }
    });

    // Payment events
    eventBus.on('PAYMENT_SUCCESS', _onPaymentSuccess);

    _log('SYNC ENGINE', '✅ EventBus listeners registered (Phase 7H.7).');
  }

  // ─── Rebuild link map from ILM + ledger (crash recovery) ─────────────────

  /**
   * Full rebuild from InvoiceLifecycleManager in-memory cache.
   * Safe to call on startup; also useful after crash/refresh.
   */
  function rebuildLinks() {
    _log('SYNC ENGINE', 'rebuildLinks() — scanning ILM in-memory cache…');
    var rebuilt = 0;

    // Scan InvoiceLifecycleManager in-memory cache (DB-primary — no localStorage)
    if (typeof InvoiceLifecycleManager !== 'undefined' && InvoiceLifecycleManager._cache) {
      var cacheKeys = Object.keys(InvoiceLifecycleManager._cache);
      for (var i = 0; i < cacheKeys.length; i++) {
        var record = InvoiceLifecycleManager._cache[cacheKeys[i]];
        if (record && record.orderId && record.invoiceNumber) {
          _upsert(record, 'rebuildLinks');
          rebuilt++;
        }
      }
    }

    _log('SYNC ENGINE', 'rebuildLinks() complete — ' + rebuilt + ' links rebuilt. Total in map: ' + Object.keys(_linkByOrder).length);
  }

  // ─── Extend TF_EVENTS with Phase 7H.7 events ─────────────────────────────

  function _extendTFEvents() {
    if (typeof TF_EVENTS === 'undefined') return;
    if (!TF_EVENTS.INVOICE_FINALIZED)       TF_EVENTS.INVOICE_FINALIZED       = 'INVOICE_FINALIZED';
    if (!TF_EVENTS.INVOICE_REPRINT_SYNCED)  TF_EVENTS.INVOICE_REPRINT_SYNCED  = 'INVOICE_REPRINT_SYNCED';
    if (!TF_EVENTS.INVOICE_PAYMENT_SYNCED)  TF_EVENTS.INVOICE_PAYMENT_SYNCED  = 'INVOICE_PAYMENT_SYNCED';
    if (!TF_EVENTS.ORDER_INVOICE_LINKED)    TF_EVENTS.ORDER_INVOICE_LINKED    = 'ORDER_INVOICE_LINKED';
    _log('SYNC ENGINE', 'TF_EVENTS extended with Phase 7H.7 link events.');
  }

  // ─── Diagnostics ──────────────────────────────────────────────────────────

  function status() {
    return {
      phase:              '7H.7',
      totalLinks:         Object.keys(_linkByOrder).length,
      invoiceIndex:       Object.keys(_linkByInvoice).length,
      listenersRegistered: _listenersRegistered,
      initialized:        _initDone,
    };
  }

  // ─── Init ─────────────────────────────────────────────────────────────────

  function _init() {
    if (_initDone) return;
    _initDone = true;

    _extendTFEvents();
    _registerEventListeners();

    // Defer initial rebuild until DOM ready (ILM may still be hydrating)
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        rebuildLinks();
      });
    } else {
      setTimeout(rebuildLinks, 150);
    }

    _log('SYNC ENGINE', '✅ OrderInvoiceLinkEngine Phase 7H.7 initialized.');
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.OrderInvoiceLinkEngine = {
    _phase: '7H.7',

    // Lookups
    getLink:           getLink,
    getLinkByInvoice:  getLinkByInvoice,

    // State queries
    isFinalized:       isFinalized,
    getDashboardState: getDashboardState,

    // Recovery
    rebuildLinks:      rebuildLinks,

    // Diagnostics
    status: status,
  };

  _init();

}(window));