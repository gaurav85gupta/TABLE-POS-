// ═══════════════════════════════════════════════════════════════════════════
//  shared/print-sequence-manager.js — TableFlow Phase 7H.3
//  Print Sequence & Reprint Tracking System
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Enterprise-grade print audit layer.  Every bill print and reprint is
//  tracked with full cashier identity, timestamp, device context, and
//  print type — enabling fraud prevention, cashier monitoring, and
//  owner-level audit transparency.
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//  PrintSequenceManager is a thin coordination facade.
//  The authoritative 3-layer record lives in InvoiceLifecycleManager:
//
//    Layer 1  — orderId          (internal tracking)
//    Layer 2  — invoiceNumber    (customer-facing, sequential, permanent)
//    Layer 3  — printSequence    (THIS module — PRINT #1, REPRINT #2 …)
//
//  PrintSequenceManager:
//    • Provides the canonical entry point for ALL bill print / reprint calls
//    • Delegates storage + event emission to InvoiceLifecycleManager
//    • Adds print type, device context, and temp-print tracking
//    • Emits the four Phase 7H.3 events over the existing eventBus
//    • Never generates a new invoice number for reprints
//    • Never affects revenue, reports, analytics, or intelligence
//
//  PRINT TYPES
//  ─────────────────────────────────────────────────────────────────────────
//    'first_print'    — initial bill print after order is finalized
//    'reprint'        — subsequent print of the same finalized invoice
//    'temp_print'     — PRINT ONLY flow (no invoice number, tracked separately)
//    'customer_copy'  — explicit customer copy (future use)
//    'kitchen_copy'   — explicit kitchen copy (future use)
//    'duplicate_copy' — explicit duplicate copy (future use)
//
//  PRINT LABEL RULES
//  ─────────────────────────────────────────────────────────────────────────
//    First print:     PRINT #1
//    Second print:    REPRINT #2
//    Nth print:       REPRINT #N
//
//  Labels appear on the printed bill — visible for owner audit but styled
//  to be non-intrusive.
//
//  EVENT PIPELINE  (all via existing eventBus — no duplicate event system)
//  ─────────────────────────────────────────────────────────────────────────
//    invoice:printed            — first print of a finalized invoice
//    invoice:reprinted          — reprint recorded (no new invoice, no revenue)
//    invoice:print_count_updated — any print action incremented the counter
//    invoice:audit_updated      — audit trail updated (print + cashier logged)
//
//  TEMP PRINT TRACKING (PRINT ONLY flow)
//  ─────────────────────────────────────────────────────────────────────────
//  Print-Only bills are NOT finalized invoices.  They are tracked in a
//  separate lightweight ledger (tf_temp_print_*) so the owner can see
//  them, but they never affect the invoice sequence.
//
//  CASHIER AUDIT
//  ─────────────────────────────────────────────────────────────────────────
//  Every print action records:
//    • cashier name / userId
//    • terminal / device hint (window.location.hostname + userAgent prefix)
//    • timestamp (epoch + ISO)
//    • print type
//    • print label (PRINT #N / REPRINT #N)
//
//  REPRINT SECURITY  (future-ready hooks)
//  ─────────────────────────────────────────────────────────────────────────
//    • beforeReprint(ctx) hook — attach manager-approval / PIN verification
//    • reprintReason field in every reprint record
//    • Suspicious-reprint detector: fires 'invoice:reprint_flagged' when
//      count exceeds REPRINT_ALERT_THRESHOLD (default 3) for a single invoice
//
//  REVENUE SAFETY
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ recordReprint()  → NEVER affects revenue, reports, analytics, intelligence
//  ✅ recordTempPrint()→ NEVER creates a finalized invoice sequence slot
//  ✅ Cancelled invoices retain full print history (audit-permanent)
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//    1. shared/eventbus.js
//    2. shared/auth.js
//    3. shared/billing-config-manager.js
//    4. shared/invoice-lifecycle-manager.js
//    5. shared/print-sequence-manager.js  ← this file
//    6. shared/print-helpers.js
//    7. counter.js / dashboard.js
//
//  USAGE
//  ─────────────────────────────────────────────────────────────────────────
//
//  // After finalized save — first print:
//  PrintSequenceManager.recordFirstPrint({
//    invoiceNumber: record.invoiceNumber,
//    orderId:       record.orderId,
//    cashier:       currentUserName,
//    printType:     'first_print',
//  });
//
//  // Reprint button:
//  PrintSequenceManager.recordReprint({
//    invoiceNumber: record.invoiceNumber,  // or orderId — auto-resolved
//    orderId:       ctx.orderId,
//    cashier:       currentUserName,
//    reason:        'customer request',   // optional, future-ready
//  });
//
//  // PRINT ONLY (temp bill):
//  PrintSequenceManager.recordTempPrint({
//    orderId:   ctx.orderId || ctx.billNumber,
//    cashier:   currentUserName,
//    printType: 'temp_print',
//  });
//
//  // Get current print label (for stamping bill):
//  var label = PrintSequenceManager.getPrintLabel(invoiceNumber);
//  // → 'PRINT #1' | 'REPRINT #3'
//
//  // Get full audit trail:
//  var trail = PrintSequenceManager.getAuditTrail(invoiceNumber);
//
//  // Owner: detect suspicious reprint activity:
//  var flags = PrintSequenceManager.getReprintFlags({ minCount: 3 });
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ─────────────────────────────────────────
  if (global.PrintSequenceManager && global.PrintSequenceManager._phase === '7H.3') {
    console.log('[PrintSequence] Already loaded (Phase 7H.3) — skipping re-init.');
    return;
  }

  // ── Constants ─────────────────────────────────────────────────────────────

  var PHASE = '7H.3';

  // Reprint count threshold — fire 'invoice:reprint_flagged' for owner audit
  var REPRINT_ALERT_THRESHOLD = 3;

  // Temp print storage prefix (PRINT ONLY flow — separate from invoice ledger)
  var TEMP_PREFIX = 'tf_temp_print_';

  // Valid print types
  var PRINT_TYPES = {
    FIRST_PRINT:     'first_print',
    REPRINT:         'reprint',
    TEMP_PRINT:      'temp_print',
    CUSTOMER_COPY:   'customer_copy',
    KITCHEN_COPY:    'kitchen_copy',
    DUPLICATE_COPY:  'duplicate_copy',
  };

  // ── Logging helpers ────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) {
      console.log('[PRINT SEQUENCE] ' + msg, data);
    } else {
      console.log('[PRINT SEQUENCE] ' + msg);
    }
  }

  function _warn(msg, data) {
    if (data !== undefined) {
      console.warn('[PRINT SEQUENCE] ' + msg, data);
    } else {
      console.warn('[PRINT SEQUENCE] ' + msg);
    }
  }

  // ── EventBus bridge ────────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload); } catch (e) {
        _warn('EventBus emit failed for ' + event, e);
      }
    }
  }

  // ── Cashier / device identity ──────────────────────────────────────────────

  function _getCurrentCashier() {
    try {
      var name = localStorage.getItem('userName') || localStorage.getItem('tf_username') || '';
      if (name) return name;
      var raw = localStorage.getItem('tf_user');
      if (raw) {
        var u = JSON.parse(raw);
        return (u && (u.name || u.userId || u.email)) || 'unknown';
      }
    } catch (e) {}
    return 'unknown';
  }

  function _getDeviceHint() {
    try {
      var host = window.location.hostname || 'local';
      var ua   = (navigator.userAgent || '').substring(0, 40);
      return host + ' | ' + ua;
    } catch (e) {
      return 'unknown-device';
    }
  }

  // ── InvoiceLifecycleManager safety wrapper ─────────────────────────────────

  function _ilm() {
    if (typeof InvoiceLifecycleManager !== 'undefined') return InvoiceLifecycleManager;
    _warn('InvoiceLifecycleManager not loaded — print record may be incomplete');
    return null;
  }

  // ── Temp print ledger (PRINT ONLY flow) ───────────────────────────────────

  var _tempPrintCounter = 0;  // session-level fallback

  function _saveTempPrint(entry) {
    var key = TEMP_PREFIX + entry.orderId + '_' + Date.now();
    try {
      localStorage.setItem(key, JSON.stringify(entry));
    } catch (e) {
      _warn('Failed to persist temp print entry', e);
    }
  }

  function _getTempPrintHistory(orderId) {
    var results = [];
    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf(TEMP_PREFIX + orderId + '_') !== 0) continue;
        try {
          var r = JSON.parse(localStorage.getItem(k));
          if (r) results.push(r);
        } catch (e) {}
      }
    } catch (e) {}
    results.sort(function(a, b) { return (a.ts || 0) - (b.ts || 0); });
    return results;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * recordFirstPrint(ctx)
   *
   * Called after a finalized bill is printed for the first time.
   * InvoiceLifecycleManager.createInvoice() already sets printCount = 1 and
   * emits invoice:printed — this method enriches the record with device
   * context and emits the Phase 7H.3 audit events.
   *
   * SAFE to call even if InvoiceLifecycleManager already created the record
   * (idempotent on the ILM side).
   *
   * @param {object} ctx
   *   ctx.invoiceNumber  {string}  — from InvoiceLifecycleManager record
   *   ctx.orderId        {string}  — optional; used for lookup if no invoiceNumber
   *   ctx.cashier        {string}  — optional; falls back to current user
   *   ctx.printType      {string}  — optional; defaults to 'first_print'
   * @returns {object|null}  invoice record from ILM, or null
   */
  function recordFirstPrint(ctx) {
    ctx = ctx || {};
    var cashier   = ctx.cashier   || _getCurrentCashier();
    var printType = ctx.printType || PRINT_TYPES.FIRST_PRINT;
    var now       = Date.now();

    var invoiceNumber = ctx.invoiceNumber;
    var orderId       = ctx.orderId;

    // Resolve invoiceNumber from orderId if missing
    var ilm = _ilm();
    if (!invoiceNumber && orderId && ilm) {
      invoiceNumber = ilm.getInvoiceNumber(orderId);
    }

    console.log('[PRINT SEQUENCE] PRINT #1 — invoice=' + (invoiceNumber || 'n/a') + ' orderId=' + (orderId || 'n/a') + ' cashier=' + cashier);
    console.log('[PRINT COUNT] 1');
    console.log('[CASHIER PRINT] ' + cashier + ' printed invoice=' + (invoiceNumber || orderId));
    console.log('[PRINT AUDIT] type=' + printType + ' device=' + _getDeviceHint());

    var record = null;
    if (invoiceNumber && ilm) {
      record = ilm.findByInvoiceNumber(invoiceNumber);
    }

    var auditEntry = {
      action:        'first_print',
      printType:     printType,
      printLabel:    'PRINT #1',
      printCount:    1,
      invoiceNumber: invoiceNumber || '',
      orderId:       orderId       || (record && record.orderId) || '',
      cashier:       cashier,
      device:        _getDeviceHint(),
      ts:            now,
      tsIso:         new Date(now).toISOString(),
    };

    // Emit Phase 7H.3 audit events (ILM already emitted invoice:printed)
    _emit('invoice:print_count_updated', {
      invoiceNumber: invoiceNumber || '',
      orderId:       auditEntry.orderId,
      printCount:    1,
      printLabel:    'PRINT #1',
      cashier:       cashier,
      printType:     printType,
      ts:            now,
    });
    _emit('invoice:audit_updated', auditEntry);

    _log('✅ First print recorded — ' + (invoiceNumber || orderId));
    return record;
  }

  /**
   * recordReprint(ctx)
   *
   * Called whenever a finalized bill is reprinted.
   * Delegates to InvoiceLifecycleManager.recordReprint() which increments
   * Layer 3 print count and emits invoice:reprinted.
   *
   * ⚠ NEVER generates a new invoice number.
   * ⚠ NEVER affects revenue, reports, analytics, or intelligence.
   *
   * @param {object} ctx
   *   ctx.invoiceNumber  {string}  — preferred; resolves from orderId if absent
   *   ctx.orderId        {string}  — used as fallback lookup
   *   ctx.cashier        {string}  — optional; falls back to current user
   *   ctx.reason         {string}  — optional; logged for future approval flow
   *   ctx.printType      {string}  — optional; defaults to 'reprint'
   * @returns {object|null}  updated invoice record, or null
   */
  function recordReprint(ctx) {
    ctx = ctx || {};
    var cashier   = ctx.cashier   || _getCurrentCashier();
    var printType = ctx.printType || PRINT_TYPES.REPRINT;
    var reason    = ctx.reason    || '';
    var now       = Date.now();

    var invoiceNumber = ctx.invoiceNumber;
    var orderId       = ctx.orderId;

    var ilm = _ilm();

    // Resolve invoiceNumber from orderId
    if (!invoiceNumber && orderId && ilm) {
      invoiceNumber = ilm.getInvoiceNumber(orderId);
    }

    if (!invoiceNumber) {
      _warn('recordReprint() — cannot resolve invoiceNumber (ctx.invoiceNumber and ctx.orderId both missing or unresolvable)');
      return null;
    }

    // Delegate to InvoiceLifecycleManager
    var record = null;
    if (ilm) {
      record = ilm.recordReprint(invoiceNumber, cashier);
    }

    var count = record ? record.printCount : '?';
    var label = record ? record.printLabel : ('REPRINT');

    console.log('[REPRINT TRACK] ' + label + ' — invoice=' + invoiceNumber + ' cashier=' + cashier);
    console.log('[PRINT COUNT] ' + count);
    console.log('[CASHIER PRINT] ' + cashier + ' reprinted invoice=' + invoiceNumber);
    console.log('[PRINT AUDIT] type=' + printType + ' reason="' + reason + '" device=' + _getDeviceHint());

    var auditEntry = {
      action:        'reprint',
      printType:     printType,
      printLabel:    label,
      printCount:    count,
      invoiceNumber: invoiceNumber,
      orderId:       orderId || (record && record.orderId) || '',
      cashier:       cashier,
      reason:        reason,
      device:        _getDeviceHint(),
      ts:            now,
      tsIso:         new Date(now).toISOString(),
    };

    // Emit Phase 7H.3 audit events (ILM already emitted invoice:reprinted)
    _emit('invoice:print_count_updated', {
      invoiceNumber: invoiceNumber,
      orderId:       auditEntry.orderId,
      printCount:    count,
      printLabel:    label,
      cashier:       cashier,
      printType:     printType,
      ts:            now,
    });
    _emit('invoice:audit_updated', auditEntry);

    // ── Suspicious reprint detector ──────────────────────────────────────
    if (typeof count === 'number' && count > REPRINT_ALERT_THRESHOLD) {
      console.warn('[PRINT AUDIT] ⚠️ HIGH REPRINT COUNT: invoice=' + invoiceNumber + ' count=' + count + ' cashier=' + cashier);
      _emit('invoice:reprint_flagged', {
        invoiceNumber: invoiceNumber,
        orderId:       auditEntry.orderId,
        printCount:    count,
        cashier:       cashier,
        ts:            now,
        reason:        'Reprint count exceeds threshold (' + REPRINT_ALERT_THRESHOLD + ')',
      });
    }

    _log('✅ Reprint recorded — ' + invoiceNumber + ' → ' + label);
    return record;
  }

  /**
   * recordReprintByOrderId(orderId, cashier, reason)
   *
   * Convenience wrapper: resolves invoiceNumber from orderId,
   * then calls recordReprint().
   *
   * @param {string} orderId
   * @param {string} [cashier]
   * @param {string} [reason]
   * @returns {object|null}
   */
  function recordReprintByOrderId(orderId, cashier, reason) {
    return recordReprint({ orderId: orderId, cashier: cashier, reason: reason });
  }

  /**
   * recordTempPrint(ctx)
   *
   * Called by the PRINT ONLY flow.
   * NEVER creates an invoice sequence slot.
   * Tracks temp prints separately so the owner can see how many
   * "print only" bills were issued per shift.
   *
   * @param {object} ctx
   *   ctx.orderId    {string}  — internal order reference (bill number / temp ID)
   *   ctx.cashier    {string}  — optional
   *   ctx.printType  {string}  — optional; defaults to 'temp_print'
   * @returns {object}  temp print entry
   */
  function recordTempPrint(ctx) {
    ctx = ctx || {};
    var cashier   = ctx.cashier   || _getCurrentCashier();
    var printType = ctx.printType || PRINT_TYPES.TEMP_PRINT;
    var orderId   = ctx.orderId   || ('TEMP-' + Date.now());
    var now       = Date.now();

    _tempPrintCounter++;

    var entry = {
      action:    'temp_print',
      printType: printType,
      orderId:   orderId,
      cashier:   cashier,
      device:    _getDeviceHint(),
      sessionCount: _tempPrintCounter,
      ts:        now,
      tsIso:     new Date(now).toISOString(),
    };

    _saveTempPrint(entry);

    console.log('[PRINT SEQUENCE] TEMP PRINT — orderId=' + orderId + ' cashier=' + cashier + ' sessionCount=' + _tempPrintCounter);
    console.log('[PRINT AUDIT] type=temp_print device=' + _getDeviceHint());

    // Temp prints emit invoice:print_count_updated with printCount=0
    // so listeners can observe without confusing with finalized invoice counts.
    _emit('invoice:print_count_updated', {
      invoiceNumber: '',
      orderId:       orderId,
      printCount:    0,
      printLabel:    'TEMP PRINT',
      cashier:       cashier,
      printType:     printType,
      ts:            now,
    });
    _emit('invoice:audit_updated', entry);

    _log('✅ Temp print recorded — orderId=' + orderId);
    return entry;
  }

  /**
   * getPrintLabel(invoiceNumber)
   *
   * Returns the current print label for a finalized invoice.
   * Delegates to InvoiceLifecycleManager.getPrintLabel().
   *
   * @param {string} invoiceNumber
   * @returns {string}  'PRINT #1' | 'REPRINT #N'
   */
  function getPrintLabel(invoiceNumber) {
    var ilm = _ilm();
    if (ilm && typeof ilm.getPrintLabel === 'function') {
      return ilm.getPrintLabel(invoiceNumber);
    }
    return 'PRINT #1';
  }

  /**
   * getPrintLabelByOrderId(orderId)
   *
   * Convenience: resolves invoiceNumber from orderId, then returns print label.
   *
   * @param {string} orderId
   * @returns {string}
   */
  function getPrintLabelByOrderId(orderId) {
    var ilm = _ilm();
    if (!ilm) return 'PRINT #1';
    var invNum = ilm.getInvoiceNumber(orderId);
    if (!invNum) return 'PRINT #1';
    return ilm.getPrintLabel(invNum);
  }

  /**
   * getAuditTrail(invoiceNumber)
   *
   * Returns the full audit trail for a finalized invoice.
   * Delegates to InvoiceLifecycleManager.getAuditTrail().
   *
   * @param {string} invoiceNumber
   * @returns {object|null}
   */
  function getAuditTrail(invoiceNumber) {
    var ilm = _ilm();
    if (ilm && typeof ilm.getAuditTrail === 'function') {
      return ilm.getAuditTrail(invoiceNumber);
    }
    return null;
  }

  /**
   * getTempPrintHistory(orderId)
   *
   * Returns temp print history for a given orderId (PRINT ONLY flow).
   *
   * @param {string} orderId
   * @returns {object[]}
   */
  function getTempPrintHistory(orderId) {
    return _getTempPrintHistory(orderId);
  }

  /**
   * getReprintFlags(opts)
   *
   * Owner / admin fraud control tool.
   * Scans all invoice records and returns those with suspicious reprint counts.
   *
   * @param {object} [opts]
   *   opts.minCount   {number}  — flag invoices with printCount >= this (default 3)
   *   opts.cashier    {string}  — optional: filter by cashier name
   *   opts.since      {number}  — optional: epoch ms; only flags after this time
   * @returns {object[]}  array of flagged invoice records with printHistory
   */
  function getReprintFlags(opts) {
    opts = opts || {};
    var minCount = opts.minCount || REPRINT_ALERT_THRESHOLD;
    var cashier  = opts.cashier  || null;
    var since    = opts.since    || 0;
    var flags    = [];

    var ilm = _ilm();
    if (!ilm) return flags;

    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('tf_inv_') !== 0) continue;
        // Skip reservation keys
        if (k.indexOf('tf_inv_res_') === 0) continue;
        // Skip order-index keys
        if (k.indexOf('tf_ord_inv_') === 0) continue;
        try {
          var rec = JSON.parse(localStorage.getItem(k));
          if (!rec || (rec.printCount || 0) < minCount) continue;
          if (since && (rec.createdAt || 0) < since) continue;
          if (cashier) {
            // Check if this cashier appears in printHistory
            var found = false;
            var hist  = rec.printHistory || [];
            for (var j = 0; j < hist.length; j++) {
              if (hist[j].cashier === cashier) { found = true; break; }
            }
            if (!found) continue;
          }
          flags.push({
            invoiceNumber: rec.invoiceNumber,
            orderId:       rec.orderId,
            printCount:    rec.printCount,
            printLabel:    rec.printLabel,
            status:        rec.status,
            printHistory:  rec.printHistory || [],
            createdBy:     rec.cashier,
            createdAt:     rec.createdAtIso,
          });
        } catch (e) {}
      }
    } catch (e) {
      _warn('getReprintFlags() — localStorage scan error', e);
    }

    flags.sort(function(a, b) { return (b.printCount || 0) - (a.printCount || 0); });
    return flags;
  }

  /**
   * getCashierPrintSummary(cashier)
   *
   * Returns a summary of all print / reprint actions by a specific cashier.
   * Used by owner dashboard for cashier accountability.
   *
   * @param {string} cashier  — cashier name / userId
   * @returns {object}  { cashier, totalPrints, totalReprints, invoices[] }
   */
  function getCashierPrintSummary(cashier) {
    if (!cashier) return null;
    var totalPrints   = 0;
    var totalReprints = 0;
    var invoices      = [];

    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('tf_inv_') !== 0) continue;
        if (k.indexOf('tf_inv_res_') === 0) continue;
        if (k.indexOf('tf_ord_inv_') === 0) continue;
        try {
          var rec = JSON.parse(localStorage.getItem(k));
          if (!rec) continue;
          var hist = rec.printHistory || [];
          var cashierActions = hist.filter(function(h) { return h.cashier === cashier; });
          if (!cashierActions.length) continue;

          var firstPrints  = cashierActions.filter(function(h) { return h.count === 1; }).length;
          var reprintCount = cashierActions.filter(function(h) { return h.count  >  1; }).length;

          totalPrints   += firstPrints;
          totalReprints += reprintCount;
          invoices.push({
            invoiceNumber:   rec.invoiceNumber,
            orderId:         rec.orderId,
            total:           rec.total,
            table:           rec.table,
            status:          rec.status,
            printCount:      rec.printCount,
            cashierActions:  cashierActions,
          });
        } catch (e) {}
      }
    } catch (e) {
      _warn('getCashierPrintSummary() — error', e);
    }

    console.log('[CASHIER PRINT] Summary for "' + cashier + '": totalPrints=' + totalPrints + ' totalReprints=' + totalReprints + ' invoices=' + invoices.length);
    return {
      cashier:       cashier,
      totalPrints:   totalPrints,
      totalReprints: totalReprints,
      invoices:      invoices,
    };
  }

  /**
   * status()
   *
   * Returns PrintSequenceManager diagnostics.
   * Combines own state with InvoiceLifecycleManager.status().
   *
   * @returns {object}
   */
  function status() {
    var ilmStatus = {};
    var ilm = _ilm();
    if (ilm && typeof ilm.status === 'function') {
      try { ilmStatus = ilm.status(); } catch (e) {}
    }

    var tempCount = 0;
    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf(TEMP_PREFIX) === 0) tempCount++;
      }
    } catch (e) {}

    return Object.assign({}, ilmStatus, {
      printSequencePhase: PHASE,
      tempPrintLedgerCount: tempCount,
      sessionTempPrintCount: _tempPrintCounter,
      reprintAlertThreshold: REPRINT_ALERT_THRESHOLD,
    });
  }

  // ─── Extend TF_EVENTS with Phase 7H.3 events ─────────────────────────────
  //
  //  Must be done AFTER TF_EVENTS is defined by eventbus.js.
  //  InvoiceLifecycleManager already added:
  //    invoice:created, invoice:printed, invoice:reprinted,
  //    invoice:voided, invoice:linked
  //
  //  We add the four Phase 7H.3 events here.

  function _extendTFEvents() {
    if (typeof TF_EVENTS === 'undefined') return;
    if (!TF_EVENTS.INVOICE_PRINT_COUNT_UPDATED) TF_EVENTS.INVOICE_PRINT_COUNT_UPDATED = 'invoice:print_count_updated';
    if (!TF_EVENTS.INVOICE_AUDIT_UPDATED)       TF_EVENTS.INVOICE_AUDIT_UPDATED       = 'invoice:audit_updated';
    if (!TF_EVENTS.INVOICE_REPRINT_FLAGGED)     TF_EVENTS.INVOICE_REPRINT_FLAGGED     = 'invoice:reprint_flagged';
    // Phase 7H.3 also makes these canonical aliases available:
    if (!TF_EVENTS.INVOICE_PRINTED)             TF_EVENTS.INVOICE_PRINTED             = 'invoice:printed';
    if (!TF_EVENTS.INVOICE_REPRINTED)           TF_EVENTS.INVOICE_REPRINTED           = 'invoice:reprinted';
    _log('TF_EVENTS extended with Phase 7H.3 print audit events.');
  }

  _extendTFEvents();

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.PrintSequenceManager = {
    _phase: PHASE,

    // Core print recording
    recordFirstPrint:          recordFirstPrint,
    recordReprint:             recordReprint,
    recordReprintByOrderId:    recordReprintByOrderId,
    recordTempPrint:           recordTempPrint,

    // Label / lookup helpers
    getPrintLabel:             getPrintLabel,
    getPrintLabelByOrderId:    getPrintLabelByOrderId,

    // Audit
    getAuditTrail:             getAuditTrail,
    getTempPrintHistory:       getTempPrintHistory,

    // Owner fraud control
    getReprintFlags:           getReprintFlags,
    getCashierPrintSummary:    getCashierPrintSummary,

    // Diagnostics
    status: status,

    // Constants (read-only)
    PRINT_TYPES:               PRINT_TYPES,
    REPRINT_ALERT_THRESHOLD:   REPRINT_ALERT_THRESHOLD,
  };

  _log('✅ PrintSequenceManager loaded — Phase 7H.3');
  _log('   Enterprise print audit active: PRINT #1, REPRINT #N tracking, cashier linkage, fraud detection.');

}(window));


