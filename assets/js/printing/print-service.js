// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/print-service.js
//  TableFlow Native POS Printing — Phase 11
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Single-authority coordinator for ALL print requests.
//  window.printerAPI (Electron IPC) is the sole printing path.
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//    printBill()    → _wrapAsHtml() → window.printerAPI.printBill()    → IPC
//    printKOT()     → _wrapAsHtml() → window.printerAPI.printKOT()     → IPC
//    reprintBill()  → _wrapAsHtml() → window.printerAPI.reprintBill()  → IPC
//    testPrint()    →                 window.printerAPI.testPrint()     → IPC
//
//  PAYLOAD CONTRACT  (Phase 11 root-cause fix)
//  ─────────────────────────────────────────────────────────────────────────
//  PrinterEngine.execute() requires:
//    job.content.html  — a complete HTML string (DOCTYPE … </html>)
//
//  print-helpers.js passes:
//    ctx.content  — a plain-text string (monospace receipt lines)
//
//  This file is the only place that knows both sides.
//  _wrapAsHtml(plainText) converts plain text → HTML before every IPC call.
//  No other file is modified.
//
//  HTML WRAPPER SPEC
//  ─────────────────────────────────────────────────────────────────────────
//  • DOCTYPE HTML5
//  • @page margin: 0 — no browser-added margins
//  • body font-family: 'Courier New', Courier, monospace
//  • font-size: 12px — matches 58mm / 80mm thermal paper density
//  • white-space: pre — preserves all spacing and newlines exactly
//  • line-height: 1.2
//  • No colour, no images — content is plain-text receipt lines
//
//  KOT FLOW
//  ─────────────────────────────────────────────────────────────────────────
//    Counter
//    ↓ printKOT() [print-helpers.js]
//    ↓ PrintService.printKOT()      ← this file
//    ↓ _resolveKOTPrinter()
//    ↓ _wrapAsHtml(plainText)
//    ↓ window.printerAPI.printKOT({ content: { html: '...' }, ... })
//    ↓ Electron IPC → PrintQueue → PrinterEngine → Printer
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//    1. print-constants.js
//    2. printer-config.js
//    3. print-service.js  ← this file
//    4. print-helpers.js
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.PrintService && global.PrintService._phase === '18') {
    console.log('[PrintService] Already loaded (Phase 11) — skipping re-init.');
    return;
  }

  // ── Internal logging ──────────────────────────────────────────────────────
  function _log(msg, data) {
    if (data !== undefined) console.log('[PrintService] ' + msg, data);
    else                    console.log('[PrintService] ' + msg);
  }

  function _err(msg, data) {
    if (data !== undefined) console.error('[PrintService] ' + msg, data);
    else                    console.error('[PrintService] ' + msg);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BRIDGE GUARD
  //  window.printerAPI is the only printing path. Checked at load time and
  //  again inside every public method before any IPC call is attempted.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * isNativeBridgeAvailable()
   * Returns true if window.printerAPI is present with all required methods.
   * @returns {boolean}
   */
  function isNativeBridgeAvailable() {
    try {
      return !!(
        global.printerAPI &&
        typeof global.printerAPI.getPrinters    === 'function' &&
        typeof global.printerAPI.printBill      === 'function' &&
        typeof global.printerAPI.printKOT       === 'function' &&
        typeof global.printerAPI.reprintBill    === 'function' &&
        typeof global.printerAPI.testPrint      === 'function' &&
        typeof global.printerAPI.getQueueStatus === 'function'
      );
    } catch (e) {
      return false;
    }
  }

  if (!isNativeBridgeAvailable()) {
    console.error(
      '[PrintService] ⚠️  window.printerAPI not available at load time. ' +
      'All print calls will fail until the Electron bridge is present.'
    );
  } else {
    _log('Phase 11 — window.printerAPI ✅ AVAILABLE. Native Electron transport active.');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HTML WRAPPER  (Phase 11 root-cause fix)
  //
  //  PrinterEngine.execute() requires:
  //    job.content.html  — a complete, renderable HTML document string
  //
  //  print-helpers.js produces:
  //    plain-text strings — monospace receipt lines joined with '\n'
  //
  //  _wrapAsHtml() is the single, permanent conversion point.
  //  It is called by printBill(), printKOT(), and reprintBill() before
  //  every IPC dispatch. The wrapper is intentionally minimal:
  //    • @page margin: 0      — suppresses browser print margins
  //    • white-space: pre     — preserves all spacing / alignment exactly
  //    • Courier New 12px     — matches thermal paper character width
  //    • No colour or images  — receipt content only
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _wrapAsHtml(plainText, widthProfileId)
   *
   * Converts a plain-text receipt string into a complete HTML document
   * suitable for loading into Electron's hidden print window.
   *
   * Phase 18.2: Uses WidthProfiles registry values for font-size, margin,
   * and line-height instead of hardcoded constants. Falls back to safe
   * hardcoded values if WidthProfiles is unavailable.
   *
   * @param  {string} plainText       — monospace receipt lines
   * @param  {string} [widthProfileId] — WidthProfiles id used to resolve CSS values
   * @returns {string}                — complete HTML document string
   */
  function _wrapAsHtml(plainText, widthProfileId) {
    // ── Phase 18.2: Resolve styling from WidthProfiles registry ──────────────
    // Safe defaults match former hardcoded values — zero regression if registry absent.
    var fontSizePx   = 12;
    var bodyMarginPx = 4;
    var lineHeightEm = 1.2;
    var fontFamily   = '"Courier New", Courier, monospace';

    try {
      if (typeof global.WidthProfiles !== 'undefined' &&
          typeof global.WidthProfiles.getById === 'function') {
        var profileId = (widthProfileId && typeof widthProfileId === 'string' && widthProfileId.trim())
          ? widthProfileId.trim()
          : null;
        var profile = profileId
          ? (global.WidthProfiles.getById(profileId) || global.WidthProfiles.getDefault())
          : global.WidthProfiles.getDefault();
        if (profile) {
          if (typeof profile.fontSizePx   === 'number') fontSizePx   = profile.fontSizePx;
          if (typeof profile.bodyMarginPx === 'number') bodyMarginPx = profile.bodyMarginPx;
          if (typeof profile.lineHeightEm === 'number') lineHeightEm = profile.lineHeightEm;
          if (typeof profile.fontFamily   === 'string' && profile.fontFamily) fontFamily = profile.fontFamily;
          _log('_wrapAsHtml() — profile: ' + profile.id +
            ' | fontSizePx: ' + fontSizePx +
            ' | bodyMarginPx: ' + bodyMarginPx +
            ' | lineHeightEm: ' + lineHeightEm);
        }
      }
    } catch (e) {
      _err('_wrapAsHtml() — WidthProfiles lookup threw (non-fatal, using defaults):', e);
    }
    // ── End Phase 18.2 profile styling ────────────────────────────────────────

    // Escape HTML entities so receipt characters render literally.
    var escaped = String(plainText || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    // ── Phase 18.3: Smart HTML Receipt Renderer ──────────────────────────────
    // Converts plain-text receipt lines into a proper HTML receipt
    // with centered headers, separator lines, and right-aligned amounts.
    // This produces a clean receipt matching professional POS output.

    var lines = String(plainText || '').split('\n');
    var htmlLines = [];

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];

      // Separator lines (=== or ---)
      if (/^[=\-]{4,}$/.test(line.trim())) {
        var sepChar = line.trim()[0] === '=' ? '2px solid #000' : '1px dashed #000';
        htmlLines.push('<hr style="border:0;border-top:' + sepChar + ';margin:2px 0;">');
        continue;
      }

      // Empty line
      if (line.trim() === '') {
        htmlLines.push('<div style="height:4px"></div>');
        continue;
      }

      // Header lines — centered (restaurant name, address, etc.)
      // Heuristic: short lines at top, or lines with no Rs./amount pattern
      var isAmountLine = /Rs\./.test(line) || /TOTAL/i.test(line) || /Subtotal/i.test(line) ||
                         /GST/i.test(line) || /CGST/i.test(line) || /SGST/i.test(line) ||
                         /Round/i.test(line) || /Pay/i.test(line);

      // Lines with left content AND right amount (two-column)
      var twoColMatch = line.match(/^(.+?)\s{2,}(Rs\.\S+)\s*$/);
      if (twoColMatch) {
        htmlLines.push(
          '<div style="display:flex;justify-content:space-between;margin:1px 0;">' +
          '<span>' + twoColMatch[1].trim() + '</span>' +
          '<span>' + twoColMatch[2].trim() + '</span>' +
          '</div>'
        );
        continue;
      }

      // Invoice/Date/Time/Table/Order lines — left aligned
      var isMetaLine = /^(Invoice|Date|Time|Table|Order|Print|Pay|Custome|Customer)/.test(line.trim());
      if (isMetaLine) {
        htmlLines.push('<div style="text-align:left;margin:1px 0;">' + line.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</div>');
        continue;
      }

      // GRAND TOTAL / TOTAL lines — bold, larger
      if (/GRAND TOTAL|GRAND/i.test(line) && /Rs\./.test(line)) {
        var gtMatch = line.match(/^(.+?)\s{2,}(Rs\.\S+)\s*$/);
        if (gtMatch) {
          htmlLines.push(
            '<div style="display:flex;justify-content:space-between;font-size:' + (fontSizePx + 2) + 'px;font-weight:900;margin:2px 0;">' +
            '<span>' + gtMatch[1].trim() + '</span>' +
            '<span>' + gtMatch[2].trim() + '</span>' +
            '</div>'
          );
          continue;
        }
      }

      // Center aligned lines (short, no special pattern — headers, footer)
      var trimmed = line.trim();
      var isCenterLine = trimmed.length > 0 && trimmed.length <= 32 && !isAmountLine;
      if (isCenterLine) {
        htmlLines.push('<div style="text-align:center;margin:1px 0;">' + trimmed.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</div>');
        continue;
      }

      // Default: left aligned
      htmlLines.push('<div style="text-align:left;margin:1px 0;">' + line.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</div>');
    }

    var htmlBody = htmlLines.join('\n');

    return (
      '<!DOCTYPE html>' +
      '<html>' +
      '<head>' +
      '<meta charset="UTF-8">' +
      '<style>' +
        '@page { margin: 0; size: ' + (widthProfileId === 'w80' ? '80mm' : '58mm') + ' auto; }' +
        'body {' +
          'font-family: \'Courier New\', Courier, monospace;' +
          'font-size: ' + fontSizePx + 'px;' +
          'font-weight: bold;' +
          'color: #000;' +
          '-webkit-print-color-adjust: exact;' +
          'print-color-adjust: exact;' +
          'line-height: ' + lineHeightEm + ';' +
          'margin: ' + bodyMarginPx + 'px;' +
          'padding: 0;' +
          'width: 100%;' +
        '}' +
        'hr { margin: 2px 0; }' +
        'div { word-break: break-word; }' +
      '</style>' +
      '</head>' +
      '<body>' + htmlBody + '</body>' +
      '</html>'
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  STRUCTURED RESPONSE HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _ok(jobId, extra) {
    return Object.assign({ success: true, jobId: jobId || null }, extra || {});
  }

  function _fail(reason, extra) {
    return Object.assign({ success: false, jobId: null, error: reason || 'Unknown error' }, extra || {});
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AUDIT EVENT HELPERS
  //  Emits on window.eventBus so PrintSequenceManager / ActivityLogger /
  //  InvoiceLifecycleManager receive the same events as before.
  // ══════════════════════════════════════════════════════════════════════════

  function _emitEvent(name, payload) {
    if (typeof global.eventBus !== 'undefined') {
      try { global.eventBus.emit(name, payload); } catch (_) {}
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KOT PRINTER RESOLUTION
  //
  //  Resolution chain (highest → lowest priority):
  //    1. ctx.printerName              — caller-specified override
  //    2. PrinterConfig.getKOTPrinter() — role-assigned KOT printer
  //    3. ''                            — OS default (Electron decides)
  // ══════════════════════════════════════════════════════════════════════════

  function _resolveKOTPrinter(ctx) {
    if (ctx && ctx.printerName && typeof ctx.printerName === 'string' && ctx.printerName.trim()) {
      _log('_resolveKOTPrinter() — caller override: ' + ctx.printerName);
      return ctx.printerName.trim();
    }
    if (typeof global.PrinterConfig !== 'undefined' &&
        typeof global.PrinterConfig.getKOTPrinter === 'function') {
      var assigned = global.PrinterConfig.getKOTPrinter();
      if (assigned && assigned.trim()) {
        _log('_resolveKOTPrinter() — PrinterConfig: ' + assigned);
        return assigned.trim();
      }
    }
    // ── THERMAL PRINTER FIX (Phase 26A.3) ──────────────────────────────────
    // window.KITCHEN_PRINTER fallback — mirrors the bill printer fix above.
    if (typeof global.KITCHEN_PRINTER === 'string' && global.KITCHEN_PRINTER.trim()) {
      _log('_resolveKOTPrinter() — window.KITCHEN_PRINTER fallback: ' + global.KITCHEN_PRINTER.trim());
      return global.KITCHEN_PRINTER.trim();
    }
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────
    _log('_resolveKOTPrinter() — no assignment, using OS default.');
    return '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BILL PRINTER RESOLUTION  (Phase 26A.1)
  //
  //  Resolution chain (highest → lowest priority):
  //    1. ctx.printerName              — caller-specified override
  //    2. PrinterConfig.getBillPrinter() — role-assigned bill printer
  //    3. ''                            — OS default (Electron decides)
  // ══════════════════════════════════════════════════════════════════════════

  function _resolveBillPrinter(ctx) {
    // Priority 1: caller-specified override
    if (ctx && ctx.printerName && typeof ctx.printerName === 'string' && ctx.printerName.trim()) {
      _log('[BILL PRINTER] Configured: (caller override) | Resolved: ' + ctx.printerName.trim());
      return ctx.printerName.trim();
    }

    // Priority 2: PrinterConfig in-memory cache (MongoDB authority)
    if (typeof global.PrinterConfig !== 'undefined' &&
        typeof global.PrinterConfig.getBillPrinter === 'function') {
      var assigned = global.PrinterConfig.getBillPrinter();
      _log('[BILL PRINTER] Configured: ' + (assigned || '(none)'));
      if (assigned && assigned.trim()) {
        _log('[BILL PRINTER] Resolved: ' + assigned.trim());
        return assigned.trim();
      }
    }

    // ── THERMAL PRINTER FIX (Phase 26A.3) ──────────────────────────────────
    // Priority 3: window.BILL_PRINTER — set by counter.js loadSettings()
    //   from /api/settings. This is the correct thermal printer name saved in
    //   the settings page. Without this fallback, if PrinterConfig.loadFromAPI()
    //   has not yet resolved (race condition on page load), we silently fall
    //   through to OS default — which is the PDF printer on the developer machine.
    if (typeof global.BILL_PRINTER === 'string' && global.BILL_PRINTER.trim()) {
      _log('[BILL PRINTER] Configured: (window.BILL_PRINTER fallback) | Resolved: ' + global.BILL_PRINTER.trim());
      return global.BILL_PRINTER.trim();
    }
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────

    _log('[BILL PRINTER] Configured: (none) | Resolved: (OS default)');
    return '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  WIDTH PROFILE RESOLUTION  (Phase 18)
  //
  //  Resolves the WidthProfiles id for a given print role so PrinterEngine
  //  can set the correct Electron page size.
  //
  //  Resolution chain (highest → lowest priority):
  //    1. ctx.widthProfileId       — explicit caller override
  //    2. PrinterConfig.getWidthProfileForRole(role)  — configured assignment
  //    3. 'w80'                    — hardcoded safe default
  //
  //  Never throws.  Returns a non-empty string always.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _resolveWidthProfileId(role, ctx)
   *
   * @param {string} role  — 'bill' | 'kot' | 'receipt' | 'counter'
   * @param {object} ctx   — call context (may contain .widthProfileId override)
   * @returns {string}     — a WidthProfiles id ('w57'|'w58'|'w76'|'w80'|'w112'|'a4'|custom)
   */
  function _resolveWidthProfileId(role, ctx) {
    // 1. Caller override
    if (ctx && ctx.widthProfileId && typeof ctx.widthProfileId === 'string' && ctx.widthProfileId.trim()) {
      _log('_resolveWidthProfileId(' + role + ') — caller override: ' + ctx.widthProfileId);
      return ctx.widthProfileId.trim();
    }

    // 2. PrinterConfig role assignment
    try {
      if (typeof global.PrinterConfig !== 'undefined' &&
          typeof global.PrinterConfig.getWidthProfileForRole === 'function') {
        var assigned = global.PrinterConfig.getWidthProfileForRole(role);
        if (assigned && assigned.trim()) {
          _log('_resolveWidthProfileId(' + role + ') — PrinterConfig: ' + assigned);
          return assigned.trim();
        }
      }
    } catch (e) {
      _err('_resolveWidthProfileId() — PrinterConfig lookup threw:', e);
    }

    // 3. Hardcoded safe default
    _log('_resolveWidthProfileId(' + role + ') — using hardcoded default w80.');
    return 'w80';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KOT PAYLOAD VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  function _validateKOTPayload(ctx) {
    if (!ctx || typeof ctx !== 'object') {
      return { valid: false, reason: 'KOT context is missing or invalid' };
    }
    var content = ctx.content;
    if (typeof content !== 'string') {
      return { valid: false, reason: 'KOT content must be a string (got ' + typeof content + ')' };
    }
    if (!content || content.trim() === '') {
      return { valid: false, reason: 'KOT content is empty — no items to print' };
    }
    return { valid: true, reason: null };
  }

  // ── Session diagnostics ───────────────────────────────────────────────────
  var _stats = {
    billRequests:    0,
    kotRequests:     0,
    reprintRequests: 0,
    testRequests:    0,
    kotErrors:       0,
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * printBill(ctx)
   *
   * Receives plain-text bill content from print-helpers.js, wraps it as HTML,
   * and dispatches via window.printerAPI.printBill() over Electron IPC.
   *
   * ctx shape (from print-helpers.js printBill()):
   * {
   *   content:     string,   — plain-text receipt lines ('\n'-joined)
   *   printerName: string,   — OS printer name (optional)
   *   logoUrl:     string,   — optional (not rendered in Phase 11 plain-text wrap)
   *   orderId:     string,
   *   invoiceNumber: string,
   *   table:       string,
   * }
   *
   * Payload sent to IPC (ctx.content replaced with content object):
   * {
   *   ...ctx,
   *   content: { html: string }   — complete HTML document
   * }
   *
   * @param {object} ctx
   * @returns {Promise<{ success: boolean, jobId: string|null }>}
   */
  function printBill(ctx) {
    _stats.billRequests++;
    _log('printBill()', {
      orderId:       ctx && ctx.orderId,
      invoiceNumber: ctx && ctx.invoiceNumber,
      table:         ctx && ctx.table,
    });

    // ── [PHASE 26A.2 TRACE — STAGE 2] ── REMOVE AFTER ANALYSIS ──────────
    console.log('[BILL PRINTER TRACE] STAGE 2 | print-service.js | printBill() | Incoming ctx.printerName:', (ctx && ctx.printerName !== undefined) ? JSON.stringify(ctx.printerName) : '(not present on ctx)');
    // ── END TRACE ─────────────────────────────────────────────────────────

    if (!isNativeBridgeAvailable()) {
      _err('printBill() — window.printerAPI not available.');
      return Promise.resolve(_fail('window.printerAPI not available'));
    }

    var plainText = ctx && ctx.content ? ctx.content : '';
    if (!plainText || plainText.trim() === '') {
      _err('printBill() — content is empty.');
      return Promise.resolve(_fail('Bill content is empty'));
    }

    // ── Phase 26A.1: Resolve bill printer (mirrors _resolveKOTPrinter) ────
    var resolvedBillPrinter = _resolveBillPrinter(ctx);

    // ── [PHASE 26A.2 TRACE — STAGE 3] ── REMOVE AFTER ANALYSIS ──────────
    console.log('[BILL PRINTER TRACE] STAGE 3 | print-service.js | _resolveBillPrinter() | Resolved Printer:', resolvedBillPrinter ? JSON.stringify(resolvedBillPrinter) : '(empty string — will use OS default)');
    // ── END TRACE ─────────────────────────────────────────────────────────

    // ── Phase 11 fix: wrap plain text → HTML ─────────────────────────────
    var billProfileId = _resolveWidthProfileId('bill', ctx);
    var htmlContent = _wrapAsHtml(plainText, billProfileId);

    // Build IPC payload: replace flat content string with content.html object
    // logoUrl is passed through so printer-engine can embed it as ESC/POS bitmap
    var ipcCtx = Object.assign({}, ctx, {
      printerName:      resolvedBillPrinter || undefined,
      content:          { html: htmlContent, widthProfileId: billProfileId, plainText: plainText },
      logoUrl:          (ctx && ctx.logoUrl) ? ctx.logoUrl : undefined,
      printerWidthDots: (billProfileId === 'w80') ? 576 : 384,
    });

    _log('[BILL PRINTER] IPC printerName: ' + (resolvedBillPrinter || '(OS default)'));
    _log('printBill() — plain text wrapped as HTML (' + htmlContent.length + ' chars). Dispatching IPC.');

    // Audit: print:started
    _emitEvent('print:started', {
      contentLength: plainText.length,
      hasLogo:       !!(ctx && ctx.logoUrl && ctx.logoUrl.length > 0),
      ts:            Date.now(),
    });

    return Promise.resolve(global.printerAPI.printBill(ipcCtx))
      .then(function(res) {
        if (res && res.success) {
          _log('[BILL PRINTER] Electron deviceName: ' + (resolvedBillPrinter || '(OS default)'));
          _emitEvent('print:completed', {
            printerName: resolvedBillPrinter || 'default',
            ts:          Date.now(),
          });
          _log('printBill() ✅ success');
          return _ok(res.data && res.data.jobId);
        }
        var result = _fail((res && res.error) || 'Native printBill failed');
        _emitEvent('print:failed', { error: result.error, ts: Date.now() });
        _err('printBill() — failed: ' + result.error);
        return result;
      })
      .catch(function(err) {
        var result = _fail('IPC error: ' + (err && err.message ? err.message : String(err)));
        _emitEvent('print:failed', { error: result.error, ts: Date.now() });
        _err('printBill() — IPC error:', err);
        return result;
      });
  }

  /**
   * printKOT(ctx)
   *
   * Receives plain-text KOT content from print-helpers.js, wraps it as HTML,
   * and dispatches via window.printerAPI.printKOT() over Electron IPC.
   *
   * ctx shape (from print-helpers.js printKOT()):
   * {
   *   content:     string,   — plain-text KOT lines from generateKOTText()
   *   orderId:     string,
   *   table:       string,
   *   printerName: string,   — optional override
   *   printerRole: string,   — optional: 'kot' | 'kitchen' | 'bar' | 'counter'
   * }
   *
   * Payload sent to IPC:
   * {
   *   ...enrichedCtx,
   *   content: { html: string }   — complete HTML document
   * }
   *
   * Error types:
   *   INVALID_PAYLOAD     — ctx missing or content empty/non-string
   *   NATIVE_API_UNAVAILABLE — window.printerAPI absent
   *   NATIVE_PRINT_FAILED — printerAPI returned success=false
   *   IPC_ERROR           — Electron IPC layer threw
   *
   * @param {object} ctx
   * @returns {Promise<{ success: boolean, jobId: string|null, errorType?: string }>}
   */
  function printKOT(ctx) {
    _stats.kotRequests++;
    _log('printKOT()', {
      orderId: ctx && ctx.orderId,
      table:   ctx && ctx.table,
    });

    // Validate payload
    var validation = _validateKOTPayload(ctx);
    if (!validation.valid) {
      _err('printKOT() — invalid payload: ' + validation.reason);
      _stats.kotErrors++;
      _emitEvent('printer:error', {
        message:   'KOT print failed — ' + validation.reason,
        orderId:   ctx && ctx.orderId,
        errorType: 'INVALID_PAYLOAD',
      });
      return Promise.resolve(_fail(validation.reason, { errorType: 'INVALID_PAYLOAD' }));
    }

    if (!isNativeBridgeAvailable()) {
      _err('printKOT() — window.printerAPI not available.');
      _stats.kotErrors++;
      _emitEvent('printer:error', {
        message:   'KOT print failed — window.printerAPI not available',
        orderId:   ctx && ctx.orderId,
        errorType: 'NATIVE_API_UNAVAILABLE',
      });
      return Promise.resolve(_fail('window.printerAPI not available', { errorType: 'NATIVE_API_UNAVAILABLE' }));
    }

    // Resolve printer
    var resolvedPrinter = _resolveKOTPrinter(ctx);

    // ── Phase 11 fix: wrap plain text → HTML ─────────────────────────────
    var kotProfileId = _resolveWidthProfileId('kot', ctx);
    var kotPlainText = ctx && ctx.content ? ctx.content : '';
    var htmlContent = _wrapAsHtml(kotPlainText, kotProfileId);

    // Build IPC payload: replace flat content string with content.html object
    var ipcCtx = Object.assign({}, ctx, {
      printerName: resolvedPrinter || undefined,
      printerRole: ctx.printerRole || 'kot',
      content:     { html: htmlContent, widthProfileId: kotProfileId, plainText: kotPlainText },
    });

    _log('printKOT() — printer: ' + (resolvedPrinter || '(OS default)') +
      ' | HTML length: ' + htmlContent.length);

    return Promise.resolve(global.printerAPI.printKOT(ipcCtx))
      .then(function(res) {
        if (res && res.success) {
          _emitEvent('printer:success', {
            job:     'KOT',
            orderId: ctx && ctx.orderId,
            printer: resolvedPrinter || 'default',
          });
          _log('printKOT() ✅ success — orderId: ' + (ctx && ctx.orderId));
          return _ok(res.data && res.data.jobId);
        }
        var errMsg = (res && res.error) || 'Native printKOT failed';
        _stats.kotErrors++;
        _err('printKOT() — failed: ' + errMsg);
        _emitEvent('printer:error', {
          message:   'KOT print failed — ' + errMsg,
          orderId:   ctx && ctx.orderId,
          errorType: 'NATIVE_PRINT_FAILED',
        });
        return _fail(errMsg, { errorType: 'NATIVE_PRINT_FAILED' });
      })
      .catch(function(err) {
        var msg = err && err.message ? err.message : String(err);
        _stats.kotErrors++;
        _err('printKOT() — IPC error:', msg);
        _emitEvent('printer:error', {
          message:   'KOT print failed — IPC error: ' + msg,
          orderId:   ctx && ctx.orderId,
          errorType: 'IPC_ERROR',
        });
        return _fail('IPC error: ' + msg, { errorType: 'IPC_ERROR' });
      });
  }

  /**
   * reprintBill(ctx)
   *
   * Receives plain-text bill content, wraps as HTML, dispatches via
   * window.printerAPI.reprintBill() over Electron IPC.
   * CRITICAL: Never affects revenue, analytics, or order lifecycle state.
   * The isReprint flag is enforced on the Electron side (PrinterEngine).
   *
   * ctx shape: same as printBill() plus { isReprint: true, reprintNumber: number }
   *
   * @param {object} ctx
   * @returns {Promise<{ success: boolean, jobId: string|null }>}
   */
  function reprintBill(ctx) {
    _stats.reprintRequests++;
    _log('reprintBill()', {
      invoiceNumber: ctx && ctx.invoiceNumber,
      orderId:       ctx && ctx.orderId,
    });

    if (!isNativeBridgeAvailable()) {
      _err('reprintBill() — window.printerAPI not available.');
      return Promise.resolve(_fail('window.printerAPI not available'));
    }

    var plainText = ctx && ctx.content ? ctx.content : '';
    if (!plainText || plainText.trim() === '') {
      _err('reprintBill() — content is empty.');
      return Promise.resolve(_fail('Reprint content is empty'));
    }

    // ── Phase 11 fix: wrap plain text → HTML ─────────────────────────────
    var reprintProfileId = _resolveWidthProfileId('bill', ctx);
    var htmlContent = _wrapAsHtml(plainText, reprintProfileId);

    // Enforce isReprint flag; replace flat content string with content.html object
    var ipcCtx = Object.assign({}, ctx, {
      isReprint: true,
      content:   { html: htmlContent, widthProfileId: reprintProfileId, plainText: plainText },
    });

    _log('reprintBill() — HTML length: ' + htmlContent.length + '. Dispatching IPC.');

    return Promise.resolve(global.printerAPI.reprintBill(ipcCtx))
      .then(function(res) {
        if (res && res.success) {
          _emitEvent('print:completed', {
            printerName: (ctx && ctx.printerName) || 'default',
            isReprint:   true,
            ts:          Date.now(),
          });
          _log('reprintBill() ✅ success');
          return _ok(res.data && res.data.jobId);
        }
        var result = _fail((res && res.error) || 'Native reprintBill failed');
        _emitEvent('print:failed', { error: result.error, isReprint: true, ts: Date.now() });
        _err('reprintBill() — failed: ' + result.error);
        return result;
      })
      .catch(function(err) {
        var result = _fail('IPC error: ' + (err && err.message ? err.message : String(err)));
        _emitEvent('print:failed', { error: result.error, isReprint: true, ts: Date.now() });
        _err('reprintBill() — IPC error:', err);
        return result;
      });
  }

  /**
   * testPrint(printerName)
   *
   * Sends a test page via window.printerAPI.testPrint().
   * The IPC handler in main.js generates the HTML for test jobs —
   * no wrapping required here.
   *
   * @param {string} [printerName]
   * @returns {Promise<{ success: boolean, jobId: string|null }>}
   */
  function testPrint(printerName) {
    _stats.testRequests++;
    _log('testPrint()', { printerName: printerName || '(OS default)' });

    if (!isNativeBridgeAvailable()) {
      _err('testPrint() — window.printerAPI not available.');
      return Promise.resolve(_fail('window.printerAPI not available'));
    }

    return Promise.resolve(global.printerAPI.testPrint(printerName || null))
      .then(function(res) {
        if (res && res.success) {
          _log('testPrint() ✅ success');
          return _ok(res.data && res.data.jobId);
        }
        return _fail((res && res.error) || 'Native testPrint failed');
      })
      .catch(function(err) {
        _err('testPrint() — IPC error:', err);
        return _fail('IPC error: ' + (err && err.message ? err.message : String(err)));
      });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    var kotPrinter = '';
    if (typeof global.PrinterConfig !== 'undefined' &&
        typeof global.PrinterConfig.getKOTPrinter === 'function') {
      kotPrinter = global.PrinterConfig.getKOTPrinter() || '';
    }
    var bridgeOk = isNativeBridgeAvailable();
    return {
      phase:     '18',
      module:    'print-service',
      stats:     Object.assign({}, _stats),
      transport: 'NATIVE_ELECTRON',
      bridge: {
        available: bridgeOk,
        methods:   bridgeOk
          ? ['getPrinters', 'printBill', 'printKOT', 'reprintBill', 'testPrint', 'getQueueStatus']
          : [],
      },
      billRouting: {
        assignedPrinter:     (typeof global.PrinterConfig !== 'undefined' && typeof global.PrinterConfig.getBillPrinter === 'function'
          ? global.PrinterConfig.getBillPrinter() : '') || '(none — using OS default)',
        printerConfigLoaded: typeof global.PrinterConfig !== 'undefined',
      },
      kotRouting: {
        assignedPrinter:     kotPrinter || '(none — using OS default)',
        printerConfigLoaded: typeof global.PrinterConfig !== 'undefined',
      },
    };
  }

  // ── Expose globally ───────────────────────────────────────────────────────
  global.PrintService = {
    _phase:  '18',
    _module: 'print-service',

    printBill:   printBill,
    printKOT:    printKOT,
    reprintBill: reprintBill,
    testPrint:   testPrint,

    isNativeBridgeAvailable: isNativeBridgeAvailable,

    status: status,
  };

  _log(
    '✅ Phase 18 loaded — Native Electron transport | plain-text → HTML wrapping | Width Profile page size active' +
    ' | window.printerAPI: ' + (isNativeBridgeAvailable() ? 'AVAILABLE' : '⚠️  NOT AVAILABLE')
  );

  // ── Phase 18.4: Auto-load PrinterConfig from MongoDB on startup ──────────
  // This ensures widthProfileId is resolved correctly from saved settings
  // rather than falling back to the hardcoded 'w80' default every time.
  // Non-blocking: fires and forgets — never delays module initialisation.
  (function _autoLoadPrinterConfig() {
    try {
      if (typeof global.PrinterConfig !== 'undefined' &&
          typeof global.PrinterConfig.loadFromAPI === 'function' &&
          !global.PrinterConfig.isLoaded()) {
        global.PrinterConfig.loadFromAPI()
          .then(function(cfg) {
            _log('Auto-loaded PrinterConfig from MongoDB — bill: ' +
              (cfg.billWidthProfile || 'w80(default)') +
              ' | kot: ' + (cfg.kotWidthProfile || 'w80(default)'));
          })
          .catch(function(err) {
            _err('Auto-load PrinterConfig failed (non-fatal, using defaults):', err && err.message);
          });
      }
    } catch (e) { /* non-fatal — defaults will be used */ }
  }());

}(window));