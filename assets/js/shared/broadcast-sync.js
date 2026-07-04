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
    return (typeof BILL_PRINTER !== 'undefined' && BILL_PRINTER) ? BILL_PRINTER : undefined;
  }

  function _getKitchenPrinter() {
    return (typeof KITCHEN_PRINTER !== 'undefined' && KITCHEN_PRINTER) ? KITCHEN_PRINTER : undefined;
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
  //  generateKOTText(order) — 80mm thermal KOT, plain-text, 32-char
  // ═══════════════════════════════════════════════════════════════════
  function generateKOTText(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateKOTText] Invalid order:', order);
      return '';
    }

    var W      = 32;
    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);

    var orderId = order['order id'] || order['order_id'] || order.orderId || '-';
    var table   = order['table number'] || order.table || '-';
    var timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    var parsedItems = [];
    if (Array.isArray(order.orderItems) && order.orderItems.length) {
      parsedItems = order.orderItems.map(function(i) {
        return {
          quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
          name: (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.items) && order.items.length) {
      parsedItems = order.items.map(function(i) {
        return {
          quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
          name: (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.food) && order.food.length) {
      // KOTRuntime (Phase 7G.3): food is an array of enriched item objects
      parsedItems = order.food.map(function(i) {
        if (typeof i === 'object' && i !== null) {
          return {
            quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
            name: (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
          };
        }
        var s = String(i).trim();
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim() };
        return { quantity: 1, name: s };
      }).filter(function(i) { return i.name; });
    } else {
      // Legacy: food as comma-separated string e.g. '1x Paneer Tikka, 2x Chai'
      var rawFood = typeof order.food === 'string' ? order.food : '';
      parsedItems = rawFood.split(',').map(function(s) { return s.trim(); }).filter(Boolean).map(function(s) {
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim() };
        return { quantity: 1, name: s };
      });
    }

    var itemLines = parsedItems.map(function(item) { return item.quantity + 'x ' + item.name; }).join('\n');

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

    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content }),
    })
    .then(function(res) { return res.json(); })
    .then(function() {
      console.log('✅ [printKOT] KOT sent for order', orderId);
      if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_SUCCESS', { job: 'KOT', orderId: orderId });
      if (_btn) {
        _btn.textContent = '✅ KOT Sent!';
        setTimeout(function() { if (_btn && !_btn.disabled) _btn.textContent = '🍳 KOT'; }, 4000);
      }
    })
    .catch(function(err) {
      console.error('❌ [printKOT] Print Agent error:', err);
      if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + err.message, orderId: orderId });
      if (orderId) global._kotPrintedOrderIds.delete(orderId);
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
    })
    .finally(function() {
      global._kotPrintInProgress = false;
    });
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

    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: plainContent }),
    })
    .then(function(res) { return res.json(); })
    .then(function() { console.log('✅ KOT sent to printer'); })
    .catch(function(err) { console.error('❌ KOT Print error', err); })
    .finally(function() {
      setTimeout(function() { global._kotPrintInProgress = false; }, 2000);
    });
  }

  // Legacy alias
  function sendKOTToPrint(order) {
    var content = generateKOTText(order);
    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content }),
    })
    .then(function(res) { return res.json(); })
    .then(function() { console.log('KOT sent to printer'); })
    .catch(function(err) { console.error('Print error', err); });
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

    var W      = 40;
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

    // ── Accurate subtotal / GST calculation ────────────────────────────────
    var subtotal, gstAmt, grandTotal;
    var subtotalRaw = hasPrices
      ? items.reduce(function(s, i) { return s + ((i.price || 0) * (i.qty || 1)); }, 0)
      : totalRaw;

    if (taxInclusive && gstRate > 0) {
      gstAmt     = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
      subtotal   = parseFloat((subtotalRaw - gstAmt).toFixed(2));
      grandTotal = subtotalRaw;
    } else {
      subtotal   = subtotalRaw;
      gstAmt     = parseFloat(((subtotal * gstRate) / 100).toFixed(2));
      grandTotal = parseFloat((subtotal + gstAmt).toFixed(2));
    }

    // Round-off via BCM if available
    if (typeof BillingConfigManager !== 'undefined' && typeof BillingConfigManager.applyRoundOff === 'function') {
      grandTotal = BillingConfigManager.applyRoundOff(grandTotal);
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
    var itemLines = items.map(function(item) {
      var name = (item.name || item.item_name || '').trim();
      var qty  = item.qty || item.quantity || 1;
      if (hasPrices && item.price > 0) {
        return lr('  ' + qty + 'x ' + name, 'Rs.' + (item.price * qty).toFixed(0));
      }
      return '  ' + qty + 'x ' + name;
    }).join('\n');

    // ── Build receipt ──────────────────────────────────────────────────────
    var gstLines = (showGST && gstRate > 0 && gstAmt > 0)
      ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
        lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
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
      // Phase 7H.3.A — Order ID + reprint visual
      (orderId && orderId !== '-' && orderId !== invoiceNum)
        ? lr('Order ID: ' + orderId, '')
        : null,
      (printLabel && printLabel !== 'PRINT #1')
        ? (dashes + '\n' + centre('*** ' + printLabel.replace('PRINT ', 'REPRINT ') + ' ***') + '\n' + dashes)
        : (printLabel === 'PRINT #1' ? centre('Print  : PRINT #1') : null),
      custName ? lr('Name   : ' + custName, '') : null,
      dashes,
      hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
      thin,
      itemLines,
      dashes,
      lr('  Subtotal', 'Rs.' + subtotal.toFixed(2)),
      gstLines,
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

    fetch('http://localhost:5001/print/bill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: billContent,
        logoUrl: logoUrl || undefined,
        printerName: _printerName,
      }),
    })
    .then(function(res) { return res.json(); })
    .then(function() {
      console.log('✅ [printBill] Bill sent successfully.');
      // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:completed
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:completed', { printerName: _printerName || 'default', ts: Date.now() }); } catch (_) {}
      }
      console.log('[PRINT ENGINE] print:completed emitted');
      if (_triggerBtn) {
        _triggerBtn.textContent = '✅ Printed!';
        setTimeout(function() {
          _triggerBtn.disabled    = false;
          _triggerBtn.textContent = '🧾 Bill';
        }, 3000);
      }
    })
    .catch(function(err) {
      console.error('❌ [printBill] Print Agent error:', err);
      // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:failed
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:failed', { error: err.message, ts: Date.now() }); } catch (_) {}
      }
      console.log('[PRINT ENGINE] print:failed emitted —', err.message);
      if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
    })
    .finally(function() {
      global._printBillInProgress = false;
    });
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

      // 3. Compute totals
      var subtotalRaw = parseFloat(
        orderData._precomputedTotal !== undefined ? orderData._precomputedTotal : orderData.total
      ) || 0;

      // IMPORTANT: gstRate here is a PERCENTAGE value (e.g. 2 means 2%), NOT a fraction.
      // Formula: inclusive → gstAmt = subtotal * rate / (100 + rate)
      //          exclusive → gstAmt = subtotal * rate / 100
      console.log('[GST STORAGE] generateBill() FINAL — gstRate:', gstRate, '% | taxInclusive:', taxInclusive, '| showGST:', showGST, '| subtotalRaw:', subtotalRaw);

      var subtotal, gstAmt, grandTotal;
      if (taxInclusive && gstRate > 0) {
        gstAmt     = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
        subtotal   = parseFloat((subtotalRaw - gstAmt).toFixed(2));
        grandTotal = subtotalRaw;
      } else if (!taxInclusive && gstRate > 0) {
        subtotal   = subtotalRaw;
        gstAmt     = parseFloat(((subtotal * gstRate) / 100).toFixed(2));
        grandTotal = parseFloat((subtotal + gstAmt).toFixed(2));
      } else {
        // GST disabled or rate = 0
        subtotal   = subtotalRaw;
        gstAmt     = 0;
        grandTotal = subtotalRaw;
      }

      console.log('[GST STORAGE] generateBill() COMPUTED — subtotal:', subtotal, '| gstAmt:', gstAmt, '| grandTotal:', grandTotal, '| will show GST row:', (showGST && gstRate > 0 && gstAmt > 0));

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

      // 7. Item rows
      var hasPrices = orderData.items.some(function(i) { return i.price > 0; });
      var W      = 40;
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
      var itemLines = orderData.items.map(function(item) {
        var sizeTag = item.size ? ' (' + item.size + ')' : '';
        var name    = item.name + sizeTag;
        var qtyStr  = item.qty + 'x';
        if (hasPrices) {
          var lineTotal = (item.price * item.qty).toFixed(2);
          return lr('  ' + qtyStr + ' ' + name, 'Rs.' + lineTotal);
        }
        return '  ' + qtyStr + ' ' + name;
      }).join('\n');

      // 8. Build receipt
      var lines = [
        '',
        border,
        centre(restaurantName),
        address   ? centre(address)                    : null,
        (showPhone && phone)     ? centre('Tel: ' + phone)            : null,
        (showGST && gstNumber)   ? centre('GSTIN: ' + gstNumber)  : null,
        (showFssai && fssaiNumber) ? centre('FSSAI: ' + fssaiNumber) : null,
        border,
        centre('** TAX INVOICE **'),
        dashes,
        lr('Invoice : ' + invoiceNum, formattedDateTime.split(' ')[0]),
        lr('Time    : ' + (formattedDateTime.split(' ').slice(1).join(' ') || '—'), 'Table: ' + (orderData.table || '-')),
        // Phase 7H.3.A — Order ID + reprint visual
        (rawOrderId && rawOrderId !== '-' && rawOrderId !== invoiceNum)
          ? lr('Order ID: ' + rawOrderId, '')
          : null,
        (printLabel && printLabel !== 'PRINT #1')
          ? (dashes + '\n' + centre('*** ' + printLabel.replace('PRINT', 'REPRINT') + ' ***') + '\n' + dashes)
          : (printLabel === 'PRINT #1' ? centre('Print: PRINT #1') : null),
        orderData.name ? lr('Customer: ' + orderData.name, '') : null,
        (showStaff && staffName) ? lr('Staff   : ' + staffName, '') : null,
        dashes,
        hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
        itemLines,
        dashes,
        lr('  Subtotal', 'Rs.' + subtotal.toFixed(2)),
        (showGST && gstRate > 0 && gstAmt > 0)
          ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
            lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
          : null,
        border,
        lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
        border,
        lr('  Payment', orderData.payment || 'Cash'),
        '',
        showFooter ? centre(footerMsg) : null,
        '',
        '',
      ].filter(function(l) { return l !== null; }).join('\n');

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

  console.log('[print-helpers] ✅ Shared print helpers loaded (KOT + Bill). Phase 7B.BILLING.7: generateThermalBill() reads BillingConfigManager, printBill() emits print:started/completed/failed, generateBill() emits print:rendered.');

}(window));