// ═══════════════════════════════════════════════════════════════════════════
//
//  INTEGRATION GUIDE — counter.js  (reprint button)
//  ─────────────────────────────────────────────────────────────────────────
//
//  In _lcReprintBill(), BEFORE calling ThermalPrintRuntime.reprintBill()
//  or the fallback path, add:
//
//    // Phase 7H.3 — record reprint in invoice ledger
//    if (typeof PrintSequenceManager !== 'undefined') {
//      PrintSequenceManager.recordReprint({
//        invoiceNumber: ctx.invoiceNumber || '',
//        orderId:       ctx.orderId        || ctx.billNumber || '',
//        cashier:       (typeof currentUserName !== 'undefined') ? currentUserName : '',
//        reason:        '',  // future: from manager-approval popup
//      });
//    }
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — print-helpers.js  (generateThermalBill)
//  ─────────────────────────────────────────────────────────────────────────
//
//  In generateThermalBill(), replace the simple invoiceNum line with:
//
//    var orderId       = order.orderId || order['order id'] || '-';
//    var invoiceNum    = '';
//    var printLabel    = '';
//
//    if (order.invoiceNumber) {
//      invoiceNum = order.invoiceNumber;
//      printLabel = order.printLabel || '';
//    } else if (orderId && orderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
//      var _invNum = InvoiceLifecycleManager.getInvoiceNumber(orderId);
//      if (_invNum) {
//        invoiceNum = _invNum;
//        printLabel = InvoiceLifecycleManager.getPrintLabel(_invNum);
//      }
//    }
//
//    // Fallback to legacy prefix behaviour
//    if (!invoiceNum) {
//      invoiceNum = invoicePrefix ? (invoicePrefix + orderId) : orderId;
//    }
//
//  Then in the bill header lines, add:
//    lr('Invoice: ' + invoiceNum, 'Date: ' + date),
//    lr('Order ID: ' + orderId,   printLabel ? 'Print: ' + printLabel : ''),
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — print-helpers.js  (generateBill)
//  ─────────────────────────────────────────────────────────────────────────
//
//  In generateBill(), in section "4. Invoice number", replace:
//    var rawOrderId = orderData.orderId || '-';
//    var invoiceNum = invoicePrefix ? invoicePrefix + rawOrderId : rawOrderId;
//
//  With:
//    var rawOrderId = orderData.orderId || '-';
//    var invoiceNum = '';
//    var printLabel = orderData.printLabel || '';
//
//    if (orderData.invoiceNumber) {
//      invoiceNum = orderData.invoiceNumber;
//      if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
//        printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum);
//      }
//    } else if (rawOrderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
//      var _invN = InvoiceLifecycleManager.getInvoiceNumber(rawOrderId);
//      if (_invN) {
//        invoiceNum = _invN;
//        if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_invN);
//      }
//    }
//    if (!invoiceNum) {
//      invoiceNum = invoicePrefix ? invoicePrefix + rawOrderId : rawOrderId;
//    }
//
//  Then add printLabel to the receipt header lines.
//
// ═══════════════════════════════════════════════════════════════════════════
