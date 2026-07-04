// ═══════════════════════════════════════════════════════════════════════════
//  shared/invoice-ledger-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7H.4 — Enterprise Invoice Ledger System
//
//  WHAT THIS FILE IS:
//    Centralized admin-side invoice tracking panel.
//    Every finalized invoice generated inside POS permanently reflects here.
//    This is NOT just report history — it is a FULL INVOICE LIFECYCLE TRACKING SYSTEM.
//
//  RESPONSIBILITIES:
//    ✅ Invoice storage (indexes all finalized invoices)
//    ✅ Invoice indexing (fast lookup by invoice no, order id, mobile, cashier, table)
//    ✅ Invoice search (realtime, multi-field, no reload)
//    ✅ Audit linkage (print history, reprint tracking, cashier activity)
//    ✅ Payment linkage (pending → paid → partial → refunded)
//    ✅ Print linkage (PRINT #1, REPRINT #2, timestamps, cashier)
//    ✅ Dashboard ↔ invoice linkage
//    ✅ Fraud detection foundation (excessive reprints, suspicious activity)
//
//  EVENT PIPELINE (via existing eventBus — zero new infra):
//    Listens:
//      invoice:created              → ledger:invoice_added
//      invoice:reprinted            → ledger:reprint_updated
//      invoice:voided               → ledger:invoice_voided
//      invoice:linked               → ledger:payment_updated
//      order:completed (OLE)        → ledger:payment_updated
//      order:cancelled  (OLE)       → ledger:invoice_voided
//      bill:saved       (bill)      → ledger:invoice_added  (fallback)
//
//    Emits:
//      ledger:invoice_added
//      ledger:invoice_updated
//      ledger:payment_updated
//      ledger:reprint_updated
//      ledger:invoice_voided
//
//  STORAGE KEY:
//    tf_ledger_index  — JSON array of all ledger entry summaries (for fast list rendering)
//    (Full records remain in InvoiceLifecycleManager's tf_inv_* keys)
//
//  DUPLICATE PREVENTION:
//    ✅ invoiceNumber used as unique key — idempotent upsert
//    ✅ In-memory index map for O(1) dedup
//    ✅ eventBus listeners registered only once (guard flag)
//
//  LOAD ORDER:
//    1. shared/eventbus.js
//    2. shared/billing-config-manager.js
//    3. shared/invoice-lifecycle-manager.js
//    4. shared/invoice-ledger-manager.js   ← this file
//    5. settings.js / dashboard.js
//
//  PUBLIC API:
//    InvoiceLedgerManager.addOrUpdate(record)         → void
//    InvoiceLedgerManager.getAll()                    → LedgerEntry[]
//    InvoiceLedgerManager.search(query, filters)      → LedgerEntry[]
//    InvoiceLedgerManager.findByInvoiceNo(no)         → LedgerEntry | null
//    InvoiceLedgerManager.findByOrderId(id)           → LedgerEntry | null
//    InvoiceLedgerManager.getSummaryStats()           → { total, paid, unpaid, reprints, fraud }
//    InvoiceLedgerManager.rebuildIndex()              → void (crash recovery)
//    InvoiceLedgerManager.status()                    → diagnostic object
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.InvoiceLedgerManager && global.InvoiceLedgerManager._phase === '7H.11') {
    console.log('[INVOICE LEDGER] Already loaded (Phase 7H.11) — skipping re-init.');
    return;
  }

  // ─── Constants ────────────────────────────────────────────────────────────

  // Phase 36 FIX: ledger key is tenant-scoped.
  // _rid() now tries ALL possible storage locations so it NEVER falls back
  // to 'DEFAULT' when the user is actually logged in.
  function _rid() {
    try {
      // 1. Prefer getRestaurantId() from auth.js (checks tf_restaurant_id + user object)
      if (typeof getRestaurantId === 'function') {
        var id = getRestaurantId();
        if (id) return id;
      }
    } catch (e) {}
    try {
      // 2. Direct localStorage read — covers timing edge cases
      var direct = localStorage.getItem('tf_restaurant_id');
      if (direct) return direct;
    } catch (e) {}
    try {
      // 3. Parse from user object in localStorage
      var userRaw = localStorage.getItem('tf_user');
      if (userRaw) {
        var u = JSON.parse(userRaw);
        if (u && (u.restaurant_id || u.restaurantId)) {
          return u.restaurant_id || u.restaurantId;
        }
      }
    } catch (e) {}
    // Last resort — return 'DEFAULT' so app doesn't crash, but log a warning
    console.warn('[INVOICE LEDGER] ⚠️ _rid(): restaurantId not found in any storage location. Ledger may not show data.');
    return 'DEFAULT';
  }

  // _INV_PREFIX — FIX: This function was missing in invoice-ledger-manager.js
  var REPRINT_ALERT_THRESHOLD = 3;   // reprints >= this → fraud flag

  // Supported invoice status values
  var INVOICE_STATUS = {
    DRAFT:         'draft',
    PRINTED_ONLY:  'printed_only',
    SAVED:         'saved',
    PAID:          'paid',
    PARTIAL:       'partial',
    REFUNDED:      'refunded',
    CANCELLED:     'cancelled',
    VOIDED:        'voided',
  };

  // ─── In-memory index (invoiceNumber → index position) ────────────────────
  var _indexMap  = {};   // { invoiceNumber: arrayIndex }
  var _entries   = [];   // LedgerEntry[]
  var _initDone  = false;

  // ─── Logging ──────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[INVOICE LEDGER] ' + msg, data);
    else console.log('[INVOICE LEDGER] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[INVOICE LEDGER] ' + msg, data);
    else console.warn('[INVOICE LEDGER] ' + msg);
  }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('emit failed for ' + event, e); }
    }
  }

  // ─── Persistence ──────────────────────────────────────────────────────────

  // ─── In-memory only — no localStorage ────────────────────────────────────
  // All data comes from MongoDB via InvoiceLifecycleManager.syncFromServer()
  // which calls rebuildFromList() below.

  function _persist() {
    // No-op. Ledger is pure in-memory; MongoDB is the source of truth.
    // rebuildFromList() reloads from server on startup.
  }

  function _loadFromStorage() {
    // No localStorage reads. Return empty array; rebuildFromList() fills us.
    return [];
  }

  // ─── Build in-memory index map ────────────────────────────────────────────

  function _rebuildMap() {
    _indexMap = {};
    for (var i = 0; i < _entries.length; i++) {
      if (_entries[i] && _entries[i].invoiceNumber) {
        _indexMap[_entries[i].invoiceNumber] = i;
      }
    }
  }

  // ─── Initialise ───────────────────────────────────────────────────────────

  function _init() {
    if (_initDone) return;
    _initDone = true;

    _entries = _loadFromStorage();
    _rebuildMap();
    _log('✅ Ledger index loaded — ' + _entries.length + ' entries (rid: ' + _rid() + ').');

    _registerEventListeners();
  }

  // ─── Tenant-aware reinit ──────────────────────────────────────────────────
  // Called by _tfWhenRestaurantReady when restaurantId becomes available.
  // If _rid() returned DEFAULT during first _init(), we reload from the
  // correct scoped key and run migration.
  function _reinitForTenant(rid) {
    _log('[TENANT REINIT] restaurantId now available: ' + rid + ' — clearing ledger for fresh sync');
    _entries  = [];
    _indexMap = {};
    _initDone = false;
    _init();

    // ── Race-condition fix ────────────────────────────────────────────────
    // InvoiceLifecycleManager.syncFromServer() uses a 300ms setTimeout before
    // fetching from MongoDB and calling InvoiceLedgerManager.rebuildFromList().
    // If we call rebuildIndex() (from _init) before that fetch completes,
    // ILM._cache is still empty → ledger shows 0 entries.
    //
    // Solution: after the ILM 300ms delay (+100ms safety margin), ask ILM
    // to trigger a fresh rebuildFromList if _entries is still empty.
    setTimeout(function () {
      if (_entries.length === 0) {
        _log('[TENANT REINIT] Ledger still empty after ILM sync window — requesting re-sync from ILM.');
        if (typeof InvoiceLifecycleManager !== 'undefined' &&
            typeof InvoiceLifecycleManager.syncFromServer === 'function') {
          InvoiceLifecycleManager.syncFromServer().then(function (count) {
            _log('[TENANT REINIT] Re-sync complete — ' + count + ' invoices loaded.');
          });
        } else {
          // Fallback: rebuild from whatever ILM cache has now
          rebuildIndex();
        }
      }
    }, 500);  // 300ms ILM delay + 200ms safety margin
  }

  // ─── Normalized customer name resolver ────────────────────────────────────
  //  Supports ALL runtime shapes that counter.js / billing engine may produce:
  //    order.customerName | order.customer?.name | order.customerInfo?.name
  //    ctx.customerName   | ctx.customer?.name
  //  Falls back to 'Walk-in Customer' only when every path is empty/null.

  function _resolveCustomerName(record, extra) {
    extra = extra || {};
    return (
      (record.customerName)                                          ||
      (record.customer    && record.customer.name)                  ||
      (record.customerInfo && record.customerInfo.name)             ||
      (extra.customerName)                                          ||
      (extra.customer     && extra.customer.name)                   ||
      (extra.customerInfo && extra.customerInfo.name)               ||
      'Walk-in Customer'
    );
  }

  // ─── Build a LedgerEntry from an InvoiceLifecycleManager record ───────────

  function _buildEntry(record, extra) {
    extra = extra || {};
    var now = Date.now();

    // Derive invoiceStatus from record fields
    var invStatus = INVOICE_STATUS.SAVED;
    if (record.status === 'CANCELLED') {
      invStatus = INVOICE_STATUS.CANCELLED;
    } else if (record.paymentStatus === 'paid') {
      invStatus = INVOICE_STATUS.PAID;
    } else if (record.paymentStatus === 'partial') {
      invStatus = INVOICE_STATUS.PARTIAL;
    } else if (record.paymentStatus === 'refunded') {
      invStatus = INVOICE_STATUS.REFUNDED;
    } else if (record.paymentStatus === 'pending' && record.printCount === 1 && !record.orderId) {
      invStatus = INVOICE_STATUS.PRINTED_ONLY;
    }

    var lastReprint = null;
    if (record.printHistory && record.printHistory.length > 1) {
      var last = record.printHistory[record.printHistory.length - 1];
      lastReprint = last.tsIso || new Date(last.ts).toISOString();
    }

    var fraudFlag = (record.printCount || 0) >= REPRINT_ALERT_THRESHOLD;

    return {
      // ── Identifiers ──────────────────────────────────────────────────────
      invoiceNumber:  record.invoiceNumber   || '',
      orderId:        record.orderId         || extra.orderId || '',

      // ── Order info ───────────────────────────────────────────────────────
      orderType:      record.orderType       || extra.orderType || 'dine-in',
      customerName:   _resolveCustomerName(record, extra),
      mobileNumber:   record.mobileNumber    || extra.mobileNumber || '',
      table:          record.table           || extra.table || '',

      // ── Financials ───────────────────────────────────────────────────────
      amount:         record.total           || extra.amount || 0,
      paymentStatus:  record.paymentStatus   || 'pending',
      paymentMode:    record.paymentMode     || extra.paymentMode || '',

      // Phase 7H.10 — Payment lifecycle financial fields
      totalAmount:    record.totalAmount     || record.total || extra.amount || 0,
      paidAmount:     record.paidAmount      || 0,
      pendingAmount:  record.pendingAmount   !== undefined ? record.pendingAmount : (record.totalAmount || record.total || 0),
      paymentLifecycle: record.paymentLifecycle || null,   // full paymentLifecycle object

      // ── Staff ────────────────────────────────────────────────────────────
      // Phase 7H.6.A — Prefer richer cashier fields in this priority order:
      // record.cashierName → record.cashier → extra.cashierName → extra.cashier
      // Never fall back to 'Unknown' here — empty string lets the UI decide.
      cashier:        record.cashierName  || record.cashier  || extra.cashierName || extra.cashier || '',
      cashierName:    record.cashierName  || record.cashier  || extra.cashierName || extra.cashier || '',
      cashierRole:    record.cashierRole  || extra.cashierRole  || '',
      cashierEmail:   record.cashierEmail || extra.cashierEmail || '',
      cashierId:      record.cashierId    || extra.cashierId    || '',

      // ── Print audit ──────────────────────────────────────────────────────
      printCount:     record.printCount      || 1,
      printLabel:     record.printLabel      || 'PRINT #1',
      lastReprint:    lastReprint,
      printHistory:   record.printHistory    || [],
      fraudFlag:      fraudFlag,

      // ── Phase 7H.8 — Fraud Engine enrichment (populated by InvoiceFraudEngine) ──
      riskLevel:      record.riskLevel  || 'safe',         // 'safe' | 'suspicious' | 'high_risk'
      fraudFlags:     record.fraudFlags || [],             // array of rule objects: { rule, reason, ts }
      auditStatus:    record.auditStatus || 'clean',       // 'clean' | 'flagged' | 'blocked'
      printSource:    record.printSource || '',            // 'counter' | 'dashboard' | 'unknown'

      // ── Invoice status ────────────────────────────────────────────────────
      invoiceStatus:  extra.invoiceStatus    || invStatus,

      // ── Timestamps ───────────────────────────────────────────────────────
      createdAt:      record.createdAt       || extra.createdAt || now,
      createdAtIso:   record.createdAtIso    || new Date(record.createdAt || now).toISOString(),

      // ── Audit ────────────────────────────────────────────────────────────
      auditTrail:     record.auditTrail      || [],
      paymentHistory: record.paymentHistory  || [],
      settlementHistory: record.settlementHistory || [],
      refundHistory:  record.refundHistory   || [],
      voidReason:     record.voidReason      || '',
      voidedBy:       record.voidedBy        || '',
      voidedAtIso:    record.voidedAtIso     || '',

      // ── Meta ─────────────────────────────────────────────────────────────
      _updatedAt:     now,

      // ── Phase 36: Tenant isolation ───────────────────────────────────────
      // restaurantId is stamped on every entry at creation time.
      // Prefer the value already on the record (for migrations), then
      // read from the active session via getRestaurantId().
      restaurantId:   record.restaurantId    || extra.restaurantId || _rid(),
    };
  }

  // ─── Upsert a LedgerEntry (add or update) ────────────────────────────────

  function addOrUpdate(record, extra) {
    if (!record || !record.invoiceNumber) {
      _warn('addOrUpdate() — missing invoiceNumber, skipping.');
      return;
    }

    var entry   = _buildEntry(record, extra);
    var key     = entry.invoiceNumber;
    var existed = typeof _indexMap[key] === 'number';

    if (existed) {
      var idx = _indexMap[key];
      _entries[idx] = entry;
      console.log('[LEDGER UPDATE] Updated entry: ' + key + ' | status=' + entry.invoiceStatus);
    } else {
      _indexMap[key] = _entries.length;
      _entries.push(entry);
      console.log('[INVOICE INDEX] New ledger entry: ' + key + ' | orderId=' + entry.orderId);
      _emit('ledger:invoice_added', { invoiceNumber: key, entry: entry });
    }

    _persist();

    if (existed) {
      _emit('ledger:invoice_updated', { invoiceNumber: key, entry: entry });
    }
  }

  // ─── Get all entries (newest first) ──────────────────────────────────────

  function getAll() {
    var activeRid = _rid();
    var results = _entries.filter(function (e) {
      if (!e) return false;
      if (!e.restaurantId) return true;
      return e.restaurantId === activeRid;
    });
    return results.sort(function (a, b) { return b.createdAt - a.createdAt; });
  }

  // ─── Normalized paid-state helper (used by search, getSummaryStats, invoice:linked) ──
  //  Treats PAID, SETTLED, COMPLETED as equivalent paid states.
  //  The payment lifecycle engine writes 'settled' via linkPayment(); event
  //  listeners write 'paid'. Both must count toward paid count and revenue.

  function _isPaidStatus(status) {
    if (!status) return false;
    var s = String(status).toUpperCase();
    return s === 'PAID' || s === 'SETTLED' || s === 'COMPLETED';
  }

  // ─── Search & filter engine ───────────────────────────────────────────────
  //
  //  query   — free-text string (matches invoiceNumber, orderId, customerName,
  //             mobileNumber, cashier, table, amount, paymentMode)
  //  filters — {
  //    dateFrom:      ISO string
  //    dateTo:        ISO string
  //    cashier:       string
  //    paymentMode:   string
  //    invoiceStatus: string
  //    orderType:     string
  //    reprints:      boolean  (only show reprinted invoices)
  //    fraudOnly:     boolean  (only show fraud-flagged invoices)
  //  }

  function search(query, filters) {
    var q = (query || '').toLowerCase().trim();
    var f = filters || {};

    var from  = f.dateFrom ? new Date(f.dateFrom).getTime() : 0;
    var to    = f.dateTo   ? new Date(f.dateTo + 'T23:59:59').getTime() : Infinity;

    // Phase 36: always filter to the active restaurant — non-optional.
    var activeRid = _rid();

    var results = [];

    for (var i = 0; i < _entries.length; i++) {
      var e = _entries[i];
      if (!e) continue;

      // ── Tenant isolation (Phase 36 FIX) — MUST be first filter ──────────
      // Entries without restaurantId = legacy — always show.
      // Entries stamped DEFAULT = created before restaurantId was available — adopt them.
      // Entries with a different restaurantId = truly different tenant — skip.
      if (e.restaurantId) {
        if (e.restaurantId === 'DEFAULT' && activeRid && activeRid !== 'DEFAULT') {
          e.restaurantId = activeRid;  // adopt silently
        } else if (e.restaurantId !== activeRid) {
          continue;
        }
      }

      // ── Date range ─────────────────────────────────────────────────────
      if (e.createdAt < from || e.createdAt > to) continue;

      // ── Dropdown filters ───────────────────────────────────────────────
      if (f.cashier       && e.cashier.toLowerCase()       !== f.cashier.toLowerCase())       continue;
      if (f.paymentMode   && e.paymentMode.toLowerCase()   !== f.paymentMode.toLowerCase())   continue;
      if (f.invoiceStatus && e.invoiceStatus                !== f.invoiceStatus)               continue;
      if (f.orderType     && e.orderType.toLowerCase()     !== f.orderType.toLowerCase())     continue;
      if (f.reprints      && e.printCount < 2)                                                continue;
      if (f.fraudOnly     && !e.fraudFlag)                                                    continue;
      if (f.paid === true  && !_isPaidStatus(e.paymentStatus))   continue;
      if (f.paid === false &&  _isPaidStatus(e.paymentStatus))   continue;

      // ── Text search ────────────────────────────────────────────────────
      if (q) {
        var amtStr = String(e.amount || '');
        var haystack = [
          e.invoiceNumber,
          e.orderId,
          e.customerName,
          e.mobileNumber,
          e.cashier,
          e.table,
          amtStr,
          e.paymentMode,
        ].join(' ').toLowerCase();

        if (haystack.indexOf(q) === -1) continue;
      }

      results.push(e);
    }

    // Sort newest first
    return results.sort(function (a, b) { return b.createdAt - a.createdAt; });
  }

  // ─── Lookups ──────────────────────────────────────────────────────────────

  function findByInvoiceNo(invoiceNumber) {
    if (!invoiceNumber) return null;
    var idx = _indexMap[invoiceNumber];
    return (typeof idx === 'number') ? _entries[idx] : null;
  }

  function findByOrderId(orderId) {
    if (!orderId) return null;
    for (var i = 0; i < _entries.length; i++) {
      if (_entries[i] && _entries[i].orderId === orderId) return _entries[i];
    }
    return null;
  }

  // ─── Summary stats (for header cards in ledger UI) ───────────────────────

  function getSummaryStats() {
    // Phase 36 FIX: filter to active restaurant — same guard as getAll() and search()
    var activeRid = _rid();
    var total    = 0;
    var paid     = 0;
    var unpaid   = 0;
    var reprints = 0;
    var fraud    = 0;
    var revenue  = 0;

    for (var i = 0; i < _entries.length; i++) {
      var e = _entries[i];
      if (!e) continue;
      // Tenant isolation FIX: adopt DEFAULT entries, skip truly foreign ones
      if (e.restaurantId) {
        if (e.restaurantId === 'DEFAULT' && activeRid && activeRid !== 'DEFAULT') {
          e.restaurantId = activeRid;
        } else if (e.restaurantId !== activeRid) {
          continue;
        }
      }
      total++;
      if (_isPaidStatus(e.paymentStatus))    { paid++; revenue += (e.paidAmount || e.amount || 0); }
      else                                     unpaid++;
      if (e.printCount > 1)                  reprints++;
      if (e.fraudFlag)                        fraud++;
    }

    return { total: total, paid: paid, unpaid: unpaid, reprints: reprints, fraud: fraud, revenue: revenue };
  }

  /**
   * rebuildFromList(list)
   * Called by InvoiceLifecycleManager.syncFromServer() with the full MongoDB list.
   * Replaces in-memory ledger entirely. No localStorage involved.
   */
  function rebuildFromList(list) {
    _entries  = [];
    _indexMap = {};
    if (!Array.isArray(list)) return;
    list.forEach(function (inv) {
      if (inv && inv.invoiceNumber) addOrUpdate(inv);
    });
    _log('rebuildFromList() — ' + _entries.length + ' entries loaded from server.');
  }

  /**
   * rebuildIndex()
   * Kept for API compatibility. Scans InvoiceLifecycleManager in-memory cache.
   */
  function rebuildIndex() {
    _entries  = [];
    _indexMap = {};
    if (typeof InvoiceLifecycleManager !== 'undefined' && InvoiceLifecycleManager._cache) {
      var keys = Object.keys(InvoiceLifecycleManager._cache);
      for (var i = 0; i < keys.length; i++) {
        var record = InvoiceLifecycleManager._cache[keys[i]];
        if (record && record.invoiceNumber) addOrUpdate(record);
      }
    }
    _log('rebuildIndex() — ' + _entries.length + ' entries rebuilt from ILM cache.');
    return _entries.length;
  }

  // ─── Status / diagnostic ──────────────────────────────────────────────────

  function status() {
    return {
      phase:       '7H.DB',
      entries:     _entries.length,
      indexKeys:   Object.keys(_indexMap).length,
      storage:     'in-memory (MongoDB primary)',
      stats:       getSummaryStats(),
      initialized: _initDone,
    };
  }

  // ─── Event listener registration ──────────────────────────────────────────
  //  Connects to the existing eventBus. Registers only once.

  var _listenersRegistered = false;

  function _registerEventListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined') {
      _warn('eventBus not available — will retry on DOMContentLoaded.');
      document.addEventListener('DOMContentLoaded', function () {
        _registerEventListeners();
      });
      return;
    }
    _listenersRegistered = true;

    // ── Phase 36.1: Restaurant switch detection ───────────────────────────
    // When the user switches from Restaurant A to Restaurant B (or logs in
    // fresh), tf_restaurant_id changes in localStorage.  We reload the ledger
    // from the new scoped key immediately so the UI never shows stale data.
    try {
      window.addEventListener('storage', function (evt) {
        if (evt.key === 'tf_restaurant_id' && evt.newValue && evt.newValue !== _rid()) {
          _log('[TENANT SWITCH] Restaurant changed to: ' + evt.newValue + ' — reloading ledger.');
          _initDone = false;   // allow _init() to re-run
          _entries  = [];
          _indexMap = {};
          _init();
        }
      });
    } catch (e) {}

    // ── invoice:created → add to ledger ───────────────────────────────────
    eventBus.on('invoice:created', function (data) {
      console.log('[INVOICE LEDGER] invoice:created received — ' + (data && data.invoiceNumber));
      if (!data || !data.invoiceNumber) return;

      // Prefer full record from InvoiceLifecycleManager
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (!record) {
        // Build minimal record from event payload
        record = {
          invoiceNumber: data.invoiceNumber,
          orderId:       data.orderId        || '',
          customerName:  data.customerName   || (data.customer && data.customer.name) || (data.customerInfo && data.customerInfo.name) || '',
          mobileNumber:  data.mobileNumber   || (data.customer && data.customer.phone) || '',
          cashier:       data.cashier        || data.cashierName || '',
          cashierName:   data.cashierName    || data.cashier     || '',
          cashierRole:   data.cashierRole    || '',
          cashierEmail:  data.cashierEmail   || '',
          cashierId:     data.cashierId      || '',
          table:         data.table          || '',
          total:         data.total          || 0,
          orderType:     data.orderType      || 'dine-in',
          paymentMode:   data.paymentMode    || '',
          paymentStatus: 'pending',
          printCount:    1,
          printLabel:    'PRINT #1',
          printHistory:  [{ count: 1, label: 'PRINT #1', cashier: data.cashierName || data.cashier || '', ts: data.ts, tsIso: new Date(data.ts || Date.now()).toISOString() }],
          createdAt:     data.ts             || Date.now(),
          createdAtIso:  new Date(data.ts || Date.now()).toISOString(),
          status:        'ACTIVE',
        };
      }
      addOrUpdate(record);
    });

    // ── invoice:reprinted → update print count ─────────────────────────────
    eventBus.on('invoice:reprinted', function (data) {
      console.log('[REPRINT TRACK] ledger received invoice:reprinted — ' + (data && data.invoiceNumber));
      console.log('[LEDGER REPRINT UPDATE] processing — invoice=' + (data && data.invoiceNumber) + ' printCount=' + (data && data.printCount) + ' cashier=' + (data && data.cashier));
      if (!data || !data.invoiceNumber) return;

      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) {
        _warn('Reprint received for unknown invoice: ' + data.invoiceNumber);
        return;
      }

      // Fetch latest from InvoiceLifecycleManager if available
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (record) {
        addOrUpdate(record);
        // Phase 7H.3.A: always explicitly emit ledger:reprint_updated for UI refresh
        _emit('ledger:reprint_updated', { invoiceNumber: data.invoiceNumber, entry: findByInvoiceNo(data.invoiceNumber) });
      } else {
        // Patch in-memory entry directly
        entry.printCount  = data.printCount  || (entry.printCount + 1);
        entry.printLabel  = data.printLabel  || ('REPRINT #' + entry.printCount);
        entry.fraudFlag   = entry.printCount >= REPRINT_ALERT_THRESHOLD;
        var reprintTs     = data.ts || Date.now();
        entry.lastReprint = new Date(reprintTs).toISOString();
        entry.printHistory.push({
          count:   entry.printCount,
          label:   entry.printLabel,
          cashier: data.cashier || '',
          ts:      reprintTs,
          tsIso:   new Date(reprintTs).toISOString(),
        });
        entry._updatedAt = Date.now();
        _persist();
        _emit('ledger:reprint_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
      }

      if (entry.fraudFlag) {
        console.warn('[INVOICE LEDGER] ⚠️ Fraud flag raised — printCount=' + entry.printCount + ' invoice=' + data.invoiceNumber);
      }
    });

    // ── invoice:print_count_updated (Phase 7H.3.A new event — safety net) ──
    // This fires alongside invoice:reprinted. We guard against double-update
    // using a timestamp debounce on the entry's _updatedAt field.
    eventBus.on('invoice:print_count_updated', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;
      // If ledger was already updated within the last 500ms (by invoice:reprinted
      // handler above), skip to avoid duplicate persist/emit.
      if (entry._updatedAt && (Date.now() - entry._updatedAt) < 500) return;
      console.log('[LEDGER REPRINT UPDATE] invoice:print_count_updated safety-net — invoice=' + data.invoiceNumber);
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (record) addOrUpdate(record);
    });

    // ── invoice:voided → mark cancelled ───────────────────────────────────
    eventBus.on('invoice:voided', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      entry.invoiceStatus = INVOICE_STATUS.CANCELLED;
      entry.paymentStatus = 'cancelled';
      entry.voidReason    = data.reason  || '';
      entry.voidedBy      = data.cashier || '';
      entry.voidedAtIso   = new Date(data.ts || Date.now()).toISOString();
      entry._updatedAt    = Date.now();

      _persist();
      console.log('[INVOICE LEDGER] Invoice voided: ' + data.invoiceNumber);
      _emit('ledger:invoice_voided', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── invoice:linked (payment linked) → update payment info ─────────────
    eventBus.on('invoice:linked', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      if (data.paymentMode)   entry.paymentMode   = data.paymentMode;
      if (data.paymentStatus) entry.paymentStatus = data.paymentStatus;
      if (_isPaidStatus(data.paymentStatus)) entry.invoiceStatus = INVOICE_STATUS.PAID;
      entry._updatedAt = Date.now();

      _persist();
      console.log('[PAYMENT REFLECTION] Payment linked on ledger: ' + data.invoiceNumber + ' status=' + data.paymentStatus);
      _emit('ledger:payment_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── order:completed → mark paid ────────────────────────────────────────
    eventBus.on('order:completed', function (data) {
      if (!data || !data.orderId) return;
      var entry = findByOrderId(data.orderId);
      if (!entry) return;

      entry.paymentStatus  = 'paid';
      entry.invoiceStatus  = INVOICE_STATUS.PAID;
      if (data.paymentMode) entry.paymentMode = data.paymentMode;
      entry._updatedAt = Date.now();

      _persist();
      console.log('[PAYMENT REFLECTION] order:completed — ledger marked paid for orderId=' + data.orderId);
      _emit('ledger:payment_updated', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── order:cancelled → mark cancelled ───────────────────────────────────
    eventBus.on('order:cancelled', function (data) {
      if (!data || !data.orderId) return;
      var entry = findByOrderId(data.orderId);
      if (!entry) return;

      entry.invoiceStatus = INVOICE_STATUS.CANCELLED;
      entry.paymentStatus = 'cancelled';
      entry._updatedAt    = Date.now();

      _persist();
      _emit('ledger:invoice_voided', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── payment:success (Phase 7H.10) → mark ledger entry PAID with full lifecycle ──
    // FIX A (Phase 29 Ledger Bug): Also listen on 'PAYMENT_SUCCESS' (uppercase, legacy event
    // emitted by counter.js confirmSettlement for takeaway). Previously only 'payment:success'
    // (lowercase with colon) was handled — causing takeaway invoices to stay PENDING forever.
    function _applyPaidToEntry(entry, data) {
      var lc = data.paymentLifecycle;
      entry.paymentStatus   = 'paid';
      entry.invoiceStatus   = INVOICE_STATUS.PAID;
      entry.paidAmount      = lc ? lc.paidAmount    : (data.paidAmount || data.amount || 0);
      entry.pendingAmount   = lc ? lc.pendingAmount : 0;
      entry.totalAmount     = lc ? lc.totalAmount   : (data.totalAmount || data.amount || entry.amount || 0);
      entry.settledBy       = (lc && lc.settledBy)  || data.settledBy   || '';
      entry.settledAt       = (lc && lc.settledAt)  || data.ts          || Date.now();
      entry.paymentLifecycle = lc || null;
      if (data.payments && data.payments.length > 1) {
        entry.paymentMode = 'split';
      } else if (data.payments && data.payments[0]) {
        entry.paymentMode = data.payments[0].method || entry.paymentMode;
      } else if (data.paymentMethod) {
        entry.paymentMode = data.paymentMethod;
      }
      entry._updatedAt = Date.now();
      _persist();

      // ── FIX: Persist paymentStatus to MongoDB via InvoiceLifecycleManager ──
      // _persist() is a no-op (in-memory only). Without this call, MongoDB invoice
      // record's paymentStatus stays 'pending' forever → ledger shows 'pending'
      // after every page reload (rebuildFromList re-fetches from MongoDB).
      // PaymentLifecycleEngine does not exist, so we call linkPayment() directly here.
      if (entry.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(entry.invoiceNumber, {
            status:    'paid',
            mode:      entry.paymentMode   || '',
            amount:    entry.paidAmount    || 0,
            settledBy: entry.settledBy     || '',
            reference: (data.paymentLifecycle && data.paymentLifecycle.reference) || data.reference || '',
          });
        } catch (e) {
          console.warn('[PAYMENT REFLECTION] linkPayment() failed for ' + entry.invoiceNumber, e);
        }
      }
      // ── END FIX ─────────────────────────────────────────────────────────────

      console.log('[PAYMENT REFLECTION] ledger PAID — invoice=' + entry.invoiceNumber + ' orderId=' + (data.orderId || ''));
      _emit('ledger:payment_updated', { invoiceNumber: entry.invoiceNumber, entry: entry });
    }

    function _handlePaymentSuccess(data) {
      if (!data) return;
      var invNo = data.invoiceNumber;
      var entry = invNo ? findByInvoiceNo(invNo) : (data.orderId ? findByOrderId(data.orderId) : null);

      // ── FIX C (Takeaway Timing Race) ─────────────────────────────────────
      // payment:success may arrive BEFORE invoice:created has been processed
      // (printAndSave is async). Retry up to 8 times x 250ms = 2 seconds total.
      if (!entry) {
        var _retryCount = data._retryCount || 0;
        if (_retryCount < 8) {
          console.log('[PAYMENT REFLECTION] Entry not found (invoice=' + (invNo || 'none') + ' orderId=' + (data.orderId || 'none') + ') — retry ' + (_retryCount + 1) + '/8 in 250ms');
          var _retryData = Object.assign({}, data, { _retryCount: _retryCount + 1 });
          setTimeout(function () { _handlePaymentSuccess(_retryData); }, 250);
        } else {
          console.warn('[PAYMENT REFLECTION] Entry not found after 8 retries — invoice=' + (invNo || 'none') + ' orderId=' + (data.orderId || 'none') + ' — giving up');
        }
        return;
      }
      // ── END FIX C ─────────────────────────────────────────────────────────

      _applyPaidToEntry(entry, data);
    }

    eventBus.on('payment:success', _handlePaymentSuccess);
    // FIX A: PAYMENT_SUCCESS (uppercase) = legacy event from counter.js takeaway settlement
    eventBus.on('PAYMENT_SUCCESS', _handlePaymentSuccess);

    // ── payment:partial (Phase 7H.10) → mark ledger entry PARTIAL ────────
    eventBus.on('payment:partial', function (data) {
      if (!data) return;
      var invNo = data.invoiceNumber;
      var entry = invNo ? findByInvoiceNo(invNo) : (data.orderId ? findByOrderId(data.orderId) : null);
      if (!entry) return;
      var lc = data.paymentLifecycle;
      entry.paymentStatus  = 'partial';
      entry.invoiceStatus  = INVOICE_STATUS.PARTIAL;
      entry.paidAmount     = lc ? lc.paidAmount    : (data.paidAmount    || 0);
      entry.pendingAmount  = lc ? lc.pendingAmount : (data.pendingAmount || 0);
      entry.totalAmount    = lc ? lc.totalAmount   : (data.totalAmount   || entry.amount || 0);
      entry.paymentLifecycle = lc || null;
      entry._updatedAt     = Date.now();
      _persist();
      // FIX: Persist partial status to MongoDB
      if (entry.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(entry.invoiceNumber, {
            status: 'partial',
            mode:   entry.paymentMode || '',
            amount: entry.paidAmount  || 0,
          });
        } catch (e) {
          console.warn('[PARTIAL PAYMENT] linkPayment() failed for ' + entry.invoiceNumber, e);
        }
      }
      console.log('[PARTIAL PAYMENT] payment:partial -> ledger PARTIAL — invoice=' + (invNo || entry.invoiceNumber) + ' paid=Rs' + entry.paidAmount + ' remaining=Rs' + entry.pendingAmount);
      _emit('ledger:payment_updated', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── payment:refunded (Phase 7H.10) → mark ledger entry REFUNDED ───────
    eventBus.on('payment:refunded', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;
      entry.paymentStatus  = 'refunded';
      entry.invoiceStatus  = INVOICE_STATUS.REFUNDED;
      entry.refundedAt     = data.ts || Date.now();
      entry.refundReason   = data.reason || '';
      entry._updatedAt     = Date.now();
      _persist();
      // FIX: Persist refunded status to MongoDB
      if (data.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(data.invoiceNumber, {
            status: 'refunded',
            mode:   entry.paymentMode || '',
            amount: 0,
          });
        } catch (e) {
          console.warn('[PAYMENT LIFECYCLE] linkPayment() failed for refund — ' + data.invoiceNumber, e);
        }
      }
      console.log('[PAYMENT LIFECYCLE] Refund reflected in ledger — invoice=' + data.invoiceNumber);
      _emit('ledger:payment_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── payment:cancelled (Phase 7H.10) → mark ledger entry CANCELLED ─────
    eventBus.on('payment:cancelled', function (data) {
      if (!data) return;
      var invNo = data.invoiceNumber;
      var entry = invNo ? findByInvoiceNo(invNo) : (data.orderId ? findByOrderId(data.orderId) : null);
      if (!entry) return;
      entry.paymentStatus = 'cancelled';
      entry.invoiceStatus = INVOICE_STATUS.CANCELLED;
      entry._updatedAt    = Date.now();
      _persist();
      // FIX: Persist cancelled status to MongoDB
      if (entry.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(entry.invoiceNumber, {
            status: 'cancelled',
            mode:   entry.paymentMode || '',
            amount: 0,
          });
        } catch (e) {
          console.warn('[PAYMENT LIFECYCLE] linkPayment() failed for cancel — ' + entry.invoiceNumber, e);
        }
      }
      _emit('ledger:invoice_voided', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── fraud:flagged (Phase 7H.8) → enrich entry with risk level + fraud flags ──
    eventBus.on('fraud:flagged', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      entry.riskLevel   = data.riskLevel   || 'suspicious';
      entry.auditStatus = 'flagged';
      entry.fraudFlag   = true;

      // Append each new rule flag without duplicating
      var incoming = data.rules || [];
      if (!Array.isArray(entry.fraudFlags)) entry.fraudFlags = [];
      incoming.forEach(function (rule) {
        var exists = entry.fraudFlags.some(function (f) { return f.rule === rule.rule; });
        if (!exists) entry.fraudFlags.push(rule);
      });
      entry._updatedAt = Date.now();

      _persist();
      console.log('[FRAUD DETECT] Ledger enriched — invoice=' + data.invoiceNumber + ' riskLevel=' + entry.riskLevel + ' rules=' + JSON.stringify(incoming.map(function(r){return r.rule;})));
      _emit('ledger:invoice_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── fraud:print_blocked (Phase 7H.8) → mark audit status ──────────────
    eventBus.on('fraud:print_blocked', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      entry.auditStatus = 'blocked';
      if (!entry.fraudFlags) entry.fraudFlags = [];
      entry.fraudFlags.push({
        rule:   'PRINT_BLOCKED',
        reason: data.reason || 'Print blocked by fraud engine',
        ts:     data.ts     || Date.now(),
        tsIso:  new Date(data.ts || Date.now()).toISOString(),
      });
      entry._updatedAt = Date.now();

      _persist();
      console.log('[PRINT BLOCKED] Ledger blocked status set — invoice=' + data.invoiceNumber);
      _emit('ledger:invoice_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── bill:saved (fallback) ──────────────────────────────────────────────
    eventBus.on('bill:saved', function (data) {
      if (!data) return;
      // If InvoiceLifecycleManager already handled it via invoice:created,
      // addOrUpdate will be a no-op (same invoiceNumber → existing key updated).
      if (!data.invoiceNumber) return;
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (record) addOrUpdate(record);
    });

    _log('✅ Event listeners registered on existing eventBus.');
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.InvoiceLedgerManager = {
    _phase: '7H.11',

    // Core
    addOrUpdate:      addOrUpdate,
    getAll:           getAll,

    // Search
    search:           search,

    // Lookups
    findByInvoiceNo:  findByInvoiceNo,
    findByOrderId:    findByOrderId,

    // Stats
    getSummaryStats:  getSummaryStats,

    // Recovery
    rebuildIndex:     rebuildIndex,
    rebuildFromList:  rebuildFromList,

    // Diagnostics
    status:           status,

    // Constants
    INVOICE_STATUS:   INVOICE_STATUS,
    REPRINT_ALERT_THRESHOLD: REPRINT_ALERT_THRESHOLD,

    // Phase 36 — Multi-tenant migration utility
    migrateFromGlobalLedger: migrateFromGlobalLedger,
  };

  // ── Extend TF_EVENTS with ledger events ──────────────────────────────────
  if (typeof TF_EVENTS !== 'undefined') {
    TF_EVENTS.LEDGER_INVOICE_ADDED    = 'ledger:invoice_added';
    TF_EVENTS.LEDGER_INVOICE_UPDATED  = 'ledger:invoice_updated';
    TF_EVENTS.LEDGER_PAYMENT_UPDATED  = 'ledger:payment_updated';
    TF_EVENTS.LEDGER_REPRINT_UPDATED  = 'ledger:reprint_updated';
    TF_EVENTS.LEDGER_INVOICE_VOIDED   = 'ledger:invoice_voided';
    _log('TF_EVENTS extended with ledger events (Phase 7H.8).');
  }

  // migrateFromGlobalLedger — no-op in DB-primary mode (kept for API compatibility)
  function migrateFromGlobalLedger() {
    _log('[LEDGER MIGRATION] Skipped — system is now DB-primary. Ledger is in-memory only.');
  }

  // ── Bootstrap ─────────────────────────────────────────────────────────────
  // _init() sets up event listeners. Data comes via rebuildFromList() called
  // by InvoiceLifecycleManager.syncFromServer() on startup.
  _init();

  // Also register tenant-ready callback for restaurant-switch support
  if (typeof _tfWhenRestaurantReady === 'function') {
    _tfWhenRestaurantReady(function (rid) {
      _reinitForTenant(rid);
    });
  }

  _log('✅ InvoiceLedgerManager loaded — DB-primary, in-memory only, zero localStorage.');

}(window));