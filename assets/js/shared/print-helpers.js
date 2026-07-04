// ═══════════════════════════════════════════════════════════════════════════
//  shared/print-helpers.js — TableFlow Shared Print Utility
//  Regression fix for Phase 7A extraction.
//
//  Provides:
//    generateKOTText(order)          — plain-text KOT for thermal printer
//    generateKOT(order)              — alias (legacy compat)
//    printKOT(order, _btn)           — send KOT to Print Agent
//    sendToPrinterKOT(content)       — auto-print path (placeOrder)
//    sendKOTToPrint(order)           — direct KOT send (legacy alias)
//    generateBill(orderData, _btn)   — async: build bill + send to agent
//    generateThermalBill(order)      — standalone plain-text bill builder
//    printBill(content, btn, logoUrl)— send pre-built bill to Print Agent
//
//  Both counter.html and dashboard.html load this file BEFORE their
//  page-level script.  All functions are assigned to window so they are
//  accessible globally.
//
//  Depends on:
//    window.PRINT_ENABLED   — set by loadSettings() in each page script
//    window.BILL_PRINTER    — optional: target printer name
//    window.KITCHEN_PRINTER — optional: target printer name
//    window.BACKEND_URL     — set by page script
//    getAuthToken()         — from shared/auth.js
//    showToast()            — defined in each page script (with fallback)
//    eventBus               — from shared/eventbus.js (optional)
//
//  Design rules:
//    • Zero UI rendering — print infrastructure only
//    • Never calls placeOrder, loadOrders, renderAll, or any page function
//    • All existing function signatures are preserved exactly
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Internal helpers ──────────────────────────────────────────────────────

  function _toast(msg, type) {
    if (typeof notify !== 'undefined') {
      var t = type === 'success' ? 'success' : type === 'error' ? 'error' : 'warning';
      notify[t](msg);
    }
    if (typeof showToast === 'function') { showToast(msg, type || 'error'); return; }
    var el = document.getElementById('toast');
    if (el) { el.textContent = msg; el.className = 'toast ' + (type || 'error') + ' show'; setTimeout(function(){ el.className = 'toast'; }, 3500); }
  }

  function _getPrintEnabled() {
    return (typeof PRINT_ENABLED !== 'undefined') ? PRINT_ENABLED : false;
  }

  function _getBillPrinter() {
    // ── THERMAL PRINTER FIX (Phase 26A.4) ──────────────────────────────────
    // Check both the local closure variable (set by counter.js loadSettings)
    // AND window.BILL_PRINTER (set by _hydratePrinterConfig and PrinterConfig.loadFromAPI).
    // The local variable may be empty if this function is called before loadSettings()
    // completes; window.BILL_PRINTER is the authoritative fallback.
    var _local  = (typeof BILL_PRINTER    !== 'undefined') ? BILL_PRINTER    : '';
    var _global = (typeof window !== 'undefined' && window.BILL_PRINTER) ? window.BILL_PRINTER : '';
    return (_local || _global) || undefined;
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────
  }

  function _getKitchenPrinter() {
    // ── THERMAL PRINTER FIX (Phase 26A.4) ──────────────────────────────────
    var _local  = (typeof KITCHEN_PRINTER !== 'undefined') ? KITCHEN_PRINTER : '';
    var _global = (typeof window !== 'undefined' && window.KITCHEN_PRINTER) ? window.KITCHEN_PRINTER : '';
    return (_local || _global) || undefined;
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────
  }

  function _getBackendUrl() {
    if (typeof BACKEND_URL !== 'undefined' && BACKEND_URL) return BACKEND_URL;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000' : window.location.origin;
  }

  // ─── KOT duplicate-print guards ────────────────────────────────────────────
  // Declared here so counter + dashboard share the same lock within a tab.
  // Cross-tab dedup is handled by BroadcastSync elsewhere.
  if (!global._kotPrintInProgress)  global._kotPrintInProgress  = false;
  if (!global._kotPrintedOrderIds)  global._kotPrintedOrderIds  = new Set();
  if (!global._printBillInProgress) global._printBillInProgress = false;

  // ═══════════════════════════════════════════════════════════════════
  //  generateKOTText(order) — thermal KOT, plain-text, width-profile-driven
  //  Phase 17: W derived from PrinterConfig.getKOTWidthProfile() →
  //            WidthProfiles.getById() → profile.charWidth.
  //            Fallback chain: WidthProfiles.getDefault() → 32.
  // ═══════════════════════════════════════════════════════════════════
  function generateKOTText(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateKOTText] Invalid order:', order);
      return '';
    }

    // ── Phase 17: Derive W from WidthProfiles registry (KOT role) ────────────
    // Lookup chain:
    //   PrinterConfig.getKOTWidthProfile()   — resolved profile id ('w58', 'w80', …)
    //   → WidthProfiles.getById(profileId)   — full profile object
    //   → profile.charWidth                  — characters per line
    //   → WidthProfiles.getDefault()         — if getById() returned null
    //   → 32                                 — literal last-resort (58mm KOT default)
    //
    // 32 is the literal last-resort (not 40) because KOT printers are
    // predominantly 58mm in Indian F&B POS deployments (charWidth=32),
    // whereas bill printers default to 80mm (charWidth=42/40).
    // This matches the pre-Phase-17 hardcoded value so zero regression occurs
    // when neither PrinterConfig nor WidthProfiles is available.
    var _p17KotProfileId = (typeof PrinterConfig !== 'undefined' &&
                            typeof PrinterConfig.getKOTWidthProfile === 'function')
      ? PrinterConfig.getKOTWidthProfile()
      : null;
    var _p17KotProfile = null;
    if (typeof WidthProfiles !== 'undefined' && typeof WidthProfiles.getById === 'function') {
      if (_p17KotProfileId) {
        _p17KotProfile = WidthProfiles.getById(_p17KotProfileId) || WidthProfiles.getDefault() || null;
      } else {
        _p17KotProfile = WidthProfiles.getDefault() || null;
      }
    }
    var W = (_p17KotProfile && typeof _p17KotProfile.charWidth === 'number')
      ? _p17KotProfile.charWidth
      : 32;
    console.log('[generateKOTText] Phase 17 — kotWidthProfile:', _p17KotProfileId || '(none/fallback)',
      '| charWidth (W):', W,
      '| source:', _p17KotProfile ? _p17KotProfile.id : 'fallback-literal-32');
    console.log('[KOT WIDTH] profile:', _p17KotProfileId || 'w80-fallback');
    console.log('[KOT WIDTH] charWidth:', W);
    // ── End Phase 17 width resolution ─────────────────────────────────────────

    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);

    var orderId = order['order id'] || order['order_id'] || order.orderId || '-';
    var table   = order['table number'] || order.table || '-';
    var timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    var parsedItems = [];
    if (Array.isArray(order.orderItems) && order.orderItems.length) {
      parsedItems = order.orderItems.map(function(i) {
        return {
          quantity:  parseInt(i.qty || i.quantity || 1, 10) || 1,
          name:      (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
          modifiers: Array.isArray(i.modifiers) ? i.modifiers : [],
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.items) && order.items.length) {
      parsedItems = order.items.map(function(i) {
        return {
          quantity:  parseInt(i.qty || i.quantity || 1, 10) || 1,
          name:      (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
          modifiers: Array.isArray(i.modifiers) ? i.modifiers : [],
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.food) && order.food.length) {
      // KOTRuntime (Phase 7G.3): food is an array of enriched item objects
      parsedItems = order.food.map(function(i) {
        if (typeof i === 'object' && i !== null) {
          return {
            quantity:  parseInt(i.qty || i.quantity || 1, 10) || 1,
            name:      (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
            modifiers: Array.isArray(i.modifiers) ? i.modifiers : [],
          };
        }
        var s = String(i).trim();
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim(), modifiers: [] };
        return { quantity: 1, name: s, modifiers: [] };
      }).filter(function(i) { return i.name; });
    } else {
      // Legacy: food as comma-separated string e.g. '1x Paneer Tikka, 2x Chai'
      var rawFood = typeof order.food === 'string' ? order.food : '';
      parsedItems = rawFood.split(',').map(function(s) { return s.trim(); }).filter(Boolean).map(function(s) {
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim(), modifiers: [] };
        return { quantity: 1, name: s, modifiers: [] };
      });
    }

    // 7M.MODIFIER.PRINT.1: render modifier child lines under parent item in KOT
    var itemLines = parsedItems.map(function(item) {
      var parentLine = item.quantity + 'x ' + item.name;
      var mods = Array.isArray(item.modifiers) ? item.modifiers : [];
      if (mods.length === 0) return parentLine;
      var modLines = mods.map(function(m) {
        return '   + ' + (m.name || '');
      });
      return [parentLine].concat(modLines).join('\n');
    }).join('\n');

    return [
      '',
      border,
      '      KITCHEN ORDER TICKET',
      '              KOT',
      border,
      'Order : ' + orderId,
      'Table : ' + table,
      'Time  : ' + timeStr,
      dashes,
      'ITEMS:',
      dashes,
      itemLines,
      dashes,
      '',
      '',
    ].join('\n');
  }

  // Alias for legacy compatibility
  function generateKOT(order) {
    return generateKOTText(order);
  }

  // ═══════════════════════════════════════════════════════════════════
  //  printKOT(order, _btn) — manual KOT button handler
  // ═══════════════════════════════════════════════════════════════════
  function printKOT(order, _btn) {
    console.log('[printKOT] Called. PRINT_ENABLED =', _getPrintEnabled());

    if (!order || typeof order !== 'object') {
      console.error('[printKOT] Invalid order:', order);
      _toast('Order data invalid — cannot print KOT', 'error');
      return;
    }

    if (!_getPrintEnabled()) {
      console.log('🚫 [printKOT] Print blocked — PRINT_ENABLED is OFF.');
      return;
    }

    var orderId = order['order id'] || order['order_id'] || '';

    // Session-level dedup
    if (orderId && global._kotPrintedOrderIds.has(orderId)) {
      console.warn('⚠️ [printKOT] Order', orderId, 'already KOT-printed this session — blocked.');
      if (_btn) {
        var orig = _btn.textContent;
        _btn.textContent = '✅ Already Printed';
        setTimeout(function() { _btn.textContent = orig; }, 2000);
      }
      return;
    }

    // In-flight lock
    if (global._kotPrintInProgress) {
      console.warn('⚠️ [printKOT] Another KOT print in progress — ignoring.');
      return;
    }
    global._kotPrintInProgress = true;

    if (_btn) { _btn.disabled = true; _btn.textContent = '⏳ Printing…'; }

    var content = generateKOTText(order);
    console.log('KOT CONTENT:\n' + content);

    if (!content || content.trim() === '') {
      console.error('❌ [printKOT] KOT content empty — aborting.');
      _toast('⚠ KOT content empty — no items in order', 'error');
      global._kotPrintInProgress = false;
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
      return;
    }

    if (orderId) global._kotPrintedOrderIds.add(orderId);

    // [Phase 7] Route through PrintService — transport selected by USE_NATIVE_PRINTING flag.
    // LEGACY_AGENT (default): identical to direct fetch. NATIVE_ELECTRON: via window.printerAPI.
    var _kotPrintService = (typeof PrintService !== 'undefined') ? PrintService : null;
    if (_kotPrintService) {
      _kotPrintService.printKOT({ content: content, orderId: orderId })
        .then(function(result) {
          if (result && result.success) {
            console.log('✅ [printKOT] KOT sent for order', orderId);
            if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_SUCCESS', { job: 'KOT', orderId: orderId });
            if (_btn) {
              _btn.textContent = '✅ KOT Sent!';
              setTimeout(function() { if (_btn && !_btn.disabled) _btn.textContent = '🍳 KOT'; }, 4000);
            }
          } else {
            var _kotErr = result && result.error ? result.error : 'Print failed';
            console.error('❌ [printKOT] Print error:', _kotErr);
            if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + _kotErr, orderId: orderId });
            if (orderId) global._kotPrintedOrderIds.delete(orderId);
            if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
          }
        })
        .catch(function(err) {
          console.error('❌ [printKOT] PrintService error:', err);
          if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + err.message, orderId: orderId });
          if (orderId) global._kotPrintedOrderIds.delete(orderId);
          if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
        })
        .finally(function() {
          global._kotPrintInProgress = false;
        });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed.
      // PrintService is required. If this branch executes, print-service.js
      // was not loaded before print-helpers.js — check load order in counter.html / dashboard.html.
      console.error('❌ [printKOT] PrintService unavailable — KOT not sent for order', orderId);
      if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'PrintService not loaded', orderId: orderId });
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
      global._kotPrintInProgress = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  sendToPrinterKOT(content) — auto-print on placeOrder
  // ═══════════════════════════════════════════════════════════════════
  function sendToPrinterKOT(content) {
    if (global._kotPrintInProgress) {
      console.warn('⚠️ [sendToPrinterKOT] KOT print in progress — ignoring.');
      return;
    }
    global._kotPrintInProgress = true;

    var plainContent;
    try {
      var order = typeof content === 'string' ? JSON.parse(content) : content;
      plainContent = generateKOTText(order);
    } catch (e) {
      if (typeof content === 'string' && !content.trim().startsWith('<') && !content.trim().startsWith('{')) {
        plainContent = content;
      } else {
        console.error('[sendToPrinterKOT] Could not parse order:', e);
        global._kotPrintInProgress = false;
        return;
      }
    }

    if (!plainContent || plainContent.trim() === '') {
      console.error('[sendToPrinterKOT] KOT content empty — aborting.');
      global._kotPrintInProgress = false;
      return;
    }

    // [Phase 7] Route through PrintService
    var _stkPs = (typeof PrintService !== 'undefined') ? PrintService : null;
    if (_stkPs) {
      _stkPs.printKOT({ content: plainContent })
        .then(function(result) {
          if (result && result.success) { console.log('✅ KOT sent to printer'); }
          else { console.error('❌ KOT Print error', result && result.error); }
        })
        .catch(function(err) { console.error('❌ KOT Print error', err); })
        .finally(function() {
          setTimeout(function() { global._kotPrintInProgress = false; }, 2000);
        });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed. PrintService is required.
      console.error('❌ [sendToPrinterKOT] PrintService unavailable — KOT not sent.');
      setTimeout(function() { global._kotPrintInProgress = false; }, 2000);
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  sendKOTToPrint(order) — direct KOT send (legacy alias)
  // ═══════════════════════════════════════════════════════════════════
  function sendKOTToPrint(order) {
    var content = generateKOTText(order);
    // [Phase 7] Route through PrintService
    if (typeof PrintService !== 'undefined') {
      PrintService.printKOT({ content: content })
        .then(function(r) {
          if (r && r.success) { console.log('KOT sent to printer'); }
          else { console.error('Print error', r && r.error); }
        })
        .catch(function(err) { console.error('Print error', err); });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed. PrintService is required.
      console.error('❌ [sendKOTToPrint] PrintService unavailable — KOT not sent.');
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateThermalBill(order) — standalone plain-text bill, 40-char
  //  Phase 7B.BILLING.7: reads BillingConfigManager when available.
  //  Falls back to order-level defaults for Electron-offline safety.
  // ═══════════════════════════════════════════════════════════════════
  function generateThermalBill(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateThermalBill] Invalid order:', order);
      return '';
    }

    // ── Pull live config from BillingConfigManager (Phase 7B.BILLING.7) ──
    var _bcmPs = {};
    var _bcmCfg = {};
    if (typeof BillingConfigManager !== 'undefined') {
      try { _bcmPs  = BillingConfigManager.getPrintSettings() || {}; } catch (_) {}
      try { _bcmCfg = BillingConfigManager.get() || {}; } catch (_) {}
      console.log('[THERMAL PRINT] generateThermalBill() — BCM loaded, restaurantName:', _bcmPs.restaurantName);
    } else {
      console.warn('[THERMAL PRINT] generateThermalBill() — BillingConfigManager not available, using fallback values');
    }

    // ── Phase 16: Derive W from WidthProfiles registry (bill role) ────────────
    // Lookup chain: PrinterConfig.getBillWidthProfile() → WidthProfiles.getById()
    //   → profile.charWidth → WidthProfiles.getDefault() → literal 40 (last resort).
    // Literal 40 is only reached when both globals are absent — zero regression.
    var _p16BillProfileId = (typeof PrinterConfig !== 'undefined' &&
                             typeof PrinterConfig.getBillWidthProfile === 'function')
      ? PrinterConfig.getBillWidthProfile()
      : 'w80';
    var _p16BillProfile = null;
    if (typeof WidthProfiles !== 'undefined' && typeof WidthProfiles.getById === 'function') {
      _p16BillProfile = WidthProfiles.getById(_p16BillProfileId) ||
                        WidthProfiles.getDefault() ||
                        null;
    }
    var W = (_p16BillProfile && typeof _p16BillProfile.charWidth === 'number')
      ? _p16BillProfile.charWidth
      : 40;
    console.log('[generateThermalBill] Phase 16 — billWidthProfile:', _p16BillProfileId,
      '| charWidth (W):', W,
      '| source:', _p16BillProfile ? _p16BillProfile.id : 'fallback-literal');
    console.log('[BILL WIDTH] profile:', _p16BillProfileId || 'w80-fallback');
    console.log('[BILL WIDTH] charWidth:', W);
    // ── End Phase 16 width resolution ─────────────────────────────────────────

    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);
    var thin   = '.'.repeat(W);

    var centre = function(str) {
      str = String(str || '');
      if (str.length >= W) return str.substring(0, W);
      var spaces = Math.floor((W - str.length) / 2);
      return ' '.repeat(spaces) + str;
    };

    var lr = function(left, right) {
      left  = String(left  || '');
      right = String(right || '');
      var total = left.length + right.length;
      if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
      return left + ' '.repeat(W - total) + right;
    };

    var now  = new Date();
    var pad  = function(n) { return String(n).padStart(2, '0'); };
    var date = pad(now.getDate()) + '/' + pad(now.getMonth() + 1) + '/' + now.getFullYear();
    var h12  = now.getHours() % 12 || 12;
    var ampm = now.getHours() < 12 ? 'AM' : 'PM';
    var time = pad(h12) + ':' + pad(now.getMinutes()) + ' ' + ampm;

    // ── Identity from BCM ──────────────────────────────────────────────────
    var restaurantName = _bcmPs.restaurantName || _bcmCfg.restaurantName || 'RESTAURANT';
    var address        = _bcmPs.address        || _bcmCfg.location       || '';
    var phone          = _bcmPs.phone          || _bcmCfg.phone          || '';
    var gstNumber      = _bcmPs.gstNumber      || _bcmCfg.gstNumber      || '';
    var fssaiNumber    = _bcmPs.fssai          || _bcmCfg.fssai          || '';
    var footerMsg      = _bcmPs.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F';
    var invoicePrefix  = _bcmPs.invoicePrefix  || _bcmCfg.invoicePrefix  || '';

    // ── Visibility flags ───────────────────────────────────────────────────
    var showGST    = _bcmPs.showGST    !== undefined ? !!_bcmPs.showGST    : true;
    var showPhone  = _bcmPs.showPhone  !== undefined ? !!_bcmPs.showPhone  : true;
    var showFssai  = _bcmPs.showFssai  !== undefined ? !!_bcmPs.showFssai  : false;
    var showFooter = _bcmPs.showFooter !== undefined ? !!_bcmPs.showFooter : true;

    // ── GST calculation (Phase 7B.BILLING.7) ──────────────────────────────
    var gstRate     = parseFloat(_bcmPs.gstRate || _bcmCfg.gstPercent || 0) || 0;
    var taxInclusive = _bcmPs.taxInclusive === true || _bcmCfg.taxMode === 'inclusive';

    var orderId  = order.orderId || order['order id'] || '-';
    var table    = order.table || order['table number'] || '-';
    var payment  = order.payment || 'Cash';
    var custName = order.name || '';
    var totalRaw = parseFloat(order.total || order._precomputedTotal || 0);

    var items = Array.isArray(order.items) && order.items.length ? order.items
      : Array.isArray(order.orderItems) && order.orderItems.length
        ? order.orderItems.map(function(i) { return { name: i.name || i.item_name || '', qty: parseInt(i.qty || i.quantity || 1), price: parseFloat(i.price || 0) }; })
        : [];

    var hasPrices = items.some(function(i) { return (i.price || 0) > 0; });

    // [PRINT USING CANONICAL SNAPSHOT] preferred path
    // Preferred: canonical fields from window.currentOrder (set by _renderSummary).
    // Fallback: derive from raw totals for legacy / reprint callers.
    var baseSubtotal, modifierTotalAmt, gstAmt, grandTotal, roundDiff;

    if (typeof order.baseSubtotal === 'number' && order.baseSubtotal >= 0
        && typeof order.grandTotal === 'number') {
      // [PRINT USING CANONICAL SNAPSHOT] — read directly from authoritative snapshot
      baseSubtotal     = order.baseSubtotal;
      modifierTotalAmt = typeof order.modifierTotal === 'number' ? order.modifierTotal : 0;
      gstAmt           = typeof order.taxTotal      === 'number' ? order.taxTotal      : 0;
      grandTotal       = order.grandTotal;
      roundDiff        = typeof order.roundOffDiff  === 'number' ? order.roundOffDiff  : 0;
      console.log('[PRINT USING CANONICAL SNAPSHOT] generateThermalBill() — reading authoritative snapshot.');
    } else {
      // Fallback: legacy callers without separated billing fields
      console.warn('[BILLING SNAPSHOT] generateThermalBill() — canonical fields missing, using fallback derivation.');
      modifierTotalAmt = 0;
      roundDiff        = 0;
      var subtotalRaw  = hasPrices
        ? items.reduce(function(s, i) { return s + ((i.price || 0) * (i.qty || 1)); }, 0)
        : totalRaw;

      if (taxInclusive && gstRate > 0) {
        gstAmt       = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
        baseSubtotal = parseFloat((subtotalRaw - gstAmt).toFixed(2));
        grandTotal   = subtotalRaw;
      } else {
        baseSubtotal = subtotalRaw;
        gstAmt       = parseFloat(((baseSubtotal * gstRate) / 100).toFixed(2));
        grandTotal   = parseFloat((baseSubtotal + gstAmt).toFixed(2));
      }
    }

    // Keep legacy var name for downstream compat
    var subtotal = baseSubtotal;

    console.log('[BASE SUBTOTAL]', baseSubtotal, '| [MODIFIER TOTAL]', modifierTotalAmt,
      '| [TAX TOTAL]', gstAmt, '| [ROUND OFF]', roundDiff, '| [GRAND TOTAL]', grandTotal);

    // Round-off via BCM if available (only when not already pre-computed from order context)
    if (!roundDiff && typeof BillingConfigManager !== 'undefined' && typeof BillingConfigManager.applyRoundOff === 'function') {
      var _rounded7M = BillingConfigManager.applyRoundOff(grandTotal);
      roundDiff  = parseFloat((_rounded7M - grandTotal).toFixed(2));
      grandTotal = _rounded7M;
    }

    var halfGST = gstRate / 2;

    // ── Invoice number — Phase 7H.3: resolve from InvoiceLifecycleManager ──
    //  Priority: ctx.invoiceNumber > ILM lookup > legacy prefix fallback
    var invoiceNum = '';
    var printLabel = order.printLabel || '';

    if (order.invoiceNumber) {
      invoiceNum = order.invoiceNumber;
      if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
        try { printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
      }
      console.log('[PRINT SEQUENCE] generateThermalBill() — invoiceNum from ctx:', invoiceNum, 'printLabel:', printLabel);
    } else if (orderId && orderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
      try {
        var _ilmInv = InvoiceLifecycleManager.getInvoiceNumber(orderId);
        if (_ilmInv) {
          invoiceNum = _ilmInv;
          if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_ilmInv);
          console.log('[PRINT SEQUENCE] generateThermalBill() — invoiceNum from ILM:', invoiceNum, 'printLabel:', printLabel);
        }
      } catch (_) {}
    }
    // Legacy fallback
    // CRITICAL: if orderId already IS a formatted bill number (e.g. "BILL-2025-26-0001")
    // do NOT prepend invoicePrefix again — causes BILLBILL-... double prefix.
    if (!invoiceNum) {
      var _tbAlreadyFormatted = invoicePrefix && orderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
      invoiceNum = (invoicePrefix && !_tbAlreadyFormatted) ? invoicePrefix + '-' + orderId : orderId;
      console.log('[PRINT SEQUENCE] generateThermalBill() — invoiceNum from legacy fallback:', invoiceNum, '| alreadyFormatted:', _tbAlreadyFormatted);
    }

    // ── Item rows ──────────────────────────────────────────────────────────
    // 7M.MODIFIER.PRINT.1: render modifier child lines under parent item
    var itemLines = items.map(function(item) {
      var name = (item.name || item.item_name || '').trim();
      var qty  = item.qty || item.quantity || 1;
      var mods = Array.isArray(item.modifiers) ? item.modifiers : [];

      var parentLine;
      if (hasPrices && item.price > 0) {
        parentLine = lr('  ' + qty + 'x ' + name, 'Rs.' + (item.price * qty).toFixed(0));
      } else {
        parentLine = '  ' + qty + 'x ' + name;
      }

      if (mods.length === 0) return parentLine;

      // Modifier child lines — indented under parent, never a separate order item
      var modLines = mods.map(function(m) {
        var modLabel = '    + ' + (m.name || '');
        if (hasPrices && parseFloat(m.price) > 0) {
          return lr(modLabel, 'Rs.' + parseFloat(m.price).toFixed(0));
        }
        return modLabel;
      });

      return [parentLine].concat(modLines).join('\n');
    }).join('\n');

    // ── 7M.CART.INVOICE.PRICE.RENDER.FIX: Build receipt with full breakdown ──
    var gstLines = (showGST && gstRate > 0 && gstAmt > 0)
      ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
        lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
      : null;

    // Modifier total row — only shown when modifiers/addons present
    var modifierLine = (modifierTotalAmt > 0)
      ? lr('  Modifiers', 'Rs.' + modifierTotalAmt.toFixed(2))
      : null;

    // Round-off row — only shown when rounding was applied
    var roundOffLine = (roundDiff && roundDiff !== 0)
      ? lr('  Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
      : null;

    console.log('[GST PRINT] generateThermalBill() — gstRate:', gstRate, '%, taxInclusive:', taxInclusive, ', gstAmt:', gstAmt, ', grandTotal:', grandTotal);

    return [
      '',
      border,
      centre(restaurantName),
      address                       ? centre(address)                  : null,
      (showPhone && phone)          ? centre('Tel: ' + phone)          : null,
      (showGST && gstNumber)        ? centre('GSTIN: ' + gstNumber)    : null,
      (showFssai && fssaiNumber)    ? centre('FSSAI: ' + fssaiNumber)  : null,
      border,
      centre('** TAX INVOICE **'),
      dashes,
      lr('Invoice: ' + invoiceNum, 'Date: ' + date),
      lr('Time   : ' + time,       'Table: ' + table),
      // Phase 7H.3.A — Order ID line (always show when distinct from invoice number)
      (orderId && orderId !== '-' && orderId !== invoiceNum)
        ? lr('Order ID: ' + orderId, '')
        : null,
      // Phase 7H.3.A — Print / Reprint label
      // PRINT #1  → "Print  : PRINT #1"
      // REPRINT #N → dashes + centred "*** REPRINT #N ***" + dashes  (visually separated)
      (function() {
        if (!printLabel) return null;
        if (printLabel === 'PRINT #1') return centre('Print  : PRINT #1');
        // Build canonical REPRINT label from printLabel (handles both
        // "REPRINT #2" from ILM and legacy "PRINT #2" shape)
        var _rpLabel = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
        if (_rpLabel.indexOf('REPRINT') === -1) _rpLabel = 'REPRINT ' + printLabel;
        return dashes + '\n' + centre('*** ' + _rpLabel + ' ***') + '\n' + dashes;
      }()),
      custName ? lr('Name   : ' + custName, '') : null,
      dashes,
      hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
      thin,
      itemLines,
      dashes,
      lr('  Subtotal',  'Rs.' + baseSubtotal.toFixed(2)),
      modifierLine,
      gstLines,
      roundOffLine,
      border,
      lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
      border,
      lr('  Payment:', payment.toUpperCase()),
      '',
      showFooter ? centre(footerMsg) : null,
      '',
      '',
    ].filter(function(l) { return l !== null; }).join('\n');
  }

  // ═══════════════════════════════════════════════════════════════════
  //  printBill(content, btn, logoUrl) — send pre-built bill to agent
  //  Phase 7B.BILLING.7: emits print:started / print:completed / print:failed
  // ═══════════════════════════════════════════════════════════════════
  function printBill(billContent, _triggerBtn, logoUrl) {
    if (!billContent || billContent.trim() === '') {
      console.error('❌ [printBill] billContent is empty — aborting.');
      _toast('⚠ Bill content is empty — cannot print', 'error');
      if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('print:failed', { error: 'Bill content empty', ts: Date.now() });
      }
      return;
    }

    if (global._printBillInProgress) {
      console.warn('⚠️ [printBill] Print already in progress — ignoring duplicate request.');
      return;
    }
    global._printBillInProgress = true;

    // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:started
    var _printMeta = { contentLength: billContent.length, hasLogo: !!(logoUrl && logoUrl.length > 0), ts: Date.now() };
    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit('print:started', _printMeta); } catch (_) {}
    }
    console.log('[PRINT ENGINE] print:started emitted — contentLength:', _printMeta.contentLength, 'hasLogo:', _printMeta.hasLogo);

    if (_triggerBtn) { _triggerBtn.disabled = true; _triggerBtn.textContent = '⏳ Printing…'; }

    var _printerName = _getBillPrinter();

    // ── [PHASE 26A.2 TRACE — STAGE 1] ── REMOVE AFTER ANALYSIS ──────────
    console.log('[BILL PRINTER TRACE] STAGE 1 | print-helpers.js | printBill() | Configured BILL_PRINTER:', _printerName !== undefined ? JSON.stringify(_printerName) : '(undefined — window.BILL_PRINTER not set)');
    // ── END TRACE ─────────────────────────────────────────────────────────

    // [Phase 7] Route through PrintService — transport selected by USE_NATIVE_PRINTING flag.
    // Audit events (print:started, print:completed, print:failed) are emitted by PrintService
    // so they continue to reach PrintSequenceManager / ActivityLogger regardless of transport.
    var _pbPs = (typeof PrintService !== 'undefined') ? PrintService : null;
    if (_pbPs) {
      // Pass content + metadata; PrintService handles transport + audit events
      _pbPs.printBill({
        content:     billContent,
        logoUrl:     logoUrl     || undefined,
        printerName: _printerName || undefined,
      })
      .then(function(result) {
        if (result && result.success) {
          console.log('✅ [printBill] Bill sent successfully (transport: ' + result.transport + ').');
          if (_triggerBtn) {
            _triggerBtn.textContent = '✅ Printed!';
            setTimeout(function() {
              _triggerBtn.disabled    = false;
              _triggerBtn.textContent = '🧾 Bill';
            }, 3000);
          }
        } else {
          var _pbErr = result && result.error ? result.error : 'Print failed';
          console.error('❌ [printBill] PrintService error:', _pbErr);
          if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
        }
      })
      .catch(function(err) {
        console.error('❌ [printBill] PrintService threw:', err);
        if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      })
      .finally(function() {
        global._printBillInProgress = false;
      });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed. PrintService is required.
      // If this branch executes, print-service.js was not loaded before print-helpers.js.
      console.error('❌ [printBill] PrintService unavailable — Bill not sent.');
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:failed', { error: 'PrintService not loaded', ts: Date.now() }); } catch (_) {}
      }
      if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      global._printBillInProgress = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateBillData(orderData, resolvedSettings, computedTotals)
  //  Phase 20B: Data-extraction helper.
  //
  //  Converts already-resolved settings + computed totals (from the
  //  generateBill() preamble) into the canonical billData shape
  //  expected by TemplateRenderer / Classic Template.
  //
  //  This function is PURE DATA — no formatting, no separators, no
  //  layout logic. All layout decisions belong to the template.
  //
  //  @param {object} orderData       — raw order object
  //  @param {object} settings        — resolved settings from BCM/backend:
  //    { restaurantName, address, phone, gstNumber, fssaiNumber,
  //      footerMsg, showGST, showPhone, showFssai, showFooter,
  //      gstRate, taxInclusive, invoicePrefix, datetimeFormat,
  //      showStaff }
  //  @param {object} totals          — pre-computed billing totals:
  //    { baseSubtotal, modifierTotalAmt, gstAmt, grandTotal, roundDiff }
  //  @param {object} sequenceInfo    — invoice sequence resolution:
  //    { invoiceNum, printLabel, staffName, formattedDate, formattedTime }
  //  @returns {object}               — canonical billData
  // ═══════════════════════════════════════════════════════════════════
  function generateBillData(orderData, settings, totals, sequenceInfo) {
    var items = (Array.isArray(orderData.items) ? orderData.items : []).map(function (item) {
      return {
        name:      (item.name || item.item_name || '').trim(),
        qty:       item.qty || item.quantity || 1,
        price:     parseFloat(item.price || 0),
        size:      item.size || '',
        modifiers: Array.isArray(item.modifiers)
          ? item.modifiers.map(function (m) {
              return { name: m.name || '', price: parseFloat(m.price || 0) };
            })
          : [],
      };
    });

    var hasPrices = items.some(function (i) { return (i.price || 0) > 0; });

    return {
      identity: {
        restaurantName: settings.restaurantName || 'RESTAURANT',
        address:        settings.address        || '',
        phone:          settings.phone          || '',
        gstNumber:      settings.gstNumber      || '',
        fssaiNumber:    settings.fssaiNumber    || '',
        footerMsg:      settings.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F',
        invoicePrefix:  settings.invoicePrefix  || '',
      },
      meta: {
        date:     sequenceInfo.formattedDate,
        time:     sequenceInfo.formattedTime,
        table:    orderData.table || orderData['table number'] || '-',
        orderId:  orderData.orderId || orderData['order id'] || '-',
        custName: orderData.name || '',
      },
      sequence: {
        invoiceNum:  sequenceInfo.invoiceNum,
        printLabel:  sequenceInfo.printLabel,
        staffName:   sequenceInfo.staffName || '',
      },
      visibility: {
        showGST:    settings.showGST    !== false,
        showPhone:  settings.showPhone  !== false,
        showFssai:  !!settings.showFssai,
        showFooter: settings.showFooter !== false,
        showStaff:  !!settings.showStaff,
      },
      totals: {
        baseSubtotal:  totals.baseSubtotal   || 0,
        modifierTotal: totals.modifierTotalAmt || 0,
        gstAmt:        totals.gstAmt         || 0,
        discountAmt:   totals.discountAmt    || 0,   // [PERMANENT FIX]
        grandTotal:    totals.grandTotal     || 0,
        roundDiff:     totals.roundDiff      || 0,
        gstRate:       settings.gstRate      || 0,
        hasPrices:     hasPrices,
        // [CHARGES FIX v4] generateBillData — totals → orderData → window.currentOrder fallback
        chargesTotal:  (totals.chargesTotal > 0) ? totals.chargesTotal
                         : (orderData.chargesTotal || 0),
        chargesList:   (Array.isArray(totals.chargesList) && totals.chargesList.length > 0)
                         ? totals.chargesList
                         : (Array.isArray(orderData.chargesList) && orderData.chargesList.length > 0
                             ? orderData.chargesList
                             : (typeof window !== 'undefined' && window.currentOrder && Array.isArray(window.currentOrder.chargesList) && window.currentOrder.chargesList.length > 0
                                 ? window.currentOrder.chargesList.slice() : [])),
      },
      items:   items,
      payment: { method: orderData.payment || 'Cash' },
      _raw:           orderData,
      _normalizedAt:  Date.now(),
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateBill(orderData, _btn) — async: fetch settings, build bill
  // ═══════════════════════════════════════════════════════════════════
  async function generateBill(orderData, _btn) {
    try {
      // 1. Fetch billSettings — backend first, BillingConfigManager overlay
      var token = (typeof getAuthToken === 'function') ? getAuthToken() : ((typeof getToken === 'function') ? getToken() : '');
      var bs = {};
      var _backendLoaded = false;
      try {
        var settingsRes = await fetch(_getBackendUrl() + '/api/settings', {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        if (settingsRes.ok) {
          var settingsData = await settingsRes.json();
          bs = settingsData.billSettings || {};
          _backendLoaded = true;
          console.log('[PRINT RUNTIME] generateBill() — loaded from /api/settings');
        }
      } catch (_) { /* non-fatal */ }

      // [PRINT RUNTIME] Phase 7B.BILLING.2 — BillingConfigManager is FINAL authority.
      // BCM always wins for ALL billing fields — backend is only used for
      // restaurant name / address / identity fields not stored in BCM.
      // CRITICAL FIX (Phase 7B.BILLING.8): gstRate and taxInclusive must ALWAYS
      // come from BillingConfigManager, never from backend override.
      // Previously the backend merge could silently zero-out gstRate or flip
      // taxInclusive to false, causing GST to disappear from printed bills.
      if (typeof BillingConfigManager !== 'undefined') {
        var _local = BillingConfigManager.getPrintSettings();
        var _bcmRaw = BillingConfigManager.get();
        console.log('[GST STORAGE] generateBill() — BCM gstRate:', _local.gstRate, '| taxInclusive:', _local.taxInclusive, '| gstEnabled:', _bcmRaw.gstEnabled);
        if (!_backendLoaded) {
          bs = _local;
          console.log('[PRINT RUNTIME] generateBill() — backend unavailable, using BillingConfigManager entirely');
        } else {
          // BCM is authoritative for ALL billing fields.
          // Backend only fills in restaurantName / location if BCM doesn't have them.
          bs = Object.assign({}, bs, {
            // GST — BCM is ALWAYS authoritative, no backend override allowed
            gstNumber    : _local.gstNumber    || bs.gstNumber    || '',
            gstRate      : _local.gstRate,                          // BCM ONLY — never backend
            taxInclusive : _local.taxInclusive,                     // BCM ONLY — never backend
            showGST      : _local.showGST      !== false,           // BCM ONLY
            // Restaurant identity — BCM ALWAYS wins (fixes "royal cafe" bug)
            restaurantName : _local.restaurantName || bs.restaurantName || '',
            location       : _local.location       || bs.location       || '',
            // Identity — BCM first, backend as fallback
            fssai        : _local.fssai        || bs.fssai        || '',
            phone        : _local.phone        || bs.phone        || '',
            invoiceHeader: _local.invoiceHeader || bs.invoiceHeader || '',
            showFssai    : _local.showFssai    !== false,
            showPhone    : _local.showPhone    !== false,
            // Footer — BCM first
            footerMsg    : _local.showFooter !== false ? (_local.footerMsg || bs.footerMsg || 'Thank you! Visit Again 🙏') : '',
            showFooter   : _local.showFooter   !== false,
            // Logo — BCM
            logoUrl      : _local.logoUrl      || '',
            showLogo     : _local.showLogo     === true,
          });
          console.log('[PRINT RUNTIME] generateBill() — BCM is authoritative. gstRate:', bs.gstRate, '| taxInclusive:', bs.taxInclusive);
        }
      } else {
        console.warn('[PRINT RUNTIME] generateBill() — BillingConfigManager NOT loaded! GST will use backend values only.');
      }

      // 2. Destructure settings
      var restaurantName = bs.restaurantName || 'Restaurant';
      var address        = bs.location       || '';
      var phone          = bs.phone          || '';
      var gstNumber      = bs.gstNumber      || '';
      var fssaiNumber    = bs.fssai          || '';
      var gstRate        = parseFloat(bs.gstRate) || 0;
      var taxInclusive   = bs.taxInclusive   === true;
      var logoUrl        = bs.logoUrl        || '';
      var invoicePrefix  = bs.invoicePrefix  || '';
      var footerMsg      = bs.footerMsg      || 'Thank you! Visit Again 🙏';
      var datetimeFormat = bs.datetimeFormat || 'DD/MM/YYYY hh:mm A';
      var showLogo  = bs.showLogo  !== undefined ? !!bs.showLogo  : false;
      var showGST   = bs.showGST   !== undefined ? !!bs.showGST   : true;
      var showFssai = bs.showFssai !== undefined ? !!bs.showFssai : true;
      var showStaff = bs.showStaff !== undefined ? !!bs.showStaff : false;
      // Phase 7B.BILLING.5 — restored show flags
      var showPhone  = bs.showPhone  !== undefined ? !!bs.showPhone  : true;
      var showFooter = bs.showFooter !== undefined ? !!bs.showFooter : true;

      // 3. Compute totals — [PRINT USING CANONICAL SNAPSHOT] preferred path
      // Preferred: use pre-computed separated billing fields from window.currentOrder
      // (set by _renderSummary() in counter.js — single authoritative billing source).
      // Fallback: derive from raw total only when canonical fields genuinely absent
      // (e.g. reprint from saved order, dashboard-initiated print, legacy callers).
      var baseSubtotal, modifierTotalAmt, gstAmt, grandTotal, roundDiff, discountAmt;

      if (typeof orderData.baseSubtotal === 'number' && orderData.baseSubtotal >= 0
          && typeof orderData.grandTotal === 'number') {
        // [PRINT USING CANONICAL SNAPSHOT] — all fields read from authoritative snapshot
        baseSubtotal     = orderData.baseSubtotal;
        modifierTotalAmt = typeof orderData.modifierTotal === 'number' ? orderData.modifierTotal : 0;
        gstAmt           = typeof orderData.taxTotal      === 'number' ? orderData.taxTotal      : 0;
        discountAmt      = typeof orderData.discountAmt   === 'number' ? orderData.discountAmt   : 0;  // [PERMANENT FIX]
        grandTotal       = orderData.grandTotal;
        roundDiff        = typeof orderData.roundOffDiff  === 'number' ? orderData.roundOffDiff  : 0;
        console.log('[PRINT USING CANONICAL SNAPSHOT] generateBill() — reading authoritative snapshot.');
        console.log('[DISCOUNT SNAPSHOT] generateBill() — discountAmt:', discountAmt, '| from orderData.discountAmt:', orderData.discountAmt);

        // [PHASE 25.14 SAFETY NET] print-helpers.js — last resort before template render.
        // Agar orderData.discountAmt 0 hai lekin _discountState active hai (counter page),
        // toh rescue karo. Yeh specifically order-lifecycle-engine se aane wale orderForBill
        // mein discountAmt drop hone ka guard hai.
        if (discountAmt === 0 &&
            typeof window !== 'undefined' &&
            typeof window._discountState !== 'undefined' &&
            window._discountState.value > 0 &&
            baseSubtotal > 0) {
          var _phDsType  = window._discountState.type  || 'percent';
          var _phDsValue = window._discountState.value || 0;
          discountAmt = (_phDsType === 'percent')
            ? Math.round(baseSubtotal * _phDsValue / 100 * 100) / 100
            : Math.min(_phDsValue, baseSubtotal);
          console.warn('[PHASE 25.14 SAFETY NET] print-helpers generateBill() — discountAmt rescued:',
            discountAmt, '| type:', _phDsType, '| value:', _phDsValue,
            '| baseSubtotal:', baseSubtotal);
        }
      } else {
        // Fallback: legacy / reprint callers that don't carry separated fields
        // [NO PRINT RECALCULATION] for counter-initiated prints — this path should
        // not be reached when called from _printFinalBill() with window.currentOrder.
        console.warn('[BILLING SNAPSHOT] generateBill() — canonical fields missing, using fallback derivation. orderId:', orderData.orderId);
        modifierTotalAmt = 0;
        discountAmt      = 0;  // [PERMANENT FIX] — zero in fallback path
        roundDiff        = 0;
        var subtotalRaw  = parseFloat(
          orderData._precomputedTotal !== undefined ? orderData._precomputedTotal : orderData.total
        ) || 0;

        if (taxInclusive && gstRate > 0) {
          gstAmt       = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
          baseSubtotal = parseFloat((subtotalRaw - gstAmt).toFixed(2));
          grandTotal   = subtotalRaw;
        } else if (!taxInclusive && gstRate > 0) {
          baseSubtotal = subtotalRaw;
          gstAmt       = parseFloat(((baseSubtotal * gstRate) / 100).toFixed(2));
          grandTotal   = parseFloat((baseSubtotal + gstAmt).toFixed(2));
        } else {
          baseSubtotal = subtotalRaw;
          gstAmt       = 0;
          grandTotal   = subtotalRaw;
        }
      }

      // Legacy var alias for downstream receipt-builder compat
      var subtotal = baseSubtotal;

      console.log('[BASE SUBTOTAL]', baseSubtotal, '| [MODIFIER TOTAL]', modifierTotalAmt,
        '| [TAX TOTAL]', gstAmt, '| [ROUND OFF]', roundDiff, '| [GRAND TOTAL]', grandTotal);
      console.log('[GST STORAGE] generateBill() FINAL — gstRate:', gstRate, '% | taxInclusive:', taxInclusive, '| showGST:', showGST, '| baseSubtotal:', baseSubtotal);

      // 4. Invoice number — Phase 7H.3: resolve from InvoiceLifecycleManager
      //  Priority: orderData.invoiceNumber > ILM lookup > legacy prefix fallback
      var rawOrderId = orderData.orderId || '-';
      var invoiceNum = '';
      var printLabel = orderData.printLabel || '';

      if (orderData.invoiceNumber) {
        invoiceNum = orderData.invoiceNumber;
        if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
          try { printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
        }
        console.log('[PRINT SEQUENCE] generateBill() — invoiceNum from ctx:', invoiceNum, 'printLabel:', printLabel);
      } else if (rawOrderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          var _ilmBillInv = InvoiceLifecycleManager.getInvoiceNumber(rawOrderId);
          if (_ilmBillInv) {
            invoiceNum = _ilmBillInv;
            if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_ilmBillInv);
            console.log('[PRINT SEQUENCE] generateBill() — invoiceNum from ILM:', invoiceNum, 'printLabel:', printLabel);
          }
        } catch (_) {}
      }
      // Legacy fallback
      // CRITICAL: if rawOrderId already IS a formatted bill number (e.g. "BILL-2025-26-0001"
      // set by counter.js _printFinalBill), do NOT prepend invoicePrefix again.
      if (!invoiceNum) {
        var _alreadyFormatted = invoicePrefix && rawOrderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
        invoiceNum = (invoicePrefix && !_alreadyFormatted) ? invoicePrefix + '-' + rawOrderId : rawOrderId;
        console.log('[PRINT SEQUENCE] generateBill() — invoiceNum from legacy fallback:', invoiceNum, '| alreadyFormatted:', _alreadyFormatted);
      }






      // 5. Date / time
      var now = new Date();
      var pad = function(n) { return String(n).padStart(2, '0'); };
      var monthShort = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][now.getMonth()];
      var dd = pad(now.getDate()), mm = pad(now.getMonth() + 1), yyyy = now.getFullYear();
      var HH = pad(now.getHours()), MI = pad(now.getMinutes());
      var h12 = now.getHours() % 12 || 12, ampm = now.getHours() < 12 ? 'AM' : 'PM';
      var hh = pad(h12);
      var formattedDateTime = datetimeFormat
        .replace('DD', dd).replace('MM', mm).replace('YYYY', yyyy)
        .replace('MMM', monthShort)
        .replace('HH', HH).replace('mm', MI)
        .replace('hh', hh).replace('A', ampm);

      // 6. Staff
      var staffName = '';
      if (showStaff) {
        try {
          var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
          if (u && (u.email || u.userId)) staffName = u.userId || u.email || '';
        } catch (_) {}
      }

      // 7. Item rows (hasPrices used by legacy fallback)
      var hasPrices = orderData.items.some(function(i) { return i.price > 0; });

      // ── Phase 16: Derive W from WidthProfiles registry (bill role) ──────────
      var _p16BillProfileId2 = (typeof PrinterConfig !== 'undefined' &&
                                typeof PrinterConfig.getBillWidthProfile === 'function')
        ? PrinterConfig.getBillWidthProfile()
        : 'w80';
      var _p16BillProfile2 = null;
      if (typeof WidthProfiles !== 'undefined' && typeof WidthProfiles.getById === 'function') {
        _p16BillProfile2 = WidthProfiles.getById(_p16BillProfileId2) ||
                           WidthProfiles.getDefault() ||
                           null;
      }
      var _widthProfile20B = _p16BillProfile2 || { id: 'w80', charWidth: 40 };
      var W = _widthProfile20B.charWidth;
      console.log('[generateBill] Phase 16 — billWidthProfile:', _p16BillProfileId2,
        '| charWidth (W):', W,
        '| source:', _p16BillProfile2 ? _p16BillProfile2.id : 'fallback-literal');
      console.log('[BILL WIDTH] profile:', _p16BillProfileId2 || 'w80-fallback');
      console.log('[BILL WIDTH] charWidth:', W);
      // ── End Phase 16 width resolution ───────────────────────────────────────

      // ══════════════════════════════════════════════════════════════════════
      //  8. Phase 20B — Template Engine primary path + legacy fallback
      //
      //  PRIMARY:  generateBillData() → TemplateRenderer.render() → Classic
      //  FALLBACK: original inline receipt-builder (legacy path, preserved)
      //
      //  Fallback triggers when:
      //    • TemplateRenderer not loaded
      //    • TemplateRegistry / ClassicTemplate not loaded
      //    • render() throws an exception
      //    • render() returns empty or a PRINT ERROR receipt
      //
      //  DO NOT remove the legacy path. Migration must be reversible.
      // ══════════════════════════════════════════════════════════════════════

      var lines = '';
      var _templateUsed20B = false;

      // ── STEP 1: Attempt template-engine path ─────────────────────────────
      try {
        var _trAvailable = (typeof TemplateRenderer !== 'undefined' &&
                            typeof TemplateRenderer.render === 'function');
        var _registryAvailable = (typeof TemplateRegistry !== 'undefined' ||
                                  typeof window._TF_TEMPLATE_classic !== 'undefined');

        if (_trAvailable && _registryAvailable) {

          // Build canonical billData from resolved settings + totals
          var _billSettings20B = {
            restaurantName: restaurantName,
            address:        address,
            phone:          phone,
            gstNumber:      gstNumber,
            fssaiNumber:    fssaiNumber,
            footerMsg:      footerMsg,
            showGST:        showGST,
            showPhone:      showPhone,
            showFssai:      showFssai,
            showFooter:     showFooter,
            showStaff:      showStaff,
            gstRate:        gstRate,
            taxInclusive:   taxInclusive,
            invoicePrefix:  invoicePrefix,
            datetimeFormat: datetimeFormat,
          };
          console.log('[CHARGES DEBUG] orderData.chargesList:', JSON.stringify(orderData.chargesList), '| orderData.chargesTotal:', orderData.chargesTotal, '| window.currentOrder.chargesList:', (typeof window !== 'undefined' && window.currentOrder) ? JSON.stringify(window.currentOrder.chargesList) : 'n/a');
          var _billTotals20B = {
            baseSubtotal:    baseSubtotal,
            modifierTotalAmt: modifierTotalAmt,
            gstAmt:          gstAmt,
            discountAmt:     discountAmt,   // [PERMANENT FIX]
            grandTotal:      grandTotal,
            roundDiff:       roundDiff,
            // [CHARGES FIX v4] — orderData → window.currentOrder fallback
            chargesTotal:    (typeof orderData.chargesTotal === 'number' && orderData.chargesTotal > 0)
                               ? orderData.chargesTotal
                               : (typeof _computeTakeawayChargesTotal === 'function' ? _computeTakeawayChargesTotal() : 0),
            chargesList:     (Array.isArray(orderData.chargesList) && orderData.chargesList.length > 0)
                               ? orderData.chargesList
                               : (typeof window !== 'undefined' && window.currentOrder && Array.isArray(window.currentOrder.chargesList) && window.currentOrder.chargesList.length > 0
                                   ? window.currentOrder.chargesList.slice() : [])
          };
          var _billSequence20B = {
            invoiceNum:    invoiceNum,
            printLabel:    printLabel,
            staffName:     staffName,
            formattedDate: formattedDateTime.split(' ')[0],
            formattedTime: formattedDateTime.split(' ').slice(1).join(' ') || '',
          };

          var _billData20B = generateBillData(orderData, _billSettings20B, _billTotals20B, _billSequence20B);

          // Resolve active template id from BillingConfigManager (Phase 21.1 fix)
          // billTemplate is stored in BillingConfigManager.get().billTemplate.
          // PrinterConfig.getTemplateId() does not exist — reading from BCM directly.
          var _activeTemplateId20B = 'classic';
          try {
            if (typeof BillingConfigManager !== 'undefined' &&
                typeof BillingConfigManager.get === 'function') {
              _activeTemplateId20B = BillingConfigManager.get().billTemplate || 'classic';
            }
          } catch (_) {}

          var _rendered20B = TemplateRenderer.render(_billData20B, _widthProfile20B, _activeTemplateId20B);

          if (_rendered20B && _rendered20B.trim() && _rendered20B.indexOf('PRINT ERROR') === -1) {
            lines = _rendered20B;
            _templateUsed20B = true;
            console.log('[TEMPLATE MIGRATION] Using Template:', _activeTemplateId20B,
              '| charWidth:', W, '| output chars:', lines.length);
          } else {
            console.warn('[TEMPLATE MIGRATION] Render returned empty or error — falling back to legacy path.');
          }

        } else {
          console.warn('[TEMPLATE MIGRATION] TemplateRenderer or template globals not available — using legacy fallback.');
        }
      } catch (_tmErr20B) {
        console.error('[TEMPLATE MIGRATION] TemplateRenderer threw — using legacy fallback. Error:',
          _tmErr20B && _tmErr20B.message ? _tmErr20B.message : String(_tmErr20B));
      }

      // ── STEP 2: Legacy fallback (Phase 20B — DO NOT REMOVE) ──────────────
      //  This is the original inline receipt-builder from generateBill().
      //  Reached ONLY when the template engine path above did not produce output.
      if (!_templateUsed20B) {
        console.warn('[TEMPLATE MIGRATION] Fallback Used — building receipt with legacy inline path.');

        var border = '='.repeat(W);
        var dashes = '-'.repeat(W);

        var centre = function(str) {
          str = String(str || '');
          if (str.length >= W) return str.substring(0, W);
          var p = Math.floor((W - str.length) / 2);
          return ' '.repeat(p) + str;
        };
        var lr = function(left, right) {
          left  = String(left  || '');
          right = String(right || '');
          var total = left.length + right.length;
          if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
          return left + ' '.repeat(W - total) + right;
        };

        var halfGST = gstRate / 2;
        // 7M.MODIFIER.PRINT.1: render modifier child lines under parent item
        var itemLines = orderData.items.map(function(item) {
          var sizeTag = item.size ? ' (' + item.size + ')' : '';
          var name    = item.name + sizeTag;
          var qtyStr  = item.qty + 'x';
          var mods    = Array.isArray(item.modifiers) ? item.modifiers : [];

          var parentLine;
          if (hasPrices) {
            var lineTotal = (item.price * item.qty).toFixed(2);
            parentLine = lr('  ' + qtyStr + ' ' + name, 'Rs.' + lineTotal);
          } else {
            parentLine = '  ' + qtyStr + ' ' + name;
          }

          if (mods.length === 0) return parentLine;

          var modLines = mods.map(function(m) {
            var modLabel = '    + ' + (m.name || '');
            if (hasPrices && parseFloat(m.price) > 0) {
              return lr(modLabel, 'Rs.' + parseFloat(m.price).toFixed(2));
            }
            return modLabel;
          });

          return [parentLine].concat(modLines).join('\n');
        }).join('\n');

        lines = [
          '',
          border,
          centre(restaurantName),
          address   ? centre(address)                    : null,
          (showPhone && phone)       ? centre('Tel: ' + phone)          : null,
          (showGST && gstNumber)     ? centre('GSTIN: ' + gstNumber)    : null,
          (showFssai && fssaiNumber) ? centre('FSSAI: ' + fssaiNumber)  : null,
          border,
          centre('** TAX INVOICE **'),
          dashes,
          lr('Invoice : ' + invoiceNum, formattedDateTime.split(' ')[0]),
          lr('Time    : ' + (formattedDateTime.split(' ').slice(1).join(' ') || '—'), 'Table: ' + (orderData.table || '-')),
          (rawOrderId && rawOrderId !== '-' && rawOrderId !== invoiceNum)
            ? lr('Order ID: ' + rawOrderId, '')
            : null,
          (function() {
            if (!printLabel) return null;
            if (printLabel === 'PRINT #1') return centre('Print: PRINT #1');
            var _rpLabel = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
            if (_rpLabel.indexOf('REPRINT') === -1) _rpLabel = 'REPRINT ' + printLabel;
            return dashes + '\n' + centre('*** ' + _rpLabel + ' ***') + '\n' + dashes;
          }()),
          orderData.name ? lr('Customer: ' + orderData.name, '') : null,
          (showStaff && staffName) ? lr('Staff   : ' + staffName, '') : null,
          dashes,
          hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
          itemLines,
          dashes,
          lr('  Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
          (modifierTotalAmt > 0)
            ? lr('  Modifiers', 'Rs.' + modifierTotalAmt.toFixed(2))
            : null,
          (showGST && gstRate > 0 && gstAmt > 0)
            ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
              lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
            : null,
          (roundDiff && roundDiff !== 0)
            ? lr('  Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
            : null,
          // [CHARGES FIX] — har charge ka naam aur amount bill pe alag line pe dikhao
          (function() {
            var _bChargesList  = Array.isArray(orderData.chargesList)  ? orderData.chargesList  : [];
            var _bChargesTotal = typeof orderData.chargesTotal === 'number' ? orderData.chargesTotal : 0;
            if (_bChargesTotal <= 0 || _bChargesList.length === 0) return null;
            return _bChargesList.map(function(c) {
              var _cName = c.label || c.name || 'Charge';
              var _cAmt  = typeof c.amount === 'number' ? c.amount : 0;
              return lr('  ' + _cName, '+Rs.' + _cAmt.toFixed(2));
            }).join('\n');
          }()),
          border,
          lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
          border,
          lr('  Payment', orderData.payment || 'Cash'),
          '',
          showFooter ? centre(footerMsg) : null,
          '',
          '',
        ].filter(function(l) { return l !== null; }).join('\n');
      }

      if (_templateUsed20B) {
        console.log('[TEMPLATE MIGRATION] Render Success — template engine active, legacy path bypassed.');
      }

      // 9. Guards
      if (!_getPrintEnabled()) { console.log('🚫 [generateBill] PRINT_ENABLED=OFF'); return; }
      console.log('📄 [generateBill] PRINT CONTENT:\n' + lines);
      if (!lines || lines.trim() === '') {
        _toast('⚠ Bill content is empty — check order data', 'error');
        if (_btn) { _btn.disabled = false; _btn.textContent = '🧾 Bill'; }
        return;
      }

      console.log('✅ [generateBill] Sending to print agent. showLogo:', showLogo, 'logoUrl set:', !!logoUrl);
      console.log('[PRINT BRANDING] showPhone:', showPhone, 'showFooter:', showFooter, 'showFssai:', showFssai, 'showGST:', showGST);

      // [PRINT RENDER] Phase 7B.BILLING.7 — emit print:rendered (content built, about to send)
      if (typeof eventBus !== 'undefined') {
        try {
          eventBus.emit('print:rendered', {
            billNumber:    orderData.orderId || orderData.billNumber || '-',
            contentLength: lines.length,
            showLogo:      showLogo,
            showGST:       showGST,
            gstRate:       gstRate,
            taxMode:       taxInclusive ? 'inclusive' : 'exclusive',
            ts:            Date.now(),
          });
        } catch (_) {}
      }
      console.log('[PRINT RENDER] print:rendered emitted — lines:', lines.split('\n').length, 'showGST:', showGST, 'showLogo:', showLogo);

      printBill(lines, _btn, showLogo ? logoUrl : '');

    } catch (err) {
      console.error('[generateBill] error:', err);
      throw err;
    }
  }

  // ─── Expose on window ─────────────────────────────────────────────────────
  global.generateKOTText    = generateKOTText;
  global.generateKOT        = generateKOT;
  global.printKOT           = printKOT;
  global.sendToPrinterKOT   = sendToPrinterKOT;
  global.sendKOTToPrint     = sendKOTToPrint;
  global.generateThermalBill = generateThermalBill;
  global.printBill          = printBill;
  global.generateBill       = generateBill;
  global.generateBillData   = generateBillData;   // Phase 20B: data extractor

  // [BILLING CLEANUP] Phase 7B.BILLING.1:
  // Save shared references under _ph* names BEFORE dashboard.js loads.
  // dashboard.js stubs delegate to these so clobbering window.generateBill /
  // window.printBill with stubs does not lose the real implementation.
  global._phGenerateBill = generateBill;
  global._phPrintBill    = printBill;
  console.log('[BILLING RUNTIME] [PRINT CONFIG] print-helpers.js shared generateBill + printBill saved as window._phGenerateBill / window._phPrintBill (Phase 7B.BILLING.1 cleanup).');

  // ── Phase 7B.BILLING.3 + 7B.BILLING.4: Live print config sync ───────────────
  // generateBill() already calls BillingConfigManager.getPrintSettings() on
  // every invocation so no cached state needs invalidating.
  // Phase 7B.BILLING.4 extends this with granular billing:print_runtime_updated
  // and billing:gst_runtime_updated listeners for explicit runtime logging and
  // future extension hooks (e.g. invalidating a print queue, offline job refresh).
  (function _wirePrintConfigSync() {
    function _hook() {
      if (typeof global.eventBus === 'undefined') return;
      // Prevent duplicate registration
      if (global._printHelpersBillingHooked) return;
      global._printHelpersBillingHooked = true;

      // Phase 7B.BILLING.3 — legacy config_updated (emitted by older BCM versions)
      global.eventBus.on('billing:config_updated', function (envelope) {
        var cfg = (envelope && envelope.data) || (envelope && envelope.config) || {};
        console.log('[PRINT CONFIG] billing:config_updated received — print runtime will use new config on next build. GST:', cfg.gstPercent, '%, mode:', cfg.taxMode);
        // generateBill() reads BCM fresh on every call — no invalidation needed.
      });

      global.eventBus.on('billing:gst_updated', function (envelope) {
        var cfg = (envelope && envelope.data) || {};
        console.log('[PRINT CONFIG] billing:gst_updated — new GST rate for print:', cfg.gstPercent + '%');
      });

      // Phase 7B.BILLING.4 — granular runtime events (emitted by BillingModule.save())
      global.eventBus.on('billing:gst_runtime_updated', function (payload) {
        if (!payload) return;
        console.log('[PRINT LIVE UPDATE] billing:gst_runtime_updated received in print-helpers — GST:', payload.gstPercent + '%, mode:', payload.taxMode, '| Next generateBill() will use new rate automatically.');
        // No manual cache to bust — generateBill() calls BillingConfigManager.getPrintSettings() fresh.
      });

      global.eventBus.on('billing:print_runtime_updated', function (payload) {
        if (!payload) return;
        console.log('[PRINT LIVE UPDATE] billing:print_runtime_updated received — prefix:', payload.invoicePrefix, 'showGST:', payload.showGST, 'showPhone:', payload.showPhone, 'footer updated:', !!payload.invoiceFooter);
        // If there is a pending offline queue job, it will pick up fresh config on retry.
        // Offline queue retry is Phase 7G.5 — stubs exist in thermal-print-runtime.js.
      });

      global.eventBus.on('billing:invoice_runtime_updated', function (payload) {
        if (!payload) return;
        console.log('[INVOICE LIVE UPDATE] billing:invoice_runtime_updated received — prefix:', payload.invoicePrefix, '/ KOT prefix:', payload.kotPrefix, '/ start:', payload.invoiceStart);
        // generateKOTText() reads order.orderId directly — KOT prefix is in BCM.
        // Next bill/KOT build will use the new prefix via BillingConfigManager.
      });

      global.eventBus.on('billing:runtime_connected', function (payload) {
        console.log('[RUNTIME CONNECTED] print-helpers connected to billing runtime (Phase 7B.BILLING.4).', payload && payload.config ? 'GST: ' + payload.config.gstPercent + '%' : '');
      });

      console.log('[PRINT CONFIG] print-helpers billing runtime listeners registered (Phase 7B.BILLING.3 + 7B.BILLING.4).');
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _hook);
    } else {
      setTimeout(_hook, 0);  // defer so eventBus is guaranteed loaded
    }
  })();
  // ── End Phase 7B.BILLING.3 + 7B.BILLING.4 ───────────────────────────────────

  console.log('[print-helpers] ✅ Phase 20B loaded — Template Engine primary path active. generateBillData() + TemplateRenderer.render() wired into generateBill(). Legacy inline path preserved as fallback. USE_NATIVE_PRINTING=' + (typeof USE_NATIVE_PRINTING !== 'undefined' ? USE_NATIVE_PRINTING : false));

}(window));