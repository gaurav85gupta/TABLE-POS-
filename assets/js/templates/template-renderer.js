// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/template-renderer.js
//  TableFlow Native POS Printing — Phase 19: Template Engine
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  The bridge between raw bill/order data and the final formatted receipt.
//  Accepts structured billData, resolves a template and a width profile,
//  delegates rendering to the template, and returns the formatted string.
//
//  RESPONSIBILITIES
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Accept billData + templateId + widthProfile and produce a receipt string
//  ✅ Resolve templateId via TemplateRegistry (with classic fallback)
//  ✅ Resolve widthProfile via WidthProfiles (with w80 fallback)
//  ✅ Validate billData shape before passing to template render()
//  ✅ Never crash — all paths produce a string (may be error-informative)
//  ✅ Provide normalizeBillData() to convert raw order → canonical billData
//
//  DATA FLOW
//  ─────────────────────────────────────────────────────────────────────────
//
//  Raw order object (from counter.js / placeOrder / reprint path)
//       │
//       ▼
//  TemplateRenderer.normalizeBillData(order)
//       │  produces structured { identity, meta, totals, items, ... }
//       ▼
//  TemplateRenderer.render(billData, widthProfile, templateId)
//       │  resolves template + profile → delegates to template.render()
//       ▼
//  Formatted receipt string (plain text)
//
//  INTEGRATION PLAN (Phase 20+)
//  ─────────────────────────────────────────────────────────────────────────
//  Phase 20: generateBill() in print-helpers.js will call:
//    var billData = TemplateRenderer.normalizeBillData(order);
//    var text     = TemplateRenderer.render(billData, widthProfile, templateId);
//  Until then: existing generateThermalBill() is UNTOUCHED.
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ generateThermalBill() / generateBill() — untouched
//  ✘ printBill() / printKOT() — untouched
//  ✘ PrinterEngine / PrintService — untouched
//  ✘ BillingConfigManager storage keys — untouched
//  ✘ Any localStorage — untouched
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.TemplateRenderer && global.TemplateRenderer._phase === '19') {
    console.log('[TemplateRenderer] Already loaded (Phase 19) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CANONICAL billData SHAPE
  //  This is the contract every template's render() receives.
  //
  //  {
  //    identity: {
  //      restaurantName: string,
  //      address:        string,
  //      phone:          string,
  //      gstNumber:      string,
  //      fssaiNumber:    string,
  //      footerMsg:      string,
  //    },
  //    meta: {
  //      date:     string,        // "DD/MM/YYYY"
  //      time:     string,        // "HH:MM AM/PM"
  //      table:    string,
  //      orderId:  string,
  //      custName: string,
  //    },
  //    sequence: {
  //      invoiceNum:  string,     // Formatted invoice number
  //      printLabel:  string,     // "PRINT #1" | "REPRINT #2" | ""
  //    },
  //    visibility: {
  //      showGST:    boolean,
  //      showPhone:  boolean,
  //      showFssai:  boolean,
  //      showFooter: boolean,
  //    },
  //    totals: {
  //      baseSubtotal:  number,
  //      modifierTotal: number,
  //      gstAmt:        number,
  //      grandTotal:    number,
  //      roundDiff:     number,
  //      gstRate:       number,   // percent: 5, 12, 18
  //      hasPrices:     boolean,
  //    },
  //    items: [
  //      {
  //        name:      string,
  //        qty:       number,
  //        price:     number,     // per-unit price
  //        modifiers: [{ name, price }]
  //      }
  //    ],
  //    payment: {
  //      method: string,          // "Cash" | "Card" | "UPI" | ...
  //    },
  //    _raw: object,              // Original order object (reference, not copied)
  //    _normalizedAt: number,     // Date.now() at normalization time
  //  }
  // ══════════════════════════════════════════════════════════════════════════

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _pad(n) { return String(n).padStart(2, '0'); }

  function _formatDate(d) {
    return _pad(d.getDate()) + '/' + _pad(d.getMonth() + 1) + '/' + d.getFullYear();
  }

  function _formatTime(d) {
    var h12  = d.getHours() % 12 || 12;
    var ampm = d.getHours() < 12 ? 'AM' : 'PM';
    return _pad(h12) + ':' + _pad(d.getMinutes()) + ' ' + ampm;
  }

  // ── BCM helper (non-crashing) ─────────────────────────────────────────────
  function _bcmGet(key, fallback) {
    try {
      if (global.BillingConfigManager) {
        var ps  = global.BillingConfigManager.getPrintSettings  ? global.BillingConfigManager.getPrintSettings()  : {};
        var cfg = global.BillingConfigManager.get               ? global.BillingConfigManager.get()               : {};
        return ps[key] || cfg[key] || fallback;
      }
    } catch (_) {}
    return fallback;
  }

  // ── WidthProfiles resolver (non-crashing) ─────────────────────────────────
  function _resolveWidthProfile(profileIdOrObject) {
    // Already a profile object
    if (profileIdOrObject && typeof profileIdOrObject === 'object' && profileIdOrObject.charWidth) {
      return profileIdOrObject;
    }

    // String id → look up via WidthProfiles
    if (typeof profileIdOrObject === 'string' && global.WidthProfiles) {
      try {
        var p = global.WidthProfiles.getById(profileIdOrObject);
        if (p) return p;
      } catch (_) {}
    }

    // Fallback: WidthProfiles default
    if (global.WidthProfiles) {
      try {
        var def = global.WidthProfiles.getDefault();
        if (def) return def;
      } catch (_) {}
    }

    // Hard fallback: synthetic 80mm profile
    return { id: 'w80', charWidth: 40 };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  normalizeBillData(order)
  //
  //  Converts a raw order object (as produced by placeOrder / currentOrder /
  //  reprint callers) into the canonical billData shape above.
  //
  //  Mirrors the field-extraction logic in generateThermalBill() exactly —
  //  same fallback chains, same field priorities.
  //  Does NOT mutate the original order.
  //
  //  @param {object} order  — raw order object
  //  @returns {object}      — canonical billData
  // ══════════════════════════════════════════════════════════════════════════
  function normalizeBillData(order) {
    if (!order || typeof order !== 'object') {
      console.error('[TemplateRenderer] normalizeBillData() — invalid order:', order);
      order = {};
    }

    var now = new Date();

    // ── Read BCM settings ────────────────────────────────────────────────────
    var bcmPs  = {};
    var bcmCfg = {};
    try {
      if (global.BillingConfigManager) {
        bcmPs  = global.BillingConfigManager.getPrintSettings ? global.BillingConfigManager.getPrintSettings() : {};
        bcmCfg = global.BillingConfigManager.get             ? global.BillingConfigManager.get()               : {};
      }
    } catch (_) {}

    // ── Identity ─────────────────────────────────────────────────────────────
    var identity = {
      restaurantName: bcmPs.restaurantName || bcmCfg.restaurantName || 'RESTAURANT',
      address:        bcmPs.address        || bcmCfg.location       || '',
      phone:          bcmPs.phone          || bcmCfg.phone          || '',
      gstNumber:      bcmPs.gstNumber      || bcmCfg.gstNumber      || '',
      fssaiNumber:    bcmPs.fssai          || bcmCfg.fssai          || '',
      footerMsg:      bcmPs.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F',
    };

    // ── Visibility ────────────────────────────────────────────────────────────
    var visibility = {
      showGST:    bcmPs.showGST    !== undefined ? !!bcmPs.showGST    : true,
      showPhone:  bcmPs.showPhone  !== undefined ? !!bcmPs.showPhone  : true,
      showFssai:  bcmPs.showFssai  !== undefined ? !!bcmPs.showFssai  : false,
      showFooter: bcmPs.showFooter !== undefined ? !!bcmPs.showFooter : true,
    };

    // ── Items ─────────────────────────────────────────────────────────────────
    var rawItems = Array.isArray(order.items) && order.items.length
      ? order.items
      : Array.isArray(order.orderItems) && order.orderItems.length
        ? order.orderItems.map(function (i) {
            return {
              name:  i.name || i.item_name || '',
              qty:   parseInt(i.qty || i.quantity || 1),
              price: parseFloat(i.price || 0),
            };
          })
        : [];

    var items = rawItems.map(function (item) {
      return {
        name:      (item.name || item.item_name || '').trim(),
        qty:       item.qty || item.quantity || 1,
        price:     parseFloat(item.price || 0),
        modifiers: Array.isArray(item.modifiers)
          ? item.modifiers.map(function (m) {
              return { name: m.name || '', price: parseFloat(m.price || 0) };
            })
          : [],
      };
    });

    var hasPrices = items.some(function (i) { return (i.price || 0) > 0; });

    // ── GST and totals ─────────────────────────────────────────────────────
    var gstRate      = parseFloat(bcmPs.gstRate || bcmCfg.gstPercent || 0) || 0;
    var taxInclusive = bcmPs.taxInclusive === true || bcmCfg.taxMode === 'inclusive';
    var totalRaw     = parseFloat(order.total || order._precomputedTotal || 0);

    var baseSubtotal, modifierTotal, gstAmt, grandTotal, roundDiff;

    if (typeof order.baseSubtotal === 'number' && order.baseSubtotal >= 0
        && typeof order.grandTotal === 'number') {
      // Canonical snapshot path (preferred)
      baseSubtotal  = order.baseSubtotal;
      modifierTotal = typeof order.modifierTotal === 'number' ? order.modifierTotal : 0;
      gstAmt        = typeof order.taxTotal      === 'number' ? order.taxTotal      : 0;
      grandTotal    = order.grandTotal;
      roundDiff     = typeof order.roundOffDiff  === 'number' ? order.roundOffDiff  : 0;
    } else {
      // Legacy derivation path
      modifierTotal = 0;
      roundDiff     = 0;
      var subtotalRaw = hasPrices
        ? items.reduce(function (s, i) { return s + ((i.price || 0) * (i.qty || 1)); }, 0)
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

    // Round-off via BCM if not already pre-computed
    if (!roundDiff && global.BillingConfigManager && typeof global.BillingConfigManager.applyRoundOff === 'function') {
      try {
        var rounded = global.BillingConfigManager.applyRoundOff(grandTotal);
        roundDiff   = parseFloat((rounded - grandTotal).toFixed(2));
        grandTotal  = rounded;
      } catch (_) {}
    }

    // ── Invoice sequence ───────────────────────────────────────────────────
    var orderId    = order.orderId || order['order id'] || '-';
    var invoiceNum = '';
    var printLabel = order.printLabel || '';

    if (order.invoiceNumber) {
      invoiceNum = order.invoiceNumber;
      if (!printLabel && global.InvoiceLifecycleManager) {
        try { printLabel = global.InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
      }
    } else if (orderId && orderId !== '-' && global.InvoiceLifecycleManager) {
      try {
        var _ilmInv = global.InvoiceLifecycleManager.getInvoiceNumber(orderId);
        if (_ilmInv) {
          invoiceNum = _ilmInv;
          if (!printLabel) printLabel = global.InvoiceLifecycleManager.getPrintLabel(_ilmInv);
        }
      } catch (_) {}
    }
    if (!invoiceNum) {
      var invoicePrefix = bcmPs.invoicePrefix || bcmCfg.invoicePrefix || '';
      var alreadyFormatted = invoicePrefix && orderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
      invoiceNum = (invoicePrefix && !alreadyFormatted) ? invoicePrefix + '-' + orderId : orderId;
    }

    // ── Assemble canonical billData ────────────────────────────────────────
    return {
      identity:   identity,
      meta: {
        date:     _formatDate(now),
        time:     _formatTime(now),
        table:    order.table || order['table number'] || '-',
        orderId:  orderId,
        custName: order.name || '',
      },
      sequence: {
        invoiceNum:  invoiceNum,
        printLabel:  printLabel,
      },
      visibility: visibility,
      totals: {
        baseSubtotal:  baseSubtotal  || 0,
        modifierTotal: modifierTotal || 0,
        gstAmt:        gstAmt        || 0,
        discountAmt:   typeof order.discountAmt === 'number' ? order.discountAmt : 0,  // [PERMANENT FIX]
        grandTotal:    grandTotal    || 0,
        roundDiff:     roundDiff     || 0,
        gstRate:       gstRate,
        hasPrices:     hasPrices,
        chargesTotal:  typeof order.chargesTotal === 'number' ? order.chargesTotal : 0,  // [CHARGES FIX]
        chargesList:   Array.isArray(order.chargesList) ? order.chargesList : [],         // [CHARGES FIX]
      },
      items:   items,
      payment: { method: order.payment || 'Cash' },
      _raw:           order,
      _normalizedAt:  Date.now(),
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  render(billData, widthProfileOrId, templateId)
  //
  //  Core rendering function. Resolves template + profile, delegates render.
  //
  //  @param {object}        billData          — canonical billData (from normalizeBillData)
  //  @param {object|string} widthProfileOrId  — WidthProfiles profile object OR profile id string
  //  @param {string}        [templateId]      — template id; defaults to 'classic'
  //  @returns {string}                        — formatted receipt text
  // ══════════════════════════════════════════════════════════════════════════
  function render(billData, widthProfileOrId, templateId) {

    // ── Resolve width profile ────────────────────────────────────────────────
    var widthProfile = _resolveWidthProfile(widthProfileOrId);

    // ── Resolve template ─────────────────────────────────────────────────────
    var template = null;
    if (global.TemplateRegistry) {
      template = global.TemplateRegistry.get(templateId);
    } else {
      // TemplateRegistry not yet loaded — try global template cache
      var fallbackId = templateId || 'classic';
      template = global['_TF_TEMPLATE_' + fallbackId] || global._TF_TEMPLATE_classic || null;
      if (!template) {
        console.error('[TemplateRenderer] render() — TemplateRegistry not loaded and no fallback template found.');
        return _errorReceipt(billData, widthProfile, 'Template system not initialized.');
      }
    }

    if (!template) {
      console.error('[TemplateRenderer] render() — no template resolved for id:', templateId);
      return _errorReceipt(billData, widthProfile, 'Template "' + (templateId || 'classic') + '" not found.');
    }

    // ── Validate billData minimally ──────────────────────────────────────────
    if (!billData || typeof billData !== 'object') {
      console.error('[TemplateRenderer] render() — invalid billData:', billData);
      return _errorReceipt(null, widthProfile, 'Invalid bill data.');
    }

    // ── Delegate to template ─────────────────────────────────────────────────
    var result = '';
    try {
      result = template.render(billData, widthProfile);
    } catch (err) {
      console.error('[TemplateRenderer] render() — template.render() threw:', err, '| template:', template.id);
      return _errorReceipt(billData, widthProfile, 'Template render error: ' + (err.message || String(err)));
    }

    if (typeof result !== 'string') {
      console.error('[TemplateRenderer] render() — template did not return a string:', typeof result);
      return _errorReceipt(billData, widthProfile, 'Template returned non-string output.');
    }

    console.log(
      '[TemplateRenderer] render() complete:',
      'template:', template.id,
      '| width:', widthProfile.id || widthProfile.charWidth,
      '| chars:', result.length
    );

    return result;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  renderFromOrder(order, widthProfileOrId, templateId)
  //
  //  Convenience method: normalizes a raw order then renders it.
  //  Equivalent to:
  //    render(normalizeBillData(order), widthProfile, templateId)
  //
  //  @param {object}        order             — raw order object
  //  @param {object|string} widthProfileOrId  — profile or profile id
  //  @param {string}        [templateId]      — template id; defaults to 'classic'
  //  @returns {string}
  // ══════════════════════════════════════════════════════════════════════════
  function renderFromOrder(order, widthProfileOrId, templateId) {
    var billData = normalizeBillData(order);
    return render(billData, widthProfileOrId, templateId);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL: error receipt
  //  Produces a minimal safe receipt string when something goes wrong.
  //  Never throws — always returns a string.
  // ══════════════════════════════════════════════════════════════════════════
  function _errorReceipt(billData, widthProfile, reason) {
    var W = (widthProfile && widthProfile.charWidth) ? widthProfile.charWidth : 40;
    var lines = [
      '='.repeat(W),
      ' PRINT ERROR',
      '-'.repeat(W),
      reason || 'Unknown error',
      '-'.repeat(W),
      ' Please contact support.',
      '='.repeat(W),
    ];
    // Append order id if available
    if (billData && billData.meta && billData.meta.orderId) {
      lines.splice(3, 0, ' Order: ' + billData.meta.orderId);
    }
    return lines.join('\n');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    var registryStatus = global.TemplateRegistry ? global.TemplateRegistry.status() : null;
    return {
      phase:          '19',
      module:         'template-renderer',
      registryLoaded: !!global.TemplateRegistry,
      widthProfilesLoaded: !!global.WidthProfiles,
      bcmLoaded:      !!global.BillingConfigManager,
      registry:       registryStatus,
    };
  }

  // ── Expose globally ───────────────────────────────────────────────────────
  global.TemplateRenderer = {
    _phase:  '19',
    _module: 'template-renderer',

    normalizeBillData,
    render,
    renderFromOrder,
    status,
  };

  console.log('[TemplateRenderer] ✅ Phase 19 loaded — render() + normalizeBillData() active.');

}(window));