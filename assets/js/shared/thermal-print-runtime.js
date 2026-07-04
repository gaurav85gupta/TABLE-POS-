// ═══════════════════════════════════════════════════════════════════════════
//  shared/thermal-print-runtime.js — TableFlow Phase 7G.4
//  Enterprise Thermal Print Runtime
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//  UI Button
//    ↓
//  counter.js _lcPrintOnly / _lcPrintAndSave / _lcKotAndPrint / _lcReprintBill
//    ↓
//  OrderLifecycleEngine (order-lifecycle-engine.js)   ← state machine
//    ↓
//  ThermalPrintRuntime (this file)                    ← centralized dispatcher
//    ↓
//  print-helpers.js  generateBill() / printBill() / generateThermalBill()
//    ↓
//  Print Agent  http://localhost:5001/print/bill
//
//  WHAT THIS FILE ADDS ON TOP OF 7G.1 + 7G.3
//  ─────────────────────────────────────────────────────────────────────────
//  • reprintBill(ctx)          — safe reprint with duplicate-guard bypass flag
//  • validatePrintState(ctx)   — preflight validation before any print call
//  • bill:printed              — eventBus event after PRINT ONLY
//  • bill:saved                — eventBus event after PRINT & SAVE
//  • bill:reprinted            — eventBus event after REPRINT
//  • bill:failed               — eventBus event on print error
//  • bill:restored             — eventBus event on session restore
//  • _offlinePrintQueue        — stub (Phase 7G.5 offline) — NOT FUNCTIONAL YET
//  • status()                  — runtime diagnostics
//
//  CRITICAL BUSINESS RULES — DO NOT VIOLATE
//  ─────────────────────────────────────────────────────────────────────────
//  ✘  printed_only  MUST NEVER fire bill:saved, ORDER_CREATED, or analytics.
//  ✘  reprintBill() MUST NEVER update reports, revenue, or intelligence.
//  ✘  Do NOT create a second generateBill() or printBill() — delegate to
//     print-helpers.js which already handles dedup locks + Print Agent calls.
//  ✘  Do NOT duplicate EventBus — use the existing window.eventBus.
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//    1. eventbus.js
//    2. print-helpers.js
//    3. order-lifecycle-engine.js
//    4. thermal-print-runtime.js   ← this file
//    5. counter.js
//
//  USAGE
//  ─────────────────────────────────────────────────────────────────────────
//    ThermalPrintRuntime.reprintBill(ctx)
//    ThermalPrintRuntime.validatePrintState(ctx)   → { ok, errors[] }
//    ThermalPrintRuntime.status()                  → diagnostic object
//
//  ctx shape (same as OrderLifecycleEngine ctx from _buildOrderContext()):
//    {
//      orderId, billNumber, table, items[], total,
//      name, phone, payment, isTakeaway, source
//    }
//
//  OFFLINE QUEUE (STUB — Phase 7G.5)
//  ─────────────────────────────────────────────────────────────────────────
//  _offlinePrintQueue[] is declared and populated if print agent is
//  unreachable, but retry logic is NOT implemented in this phase.
//  Architecture is ready; Phase 7G.5 will add retry + sync.
//
//  ELECTRON SAFETY
//  ─────────────────────────────────────────────────────────────────────────
//  No Node.js APIs. No ESM imports. Vanilla ES5-compatible IIFE.
//  electronAPI fallback is respected exactly as in print-helpers.js.
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Internal state ───────────────────────────────────────────────────────

  // Tracks bill numbers that have already been printed this session.
  // Used by validatePrintState() to warn on duplicate bill prints.
  // Does NOT block prints — only warns. Actual in-flight blocking is
  // handled by global._printBillInProgress inside print-helpers.js.
  var _printedBillNumbers = {};   // { billNumber: timestamp }

  // Tracks reprint count per bill number for diagnostics.
  var _reprintCount = {};         // { billNumber: number }

  // ── Phase 7G.5 offline stub ───────────────────────────────────────────────
  // Jobs queued when print agent is unreachable.
  // NOT retried in this phase — Phase 7G.5 will implement retry + sync.
  var _offlinePrintQueue = [];    // [{ type, ctx, ts, attempts }]

  // Runtime counters (diagnostic only)
  var _stats = {
    printedCount:   0,
    savedCount:     0,
    reprintedCount: 0,
    failedCount:    0,
    restoredCount:  0,
  };

  // ─── Logging ──────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[ThermalPrint] ' + msg, data);
    else                    console.log('[ThermalPrint] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[ThermalPrint] ' + msg, data);
    else                    console.warn('[ThermalPrint] ' + msg);
  }

  // ─── EventBus helper ─────────────────────────────────────────────────────
  // Emits bill:* events on the existing eventBus (eventbus.js).
  // If eventBus is not loaded, falls back to console.warn — never throws.

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try {
        eventBus.emit(event, payload || {});
        _log('→ emitted [' + event + ']', payload);
      } catch (e) {
        _warn('emit error for [' + event + ']:', e);
      }
    } else {
      _warn('eventBus not available — [' + event + '] dropped');
    }
  }

  // ─── Validation ───────────────────────────────────────────────────────────

  /**
   * validatePrintState(ctx)
   * Preflight checks before any bill print.
   * Does NOT block — returns { ok, errors[] } for the caller to act on.
   *
   * Checks:
   *   1. ctx has items
   *   2. PRINT_ENABLED is true (if accessible)
   *   3. billNumber not already printed this session (warn only)
   *   4. print-helpers.js functions exist
   *
   * @param {object} ctx  — order context from _buildOrderContext()
   * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
   */
  function validatePrintState(ctx) {
    var errors   = [];
    var warnings = [];

    // 1. Items
    if (!ctx || !Array.isArray(ctx.items) || ctx.items.length === 0) {
      errors.push('No items in order — cannot print bill');
    }

    // 2. PRINT_ENABLED
    if (typeof PRINT_ENABLED !== 'undefined' && !PRINT_ENABLED) {
      warnings.push('PRINT_ENABLED is false — bill will not reach printer');
    }

    // 3. Duplicate bill warning (same session)
    if (ctx && ctx.billNumber && _printedBillNumbers[ctx.billNumber]) {
      var ago = Math.round((Date.now() - _printedBillNumbers[ctx.billNumber]) / 1000);
      warnings.push('Bill ' + ctx.billNumber + ' was already printed ' + ago + 's ago this session');
    }

    // 4. Print helpers availability
    if (typeof generateBill !== 'function' && typeof generateThermalBill !== 'function') {
      errors.push('print-helpers.js not loaded — generateBill / generateThermalBill missing');
    }

    var ok = errors.length === 0;

    if (!ok) {
      _warn('validatePrintState FAILED', errors);
    } else if (warnings.length) {
      _log('validatePrintState OK (with warnings)', warnings);
    } else {
      _log('validatePrintState OK', { billNumber: ctx && ctx.billNumber });
    }

    return { ok: ok, errors: errors, warnings: warnings };
  }

  // ─── Core bill dispatch ───────────────────────────────────────────────────
  // Internal helper. Delegates to generateBill / generateThermalBill
  // in print-helpers.js. Does NOT duplicate any print logic.
  //
  // Returns a Promise<{ printed: boolean }>.

  function _dispatchBillPrint(ctx, btn, isReprint) {
    return new Promise(function (resolve, reject) {

      // Guard: PRINT_ENABLED
      if (typeof PRINT_ENABLED !== 'undefined' && !PRINT_ENABLED) {
        _log('Bill dispatch skipped — PRINT_ENABLED=false');
        return resolve({ printed: false });
      }

      // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:started before any build
      _emit('print:started', {
        billNumber: ctx.billNumber || ctx.orderId || '-',
        orderId:    ctx.orderId,
        table:      ctx.table || '-',
        flow:       isReprint ? 'reprint' : 'print',
        ts:         Date.now(),
      });
      console.log('[PRINT ENGINE] print:started — bill:', ctx.billNumber || ctx.orderId, '| flow:', isReprint ? 'reprint' : 'print');

      // Phase 7H.3.A — resolve printLabel for reprint visual
      var _tprPrintLabel = '';
      if (isReprint) {
        // Get latest print count from ILM for reprint label
        if (typeof InvoiceLifecycleManager !== 'undefined') {
          try {
            var _tprRec = InvoiceLifecycleManager.findByInvoiceNumber(ctx.billNumber) ||
                          InvoiceLifecycleManager.findByOrderId(ctx.billNumber);
            if (_tprRec && _tprRec.printLabel) _tprPrintLabel = _tprRec.printLabel;
          } catch (_e) {}
        }
        if (!_tprPrintLabel) _tprPrintLabel = 'REPRINT';
        console.log('[REPRINT DETECTED] bill:', ctx.billNumber, '| label:', _tprPrintLabel);
      } else {
        _tprPrintLabel = ctx.printLabel || 'PRINT #1';
      }

      var orderForBill = {
        orderId:       ctx.orderId    || ctx.billNumber,
        billNumber:    ctx.billNumber || ctx.orderId,
        invoiceNumber: ctx.invoiceNumber || ctx.billNumber || ctx.orderId,
        name:          ctx.name    || '',
        phone:         ctx.phone   || '',
        payment:       ctx.payment || 'Cash',
        table:         ctx.table   || 'Takeaway',
        items:         ctx.items   || [],
        total:         ctx.total   || 0,
        printLabel:    _tprPrintLabel,
        isReprint:     !!isReprint,
        // [PHASE 25.2] Canonical billing snapshot — required for discount line, GST,
        // round-off, and template rendering. Passed from ctx (read from window.currentOrder
        // via _buildOrderContext). Without these, generateBill() falls back to recalculation
        // and discountAmt is lost.
        baseSubtotal:  ctx.baseSubtotal  || 0,
        modifierTotal: ctx.modifierTotal || 0,
        taxTotal:      ctx.taxTotal      || 0,
        grandTotal:    ctx.grandTotal    || ctx.total || 0,
        roundOffDiff:  ctx.roundOffDiff  || 0,
        roundedTotal:  ctx.roundedTotal  || ctx.grandTotal || ctx.total || 0,
        exactTotal:    ctx.exactTotal    || ctx.grandTotal || ctx.total || 0,
        roundOffRule:  ctx.roundOffRule  || 'none',
        discountAmt:   ctx.discountAmt   || 0,
        discountType:  ctx.discountType  || null,
        discountValue: ctx.discountValue || 0,
        // Pass-through dynamic pricing fields if present
        dynamicPricingApplied: ctx.dynamicPricingApplied || false,
        dynamicSavings:        ctx.dynamicSavings        || 0,
      };

      // Reprint: bypass the in-flight lock in print-helpers.js
      // by temporarily clearing _printBillInProgress.
      // Safe because we are the only caller of reprintBill() and the user
      // explicitly requested a reprint.
      if (isReprint && global._printBillInProgress) {
        _warn('In-flight lock detected for reprint — temporarily releasing');
        global._printBillInProgress = false;
      }

      try {
        // Prefer generateBill (async, fetches settings, GST, logo)
        if (typeof generateBill === 'function') {
          var result = generateBill(orderForBill, btn || null);

          if (result && typeof result.then === 'function') {
            // Async path
            result
              .then(function ()    { resolve({ printed: true });  })
              .catch(function (e)  {
                _warn('generateBill async error:', e);
                // Offline queue stub
                _queueOffline('bill', ctx);
                resolve({ printed: false, error: e });
              });
            return;
          }

          // Sync path (generateBill returned content string — unusual but handled)
          if (result && String(result).trim()) {
            if (typeof printBill === 'function') {
              printBill(result, btn || null, ctx.billNumber || '');
            } else if (global.printerAPI && typeof global.printerAPI.printBill === 'function') {
              global.printerAPI.printBill(result);
            }
            return resolve({ printed: true });
          }

          // generateBill returned nothing (PRINT_ENABLED=false handled internally)
          return resolve({ printed: false });

        } else if (typeof generateThermalBill === 'function') {
          // Fallback: plain-text bill without settings fetch
          var content = generateThermalBill(orderForBill);
          if (content && content.trim()) {
            if (typeof printBill === 'function') {
              printBill(content, btn || null, ctx.billNumber || '');
              return resolve({ printed: true });
            } else if (global.printerAPI && typeof global.printerAPI.printBill === 'function') {
              global.printerAPI.printBill(content);
              return resolve({ printed: true });
            }
          }
          return resolve({ printed: false });

        } else {
          _warn('No bill generator available — print-helpers.js not loaded?');
          _queueOffline('bill', ctx);
          return resolve({ printed: false });
        }

      } catch (err) {
        _warn('_dispatchBillPrint threw:', err);
        _queueOffline('bill', ctx);
        resolve({ printed: false, error: err });
      }
    });
  }

  // ─── Offline queue stub ───────────────────────────────────────────────────
  // Adds a failed print job to _offlinePrintQueue.
  // Phase 7G.5 will add retry, persistence, and sync to this queue.

  function _queueOffline(type, ctx) {
    var job = {
      type:     type,                   // 'bill' | 'kot'
      ctx:      ctx,
      ts:       Date.now(),
      attempts: 0,
    };
    _offlinePrintQueue.push(job);
    _log('[OFFLINE STUB] Job queued — queue length: ' + _offlinePrintQueue.length, job);
    // Phase 7G.5: implement retry loop, localStorage persistence, and sync here.
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * printOnly(ctx, btn)
   * Delegates to OrderLifecycleEngine.printOnly() then emits bill:printed.
   * This is a thin wrapper — the engine handles the actual print dispatch.
   *
   * ⚠ NEVER fires bill:saved or analytics.
   *
   * @param {object}  ctx  — order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function printOnly(ctx, btn) {
    _log('printOnly() — NO analytics', { billNumber: ctx.billNumber });

    var validation = validatePrintState(ctx);
    if (!validation.ok) {
      var errMsg = validation.errors.join(' | ');
      _emit('bill:failed', { billNumber: ctx.billNumber, orderId: ctx.orderId, error: errMsg, flow: 'printOnly' });
      _stats.failedCount++;
      return Promise.reject(new Error(errMsg));
    }

    if (typeof OrderLifecycleEngine === 'undefined') {
      _warn('OrderLifecycleEngine not loaded — falling back to direct dispatch');
      return _dispatchBillPrint(ctx, btn, false).then(function (result) {
        if (result.printed) {
          _recordPrinted(ctx);
          _emit('bill:printed', { billNumber: ctx.billNumber, orderId: ctx.orderId, table: ctx.table });
          _stats.printedCount++;
        }
        return result;
      });
    }

    // Route through OrderLifecycleEngine (sets state = printed_only, NO analytics)
    return OrderLifecycleEngine.printOnly(ctx, btn).then(function (result) {
      _recordPrinted(ctx);
      _emit('bill:printed', {
        billNumber: ctx.billNumber,
        orderId:    ctx.orderId,
        table:      ctx.table,
        isTakeaway: ctx.isTakeaway || false,
        ts:         Date.now(),
      });
      _stats.printedCount++;
      _log('✅ printOnly complete — bill:printed emitted ⚠ NO analytics');
      return result;
    }).catch(function (err) {
      _emit('bill:failed', { billNumber: ctx.billNumber, orderId: ctx.orderId, error: err.message, flow: 'printOnly' });
      _stats.failedCount++;
      throw err;
    });
  }

  /**
   * printAndSave(ctx, btn)
   * Delegates to OrderLifecycleEngine.printAndSave() then emits bill:saved.
   * Full analytics pipeline fires inside the engine.
   *
   * ✓ Fires bill:saved, ORDER_CREATED, AnalyticsHooks.
   *
   * @param {object}  ctx
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function printAndSave(ctx, btn) {
    _log('printAndSave() — full analytics will fire', { billNumber: ctx.billNumber });

    var validation = validatePrintState(ctx);
    if (!validation.ok) {
      var errMsg = validation.errors.join(' | ');
      _emit('bill:failed', { billNumber: ctx.billNumber, orderId: ctx.orderId, error: errMsg, flow: 'printAndSave' });
      _stats.failedCount++;
      return Promise.reject(new Error(errMsg));
    }

    if (typeof OrderLifecycleEngine === 'undefined') {
      _warn('OrderLifecycleEngine not loaded — falling back to direct dispatch');
      return _dispatchBillPrint(ctx, btn, false).then(function (result) {
        if (result.printed) {
          _recordPrinted(ctx);
          _emit('bill:saved', { billNumber: ctx.billNumber, orderId: ctx.orderId, table: ctx.table, total: ctx.total });
          _stats.savedCount++;
        }
        return result;
      });
    }

    return OrderLifecycleEngine.printAndSave(ctx, btn).then(function (result) {
      _recordPrinted(ctx);
      _emit('bill:saved', {
        billNumber: ctx.billNumber,
        orderId:    ctx.orderId,
        table:      ctx.table,
        total:      ctx.total,
        isTakeaway: ctx.isTakeaway || false,
        ts:         Date.now(),
      });
      _stats.savedCount++;
      _log('✅ printAndSave complete — bill:saved emitted ✓ analytics fired');
      return result;
    }).catch(function (err) {
      _emit('bill:failed', { billNumber: ctx.billNumber, orderId: ctx.orderId, error: err.message, flow: 'printAndSave' });
      _stats.failedCount++;
      throw err;
    });
  }

  /**
   * reprintBill(ctx, btn)
   * Reprint a previously printed bill.
   *
   * CRITICAL RULES:
   *   ✘ NEVER updates reports, revenue, analytics, or session state.
   *   ✘ NEVER changes OrderLifecycleEngine state.
   *   ✘ NEVER emits ORDER_CREATED or bill:saved.
   *   ✓ Emits bill:reprinted only.
   *   ✓ Bypasses in-flight lock (it's a deliberate user action).
   *   ✓ Requires billNumber in ctx (cannot reprint without a reference).
   *
   * @param {object}  ctx  — must include billNumber; items[], total, table
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function reprintBill(ctx, btn) {
    _log('reprintBill() — NO analytics, NO state change', { billNumber: ctx.billNumber });

    if (!ctx || !ctx.billNumber) {
      _warn('reprintBill: ctx.billNumber is required — aborting');
      _emit('bill:failed', { orderId: ctx && ctx.orderId, error: 'No bill number for reprint', flow: 'reprint' });
      _stats.failedCount++;
      return Promise.reject(new Error('reprintBill: billNumber is required'));
    }

    if (!ctx.items || ctx.items.length === 0) {
      _warn('reprintBill: no items in ctx — cannot build bill');
      _emit('bill:failed', { billNumber: ctx.billNumber, orderId: ctx.orderId, error: 'No items for reprint', flow: 'reprint' });
      _stats.failedCount++;
      return Promise.reject(new Error('reprintBill: no items'));
    }

    if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Reprinting…'; }

    // Track reprint count
    _reprintCount[ctx.billNumber] = (_reprintCount[ctx.billNumber] || 0) + 1;
    _log('Reprint #' + _reprintCount[ctx.billNumber] + ' for bill ' + ctx.billNumber);

    // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:reprint at start of reprint flow
    _emit('print:reprint', {
      billNumber:    ctx.billNumber,
      orderId:       ctx.orderId,
      table:         ctx.table || '-',
      reprintNumber: _reprintCount[ctx.billNumber],
      flow:          'reprint',
      ts:            Date.now(),
    });
    console.log('[PRINT ENGINE] print:reprint emitted — bill:', ctx.billNumber, '| reprint #', _reprintCount[ctx.billNumber]);

    // isReprint=true allows bypassing the in-flight lock
    return _dispatchBillPrint(ctx, btn, true).then(function (result) {
      if (result.printed) {
        // Phase 7H.3.A — audit logs
        console.log('[REPRINT DETECTED] bill:' + ctx.billNumber + ' orderId:' + (ctx.orderId || '—') + ' reprint#' + _reprintCount[ctx.billNumber]);
        console.log('[PRINT COUNT UPDATE] bill:' + ctx.billNumber + ' totalPrints:' + _reprintCount[ctx.billNumber]);
        console.log('[REPRINT AUDIT] cashier:' + (ctx.cashier || '—') + ' | invoice:' + ctx.billNumber + ' | orderId:' + (ctx.orderId || '—') + ' | reprint#' + _reprintCount[ctx.billNumber] + ' | ts:' + new Date().toISOString());
        console.log('[ORDER ID LINK] orderId:' + (ctx.orderId || '—') + ' ↔ invoice:' + ctx.billNumber);

        _emit('bill:reprinted', {
          billNumber:    ctx.billNumber,
          orderId:       ctx.orderId,
          table:         ctx.table,
          reprintNumber: _reprintCount[ctx.billNumber],
          ts:            Date.now(),
        });

        // Phase 7H.3.A — also forward as invoice:reprinted so InvoiceLedgerManager
        // and any other listeners that only watch invoice:* events are notified.
        // InvoiceLifecycleManager.recordReprint() is the canonical counter update
        // (called earlier in counter.js _lcReprintBill); here we just relay the
        // event using the data ILM already has, so the ledger stays in sync even
        // if counter.js path is bypassed.
        (function() {
          var _ilmRec = null;
          if (typeof InvoiceLifecycleManager !== 'undefined') {
            try {
              _ilmRec = InvoiceLifecycleManager.findByInvoiceNumber(ctx.billNumber) ||
                        InvoiceLifecycleManager.findByOrderId(ctx.orderId || ctx.billNumber);
            } catch (_) {}
          }
          var _printCount = (_ilmRec && _ilmRec.printCount) || _reprintCount[ctx.billNumber] || 2;
          var _printLabel = (_ilmRec && _ilmRec.printLabel) || ('REPRINT #' + _printCount);
          var _who        = ctx.cashier || (typeof currentUserName !== 'undefined' ? currentUserName : '') || '';

          _emit('invoice:reprinted', {
            invoiceNumber: ctx.billNumber,
            orderId:       ctx.orderId || (_ilmRec && _ilmRec.orderId) || '',
            printCount:    _printCount,
            printLabel:    _printLabel,
            cashier:       _who,
            ts:            Date.now(),
          });

          // ledger:invoice_updated — direct nudge so InvoiceLedgerUI refreshes
          // even on browsers where eventBus.on ordering differs.
          _emit('ledger:invoice_updated', {
            invoiceNumber: ctx.billNumber,
            orderId:       ctx.orderId || '',
            printCount:    _printCount,
            ts:            Date.now(),
          });

          console.log('[LEDGER REPRINT UPDATE] forwarded via ThermalPrintRuntime — invoice=' + ctx.billNumber + ' printCount=' + _printCount);
        }());

        _stats.reprintedCount++;
        _log('✅ reprintBill complete — bill:reprinted emitted ⚠ NO analytics, NO state change');
      } else {
        _warn('reprintBill: print agent returned no result — bill may not have reached printer');
      }
      return result;
    }).catch(function (err) {
      _emit('bill:failed', { billNumber: ctx.billNumber, orderId: ctx.orderId, error: err.message, flow: 'reprint' });
      _stats.failedCount++;
      throw err;
    }).finally(function () {
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🔁</span> Reprint Bill'; }
    });
  }

  /**
   * notifyRestored(ctx)
   * Called when a printed session is recovered after refresh / reconnect / Electron restart.
   * Emits bill:restored so UI can show the correct bill badge.
   * Does NOT trigger a reprint — that is a separate user action.
   *
   * @param {object} ctx  — { billNumber, orderId, table, isTakeaway }
   */
  function notifyRestored(ctx) {
    if (!ctx || !ctx.billNumber) return;
    _log('notifyRestored — bill:restored for ' + ctx.billNumber);
    _recordPrinted(ctx);
    _emit('bill:restored', {
      billNumber: ctx.billNumber,
      orderId:    ctx.orderId,
      table:      ctx.table,
      isTakeaway: ctx.isTakeaway || false,
      ts:         Date.now(),
    });
    _stats.restoredCount++;
  }

  // ─── Internal record helper ───────────────────────────────────────────────
  // Marks a bill as printed in this session (for duplicate detection).

  function _recordPrinted(ctx) {
    if (ctx && ctx.billNumber) {
      _printedBillNumbers[ctx.billNumber] = Date.now();
    }
  }

  // ─── Diagnostics ─────────────────────────────────────────────────────────

  /**
   * status()
   * Returns a diagnostic snapshot of the print runtime.
   * Safe to call at any time.
   *
   * @returns {object}
   */
  function status() {
    var _bcmStatus = { loaded: false };
    if (typeof BillingConfigManager !== 'undefined') {
      try {
        var _bcmCfg = BillingConfigManager.get ? BillingConfigManager.get() : {};
        _bcmStatus = {
          loaded:        true,
          gstRate:       _bcmCfg.gstPercent  || 0,
          taxMode:       _bcmCfg.taxMode      || 'unknown',
          invoicePrefix: _bcmCfg.invoicePrefix || '',
          showGST:       _bcmCfg.showGST      !== false,
          showLogo:      _bcmCfg.showLogo     || false,
          hasLogo:       !!(typeof BillingConfigManager.getLogo === 'function' && BillingConfigManager.getLogo()),
        };
      } catch (_) { _bcmStatus = { loaded: true, error: 'BCM.get() threw' }; }
    }

    return {
      printedBills:        Object.keys(_printedBillNumbers).length,
      reprintCounts:       Object.assign({}, _reprintCount),
      offlineQueueDepth:   _offlinePrintQueue.length,
      stats:               Object.assign({}, _stats),
      billingConfigManager: _bcmStatus,
      printHelpers: {
        generateBill:        typeof generateBill        === 'function',
        generateThermalBill: typeof generateThermalBill === 'function',
        printBill:           typeof printBill           === 'function',
      },
      orderLifecycleEngine: typeof OrderLifecycleEngine !== 'undefined',
      printEnabled:        typeof PRINT_ENABLED !== 'undefined' ? PRINT_ENABLED : 'unknown',
    };
  }

  // ─── EventBus subscriptions ───────────────────────────────────────────────
  // Listen to lifecycle events from OrderLifecycleEngine and sync our
  // internal tracking. Ensures ThermalPrintRuntime stays consistent even
  // when OrderLifecycleEngine methods are called directly (without going
  // through ThermalPrintRuntime wrappers).

  function _initEventListeners() {
    if (typeof eventBus === 'undefined') {
      _warn('eventBus not available — lifecycle listeners not attached');
      return;
    }

    // Track prints that went through OrderLifecycleEngine directly
    eventBus.on('order:printed_only', function (payload) {
      if (payload && payload.billNumber) {
        _recordPrinted({ billNumber: payload.billNumber });
      }
    });

    eventBus.on('order:saved', function (payload) {
      if (payload && payload.billNumber) {
        _recordPrinted({ billNumber: payload.billNumber });
      }
    });

    _log('EventBus lifecycle listeners attached (order:printed_only, order:saved)');
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.ThermalPrintRuntime = {
    // Core print flows (wrappers around OrderLifecycleEngine)
    printOnly:        printOnly,
    printAndSave:     printAndSave,

    // Reprint — NEVER affects analytics or state
    reprintBill:      reprintBill,

    // Session restore notification
    notifyRestored:   notifyRestored,

    // Validation
    validatePrintState: validatePrintState,

    // Diagnostics
    status: status,

    // Offline queue reference (read-only — Phase 7G.5)
    get offlineQueue() { return _offlinePrintQueue.slice(); },
  };

  // ─── Auto-init: attach eventBus listeners ────────────────────────────────

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _initEventListeners);
  } else {
    // DOMContentLoaded already fired
    setTimeout(_initEventListeners, 0);
  }

  _log('✅ ThermalPrintRuntime loaded — Phase 7G.4 + 7B.BILLING.7 | reprintBill ✓ validatePrintState ✓ bill:* events ✓ print:started/reprint events ✓ BCM status in status() ✓ offline stub ✓');

}(window));