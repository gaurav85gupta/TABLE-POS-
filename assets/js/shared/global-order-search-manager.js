// ═══════════════════════════════════════════════════════════════════════════
//  shared/global-order-search-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7H.5 — Global Order Search Engine
//
//  WHAT THIS FILE IS:
//    Enterprise-grade centralized search runtime connected to:
//      ✅ Dashboard (primary search bar)
//      ✅ Invoice Ledger (secondary search access)
//      ✅ Order Lifecycle Engine (live index updates)
//      ✅ Payment Runtime (payment status / mode search)
//      ✅ Customer Runtime (name / mobile search)
//
//  ARCHITECTURE:
//    ┌─────────────────────────────────────────────────────────────┐
//    │   SETTINGS → BILLING   (Configuration Layer)                │
//    │   ADMIN → BILLING → INVOICE LEDGER   (Audit Layer)         │
//    │   DASHBOARD   (Live Ops + Global Search Layer)   ← THIS    │
//    └─────────────────────────────────────────────────────────────┘
//
//  SEARCH CAPABILITIES:
//    ✅ Order ID (exact + partial)
//    ✅ Invoice No (prefix + exact)
//    ✅ Customer Name (partial)
//    ✅ Mobile Number (partial)
//    ✅ Table (exact)
//    ✅ Cashier (partial)
//    ✅ Amount (numeric)
//    ✅ Date / Date Range
//    ✅ Payment Mode
//    ✅ Payment Status
//
//  INDEXING STRATEGY:
//    Dual-source index:
//      1. InvoiceLedgerManager   → finalized invoices (localStorage tf_ledger_index)
//      2. window.allOrders / orderMap → live API orders (dashboard runtime)
//    Index is rebuilt on demand + updated on every lifecycle event.
//    O(1) invoice/order lookup via hash maps.
//    Full-text search via in-memory array scan (lightweight, Electron-safe).
//
//  EVENT PIPELINE (uses existing eventBus — zero new infra):
//    Listens:
//      ledger:invoice_added     → re-index single entry
//      ledger:invoice_updated   → re-index single entry
//      ledger:payment_updated   → re-index single entry
//      ledger:reprint_updated   → re-index single entry
//      ledger:invoice_voided    → re-index single entry
//      order:saved              → re-index after PRINT & SAVE
//      order:completed          → re-index after settlement
//      order:cancelled          → re-index after void
//      bill:reprinted           → re-index after reprint
//
//    Emits:
//      search:index_updated     → dashboard refresh
//      search:query_executed    → debug / analytics
//      search:invoice_found     → single invoice lookup resolved
//      search:order_found       → single order lookup resolved
//
//  DUPLICATE PREVENTION:
//    ✅ Single global instance guard (_phase = '7H.5')
//    ✅ eventBus listeners registered only once
//    ✅ In-memory dedup via invoiceNumber + orderId maps
//
//  PUBLIC API:
//    GlobalOrderSearchManager.search(query, filters)     → SearchResult[]
//    GlobalOrderSearchManager.findByInvoiceNo(no)        → SearchResult | null
//    GlobalOrderSearchManager.findByOrderId(id)          → SearchResult | null
//    GlobalOrderSearchManager.rebuildIndex()             → void
//    GlobalOrderSearchManager.ingestLedgerEntry(entry)   → void
//    GlobalOrderSearchManager.ingestOrder(order)         → void
//    GlobalOrderSearchManager.status()                   → DiagnosticObject
//
//  LOAD ORDER:
//    1. shared/eventbus.js
//    2. shared/invoice-ledger-manager.js
//    3. shared/global-order-search-manager.js   ← this file
//    4. dashboard.js
//
//  PERFORMANCE RULES:
//    ✅ No full-table scans on hot path (hash map lookups)
//    ✅ Full-text scan only on query (in-memory, no DOM)
//    ✅ Debounced index rebuild after bulk events
//    ✅ Electron-safe (no Worker, no WebSocket, no canvas)
//    ✅ Zero memory leaks — no retained DOM references
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.GlobalOrderSearchManager && global.GlobalOrderSearchManager._phase === '7H.5') {
    console.log('[GLOBAL SEARCH] Already loaded (Phase 7H.5) — skipping re-init.');
    return;
  }

  // ─── Logging helpers ──────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[GLOBAL SEARCH] ' + msg, data);
    else console.log('[GLOBAL SEARCH] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[GLOBAL SEARCH] ' + msg, data);
    else console.warn('[GLOBAL SEARCH] ' + msg);
  }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('emit failed for ' + event, e); }
    }
  }

  // ─── Internal index ───────────────────────────────────────────────────────
  //  _entries   — unified SearchResult[]
  //  _invMap    — { invoiceNumber → index }   O(1) lookup
  //  _orderMap  — { orderId → index }          O(1) lookup

  var _entries  = [];
  var _invMap   = {};
  var _orderMap = {};
  var _initDone = false;
  var _rebuildTimer = null;

  // ─── SearchResult shape ───────────────────────────────────────────────────

  /**
   * Build a unified SearchResult from a LedgerEntry (from InvoiceLedgerManager).
   * @param {object} e  LedgerEntry
   * @returns {SearchResult}
   */
  function _fromLedger(e) {
    return {
      // ── Identifiers ──────────────────────────────────────────────────────
      invoiceNumber:  e.invoiceNumber  || '',
      orderId:        e.orderId        || '',

      // ── Customer ─────────────────────────────────────────────────────────
      customerName:   e.customerName   || '',
      mobileNumber:   e.mobileNumber   || '',

      // ── Order info ────────────────────────────────────────────────────────
      orderType:      e.orderType      || '',
      table:          e.table          || '',
      cashier:        e.cashier        || '',

      // ── Financials ────────────────────────────────────────────────────────
      amount:         e.amount         || 0,
      paymentStatus:  e.paymentStatus  || 'pending',
      paymentMode:    e.paymentMode    || '',
      invoiceStatus:  e.invoiceStatus  || '',

      // ── Print audit ───────────────────────────────────────────────────────
      printCount:     e.printCount     || 1,
      printLabel:     e.printLabel     || 'PRINT #1',
      fraudFlag:      e.fraudFlag      || false,
      lastReprint:    e.lastReprint    || null,
      printHistory:   e.printHistory   || [],

      // ── Settlement / audit ────────────────────────────────────────────────
      settlementHistory: e.settlementHistory || [],
      auditTrail:     e.auditTrail     || [],
      paymentHistory: e.paymentHistory || [],
      refundHistory:  e.refundHistory  || [],

      // ── Timestamps ───────────────────────────────────────────────────────
      createdAt:      e.createdAt      || 0,
      createdAtIso:   e.createdAtIso   || '',

      // ── Source ────────────────────────────────────────────────────────────
      _source:        'ledger',
    };
  }

  /**
   * Build a unified SearchResult from a raw API order (window.allOrders entry).
   * @param {object} o  Raw order object from API
   * @returns {SearchResult}
   */
  function _fromApiOrder(o) {
    var orderId  = (o['order id'] || o['order_id'] || o.orderId || '').toString().trim();
    var ts = o['order_time'] || o['order time'] || o.created_at || o.createdAt || 0;
    var createdAt = ts ? (new Date(ts.toString().replace(/^="|"$/g,'').trim())).getTime() : 0;
    if (isNaN(createdAt)) createdAt = 0;

    var total = parseFloat(o['total_bill'] || o['total bill'] || o.total || 0) || 0;
    var payStatus = (o['payment status'] || o.paymentStatus || 'pending').trim().toLowerCase();

    return {
      invoiceNumber:  o.invoiceNumber  || o['invoice_no'] || o['invoice no'] || '',
      orderId:        orderId,
      customerName:   o.name           || o.customerName  || '',
      mobileNumber:   (o.contact       || o.mobileNumber  || o.phone || '').toString(),
      orderType:      (o['order_type'] || o.orderType || 'dine-in').toLowerCase(),
      table:          (o['table number'] || o.table || '').toString(),
      cashier:        o.cashier || o.cashierName || '',
      amount:         total,
      paymentStatus:  payStatus,
      paymentMode:    (o['payment method'] || o.paymentMode || '').toLowerCase(),
      invoiceStatus:  payStatus === 'paid' ? 'paid' : 'saved',
      printCount:     parseInt(o.printCount || 0, 10),
      printLabel:     o.printLabel || '',
      fraudFlag:      false,
      lastReprint:    null,
      printHistory:   [],
      settlementHistory: [],
      auditTrail:     [],
      paymentHistory: [],
      refundHistory:  [],
      createdAt:      createdAt,
      createdAtIso:   createdAt ? new Date(createdAt).toISOString() : '',
      _source:        'api',
      _raw:           o,
    };
  }

  // ─── Upsert single entry ──────────────────────────────────────────────────

  function _upsert(result) {
    if (!result) return;
    var invKey   = result.invoiceNumber;
    var orderKey = result.orderId;

    // Prefer ledger entries over API entries (ledger has more data)
    if (invKey) {
      var existing = (typeof _invMap[invKey] === 'number') ? _entries[_invMap[invKey]] : null;
      if (existing && existing._source === 'ledger' && result._source === 'api') {
        // ledger entry wins — just patch missing fields
        if (!existing.orderId && orderKey) {
          existing.orderId = orderKey;
          _orderMap[orderKey] = _invMap[invKey];
        }
        return;
      }
      if (typeof _invMap[invKey] === 'number') {
        _entries[_invMap[invKey]] = result;
        if (orderKey) _orderMap[orderKey] = _invMap[invKey];
        return;
      }
      // New entry
      var idx = _entries.length;
      _entries.push(result);
      _invMap[invKey] = idx;
      if (orderKey) _orderMap[orderKey] = idx;
      return;
    }

    if (orderKey) {
      if (typeof _orderMap[orderKey] === 'number') {
        var ex2 = _entries[_orderMap[orderKey]];
        // Ledger entry wins
        if (ex2 && ex2._source === 'ledger' && result._source === 'api') return;
        _entries[_orderMap[orderKey]] = result;
        return;
      }
      var idx2 = _entries.length;
      _entries.push(result);
      _orderMap[orderKey] = idx2;
    }
  }

  // ─── Ingest helpers (public) ──────────────────────────────────────────────

  /**
   * Ingest a LedgerEntry from InvoiceLedgerManager.
   * @param {object} entry  LedgerEntry
   */
  function ingestLedgerEntry(entry) {
    if (!entry || !entry.invoiceNumber) return;
    _upsert(_fromLedger(entry));
    console.log('[SEARCH INDEX] Ledger entry ingested: ' + entry.invoiceNumber);
  }

  /**
   * Ingest a raw API order object.
   * @param {object} order  Raw API order
   */
  function ingestOrder(order) {
    if (!order) return;
    var orderId = (order['order id'] || order['order_id'] || order.orderId || '').toString().trim();
    if (!orderId) return;
    _upsert(_fromApiOrder(order));
  }

  // ─── Rebuild index ────────────────────────────────────────────────────────

  /**
   * Full index rebuild from:
   *   1. InvoiceLedgerManager.getAll()  (finalized invoices)
   *   2. window.allOrders               (live dashboard orders)
   *
   * Debounced — safe to call rapidly after bulk events.
   * @param {boolean} [immediate=false]  skip debounce
   */
  function rebuildIndex(immediate) {
    if (!immediate) {
      if (_rebuildTimer) clearTimeout(_rebuildTimer);
      _rebuildTimer = setTimeout(function () { rebuildIndex(true); }, 200);
      return;
    }

    _log('rebuildIndex() — rebuilding from ledger + API orders…');

    _entries  = [];
    _invMap   = {};
    _orderMap = {};

    // 1. InvoiceLedgerManager
    if (typeof InvoiceLedgerManager !== 'undefined' && typeof InvoiceLedgerManager.getAll === 'function') {
      var ledgerEntries = InvoiceLedgerManager.getAll();
      for (var i = 0; i < ledgerEntries.length; i++) {
        _upsert(_fromLedger(ledgerEntries[i]));
      }
      _log('Ledger entries indexed: ' + ledgerEntries.length);
    } else {
      _warn('InvoiceLedgerManager not available — ledger entries skipped.');
    }

    // 2. window.allOrders (live dashboard orders)
    if (Array.isArray(window.allOrders)) {
      var apiCount = 0;
      for (var j = 0; j < window.allOrders.length; j++) {
        _upsert(_fromApiOrder(window.allOrders[j]));
        apiCount++;
      }
      _log('API orders indexed: ' + apiCount);
    }

    // 3. window.orderMap (keyed by orderId)
    if (window.orderMap && typeof window.orderMap === 'object') {
      var keys = Object.keys(window.orderMap);
      for (var k = 0; k < keys.length; k++) {
        _upsert(_fromApiOrder(window.orderMap[keys[k]]));
      }
    }

    _log('Index ready — total entries: ' + _entries.length);
    _emit('search:index_updated', { total: _entries.length });
  }

  // ─── Search engine ────────────────────────────────────────────────────────

  /**
   * Execute a search against the unified index.
   *
   * @param {string} query   — free-text (matches invoiceNumber, orderId, customer,
   *                           mobile, table, cashier, amount, paymentMode)
   * @param {object} [filters] — {
   *   dateFrom:       ISO string (YYYY-MM-DD)
   *   dateTo:         ISO string (YYYY-MM-DD)
   *   cashier:        string
   *   paymentMode:    string
   *   invoiceStatus:  string
   *   orderType:      string
   *   paymentStatus:  string   ('paid' | 'pending')
   *   reprints:       boolean  (only reprinted)
   *   fraudOnly:      boolean  (only fraud-flagged)
   * }
   * @returns {SearchResult[]}  newest-first, max 200
   */
  function search(query, filters) {
    var q = (query || '').toLowerCase().trim();
    var f = filters || {};

    var from = f.dateFrom ? new Date(f.dateFrom).getTime()              : 0;
    var to   = f.dateTo   ? new Date(f.dateTo + 'T23:59:59').getTime()  : Infinity;

    var results = [];

    for (var i = 0; i < _entries.length; i++) {
      var e = _entries[i];
      if (!e) continue;

      // ── Date range ───────────────────────────────────────────────────────
      if (e.createdAt && (e.createdAt < from || e.createdAt > to)) continue;

      // ── Dropdown filters ─────────────────────────────────────────────────
      if (f.cashier       && (e.cashier || '').toLowerCase()       !== f.cashier.toLowerCase())       continue;
      if (f.paymentMode   && (e.paymentMode || '').toLowerCase()   !== f.paymentMode.toLowerCase())   continue;
      if (f.invoiceStatus && e.invoiceStatus                        !== f.invoiceStatus)               continue;
      if (f.orderType     && (e.orderType || '').toLowerCase()     !== f.orderType.toLowerCase())     continue;
      if (f.paymentStatus && e.paymentStatus                        !== f.paymentStatus)               continue;
      if (f.reprints      && e.printCount < 2)                                                        continue;
      if (f.fraudOnly     && !e.fraudFlag)                                                            continue;

      // ── Text search ──────────────────────────────────────────────────────
      if (q) {
        var haystack = [
          e.invoiceNumber,
          e.orderId,
          e.customerName,
          e.mobileNumber,
          e.cashier,
          e.table,
          String(e.amount || ''),
          e.paymentMode,
          e.orderType,
        ].join(' ').toLowerCase();

        if (haystack.indexOf(q) === -1) continue;
      }

      results.push(e);
    }

    // Sort newest first; cap at 200 for performance
    results.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    if (results.length > 200) results.length = 200;

    _emit('search:query_executed', { query: query, filters: f, hits: results.length });
    console.log('[SEARCH RESULT] query="' + (query || '') + '" hits=' + results.length);

    return results;
  }

  // ─── Direct lookups ───────────────────────────────────────────────────────

  /**
   * O(1) lookup by exact invoice number.
   * @param {string} invoiceNumber
   * @returns {SearchResult|null}
   */
  function findByInvoiceNo(invoiceNumber) {
    if (!invoiceNumber) return null;
    var idx = _invMap[invoiceNumber];
    var result = (typeof idx === 'number') ? _entries[idx] : null;

    // Also try InvoiceLedgerManager as authoritative fallback
    if (!result && typeof InvoiceLedgerManager !== 'undefined' && typeof InvoiceLedgerManager.findByInvoiceNo === 'function') {
      var ledgerEntry = InvoiceLedgerManager.findByInvoiceNo(invoiceNumber);
      if (ledgerEntry) {
        ingestLedgerEntry(ledgerEntry);
        result = _entries[_invMap[invoiceNumber]];
      }
    }

    if (result) {
      console.log('[INVOICE LOOKUP] Found: ' + invoiceNumber);
      _emit('search:invoice_found', { invoiceNumber: invoiceNumber, result: result });
    } else {
      console.log('[INVOICE LOOKUP] Not found: ' + invoiceNumber);
    }

    return result || null;
  }

  /**
   * O(1) lookup by exact order ID.
   * @param {string} orderId
   * @returns {SearchResult|null}
   */
  function findByOrderId(orderId) {
    if (!orderId) return null;
    var idx = _orderMap[orderId];
    var result = (typeof idx === 'number') ? _entries[idx] : null;

    // Fallback: InvoiceLedgerManager
    if (!result && typeof InvoiceLedgerManager !== 'undefined' && typeof InvoiceLedgerManager.findByOrderId === 'function') {
      var ledgerEntry = InvoiceLedgerManager.findByOrderId(orderId);
      if (ledgerEntry) {
        ingestLedgerEntry(ledgerEntry);
        result = _entries[_orderMap[orderId]];
      }
    }

    // Fallback: window.orderMap
    if (!result && window.orderMap && window.orderMap[orderId]) {
      ingestOrder(window.orderMap[orderId]);
      result = _entries[_orderMap[orderId]];
    }

    if (result) {
      console.log('[ORDER LOOKUP] Found: ' + orderId);
      _emit('search:order_found', { orderId: orderId, result: result });
    } else {
      console.log('[ORDER LOOKUP] Not found: ' + orderId);
    }

    return result || null;
  }

  // ─── EventBus integration ─────────────────────────────────────────────────

  var _listenersRegistered = false;

  function _registerEventListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined' || typeof eventBus.on !== 'function') {
      _warn('eventBus not available — retrying in 500 ms…');
      setTimeout(_registerEventListeners, 500);
      return;
    }
    _listenersRegistered = true;

    var _handleLedgerChange = function (payload) {
      if (payload && payload.entry) {
        ingestLedgerEntry(payload.entry);
        _emit('search:index_updated', { invoiceNumber: payload.invoiceNumber });
      } else {
        rebuildIndex();
      }
    };

    // Ledger events
    eventBus.on('ledger:invoice_added',   _handleLedgerChange);
    eventBus.on('ledger:invoice_updated', _handleLedgerChange);
    eventBus.on('ledger:payment_updated', _handleLedgerChange);
    eventBus.on('ledger:reprint_updated', _handleLedgerChange);
    eventBus.on('ledger:invoice_voided',  _handleLedgerChange);

    // Order lifecycle events
    eventBus.on('order:saved',      function () { rebuildIndex(); });
    eventBus.on('order:completed',  function () { rebuildIndex(); });
    eventBus.on('order:cancelled',  function () { rebuildIndex(); });
    eventBus.on('bill:reprinted',   function () { rebuildIndex(); });

    _log('✅ EventBus listeners registered (Phase 7H.5).');
  }

  // ─── Diagnostic ──────────────────────────────────────────────────────────

  function status() {
    return {
      phase:         '7H.5',
      totalEntries:  _entries.length,
      invoiceKeys:   Object.keys(_invMap).length,
      orderKeys:     Object.keys(_orderMap).length,
      initDone:      _initDone,
      listenersReady: _listenersRegistered,
    };
  }

  // ─── Initialise ──────────────────────────────────────────────────────────

  function _init() {
    if (_initDone) return;
    _initDone = true;

    _registerEventListeners();

    // Defer initial index build until DOM is ready (allOrders may not exist yet)
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { rebuildIndex(true); });
    } else {
      // DOMContentLoaded already fired — build after a short tick so
      // InvoiceLedgerManager has had a chance to hydrate its storage
      setTimeout(function () { rebuildIndex(true); }, 300);
    }

    _log('✅ GlobalOrderSearchManager initialized (Phase 7H.5).');
  }

  // ─── Expose globally ─────────────────────────────────────────────────────

  var GlobalOrderSearchManager = {
    _phase:             '7H.5',
    search:             search,
    findByInvoiceNo:    findByInvoiceNo,
    findByOrderId:      findByOrderId,
    rebuildIndex:       rebuildIndex,
    ingestLedgerEntry:  ingestLedgerEntry,
    ingestOrder:        ingestOrder,
    status:             status,
  };

  global.GlobalOrderSearchManager = GlobalOrderSearchManager;

  _init();

}(window));
