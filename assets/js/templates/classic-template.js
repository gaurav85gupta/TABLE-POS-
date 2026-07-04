// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/classic-template.js
//  TableFlow Native POS Printing — Phase 19: Template Engine
//
//  TEMPLATE: classic
//  ─────────────────────────────────────────────────────────────────────────
//  The Classic Thermal layout.
//  Mirrors the output of generateThermalBill() exactly — zero visual change.
//  This is the REFERENCE template. All other templates diff against this one.
//
//  LAYOUT ANATOMY
//  ─────────────────────────────────────────────────────────────────────────
//  ═══════════════════  ← border (=)
//   RESTAURANT NAME
//   Address
//   Phone
//   GSTIN
//  ═══════════════════
//   ** TAX INVOICE **
//  ───────────────────  ← dashes (-)
//  Invoice:     Date:
//  Time:       Table:
//  ───────────────────
//  ITEM           AMT
//  ...................  ← thin (..)
//  2x Item A    Rs.80
//  ───────────────────
//  Subtotal    Rs.100
//  CGST         Rs.2.5
//  SGST         Rs.2.5
//  ═══════════════════
//  TOTAL       Rs.105
//  ═══════════════════
//  Payment:      CASH
//
//  Thank you! Visit Again
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ generateThermalBill() in print-helpers.js — untouched
//  ✘ printBill() / printKOT() — untouched
//  ✘ Any printer transport or queue logic
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_classic) {
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var ClassicTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'classic',
    name:        'Classic Thermal',
    description: 'Standard thermal receipt layout. Matches the current bill format exactly. Default for all printers.',
    phase:       '19',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:       false,   // Plain-text only — no logo in thermal text
    supportsColors:     false,
    supportsHTML:       false,
    thermalFriendly:    true,
    minCharWidth:       28,      // Will not render below 28 chars
    maxCharWidth:       80,      // Tested up to 80 chars (112mm)

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  Converts structured billData (from generateBillData()) into a formatted
    //  plain-text receipt string using the Classic layout.
    //
    //  @param {object} billData      — structured bill data (see TemplateRenderer)
    //  @param {object} widthProfile  — from WidthProfiles.getById() shape:
    //                                  { id, charWidth, ... }
    //  @returns {string}             — formatted receipt text ready for printing
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 40;   // 80mm fallback

      // ── Layout primitives ──────────────────────────────────────────────────
      var border = '='.repeat(W);
      var dashes = '-'.repeat(W);

      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var spaces = Math.floor((W - str.length) / 2);
        return ' '.repeat(spaces) + str;
      };

      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var total = left.length + right.length;
        if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(W - total) + right;
      };

      // Word-aware text wrap — returns array of lines
      var wrapText = function (str, maxLen) {
        str = String(str || '').trim();
        if (!maxLen || maxLen < 1) maxLen = 20;
        if (str.length <= maxLen) return [str];
        var lines = [];
        while (str.length > maxLen) {
          var breakAt = str.lastIndexOf(' ', maxLen);
          if (breakAt <= 0) breakAt = maxLen;
          lines.push(str.substring(0, breakAt).replace(/\s+$/, ''));
          str = str.substring(breakAt).replace(/^\s+/, '');
        }
        if (str.length > 0) lines.push(str);
        return lines;
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity    = billData.identity    || {};
      var meta        = billData.meta        || {};
      var visibility  = billData.visibility  || {};
      var totals      = billData.totals      || {};
      var items       = billData.items       || [];
      var payment     = billData.payment     || {};
      var sequence    = billData.sequence    || {};

      // Identity fields
      var restaurantName = identity.restaurantName || 'RESTAURANT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F';

      // Meta fields
      var date       = meta.date  || '';
      var time       = meta.time  || '';
      var table      = (meta.table === 'Takeaway' || !meta.table) ? 'Dine In' : meta.table;
      var orderId    = meta.orderId    || '-';
      var custName   = meta.custName   || '';
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';

      // Visibility flags
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // Totals
      var baseSubtotal     = totals.baseSubtotal     || 0;
      var modifierTotal    = totals.modifierTotal    || 0;
      // [PHASE 25.2] read discountAmt so Classic renders the discount line like Modern/Compact
      var discountAmt      = totals.discountAmt      || 0;
      var gstAmt           = totals.gstAmt           || 0;
      var grandTotal       = totals.grandTotal       || 0;
      var roundDiff        = totals.roundDiff        || 0;
      var gstRate          = totals.gstRate          || 0;
      var hasPrices        = totals.hasPrices        !== false;
      var chargesTotal     = totals.chargesTotal     || 0;   // [CHARGES FIX]
      var chargesList      = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // ── Item lines ─────────────────────────────────────────────────────────
      var AMT_W_CLS = 10; // "Rs.XXXXX" right column width
      var NAME_W_CLS = W - 4 - AMT_W_CLS - 1; // "  Nx " = 4+len(qty) approx; use W-15

      var itemLines = items.map(function (item) {
        var sizeTag = item.size ? ' (' + item.size + ')' : '';
        var name = ((item.name || item.item_name || '').trim()) + sizeTag;
        var qty  = item.qty  || 1;
        var mods = Array.isArray(item.modifiers) ? item.modifiers : [];
        var qtyPrefix = '  ' + qty + 'x ';
        var nameMaxW  = Math.max(10, W - qtyPrefix.length - AMT_W_CLS - 1);

        var lines = [];
        if (hasPrices && item.price > 0) {
          var nameWords = wrapText(name, nameMaxW);
          // First line: qty + name[0] + amount
          lines.push(lr(qtyPrefix + nameWords[0], 'Rs.' + (item.price * qty).toFixed(2)));
          // Continuation lines indented, no amount
          for (var wi = 1; wi < nameWords.length; wi++) {
            lines.push(' '.repeat(qtyPrefix.length) + nameWords[wi]);
          }
        } else {
          var nameWordsFree = wrapText(name, W - qtyPrefix.length);
          lines.push(qtyPrefix + nameWordsFree[0]);
          for (var wj = 1; wj < nameWordsFree.length; wj++) {
            lines.push(' '.repeat(qtyPrefix.length) + nameWordsFree[wj]);
          }
        }

        if (mods.length === 0) return lines.join('\n');

        var modLines = mods.map(function (m) {
          var modLabel = '    + ' + (m.name || '');
          if (hasPrices && parseFloat(m.price) > 0) {
            return lr(modLabel, 'Rs.' + parseFloat(m.price).toFixed(2));
          }
          return modLabel;
        });

        return lines.concat(modLines).join('\n');
      }).join('\n');

      // ── GST lines ──────────────────────────────────────────────────────────
      var halfGST  = gstRate / 2;
      var gstLines = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
          lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
        : null;

      var modifierLine = (modifierTotal > 0)
        ? lr('  Modifiers', 'Rs.' + modifierTotal.toFixed(2))
        : null;

      // [CHARGES FIX] — per-charge lines
      var chargeLines = [];
      if (chargesList.length > 0) {
        chargesList.forEach(function (c) {
          var chLabel = '  ' + (c.label || c.name || 'Charge');
          var chAmt;
          if (c.chargeType === 'percent') {
            chAmt = Math.round(baseSubtotal * Math.min(c.value, 100) / 100 * 100) / 100;
            chLabel += ' (' + c.value + '%)';
          } else {
            chAmt = c.amount || 0;
          }
          chargeLines.push(lr(chLabel, '+Rs.' + chAmt.toFixed(2)));
        });
      } else if (chargesTotal > 0) {
        chargeLines.push(lr('  Charges', '+Rs.' + chargesTotal.toFixed(2)));
      }

      // [PHASE 25.2] discount line — same pattern as Modern/Compact templates
      var discountLine = (discountAmt > 0)
        ? lr('  Discount', '-Rs.' + discountAmt.toFixed(2))
        : null;

      var roundOffLine = (roundDiff && roundDiff !== 0)
        ? lr('  Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
        : null;

      // ── Reprint label ──────────────────────────────────────────────────────
      var reprintBlock = (function () {
        if (!printLabel) return null;
        if (printLabel === 'PRINT #1') return centre('Print: PRINT #1');
        var _rp = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
        if (_rp.indexOf('REPRINT') === -1) _rp = 'REPRINT ' + printLabel;
        return dashes + '\n' + centre('*** ' + _rp + ' ***') + '\n' + dashes;
      }());

      // ── Assemble receipt ───────────────────────────────────────────────────
      return [
        '',
        border,
        centre(restaurantName),
        address                      ? centre(address)                : null,
        (showPhone && phone)         ? centre('Tel: ' + phone)        : null,
        (showGST && gstNumber)       ? centre('GSTIN: ' + gstNumber)  : null,
        (showFssai && fssaiNumber)   ? centre('FSSAI: ' + fssaiNumber): null,
        border,
        centre('** TAX INVOICE **'),
        dashes,
        lr('Invoice : ' + invoiceNum, ''),
        lr('Date    : ' + date,       'Table: ' + table),
        lr('Time    : ' + time,       ''),
        (orderId && orderId !== '-' && orderId !== invoiceNum)
          ? lr('Order ID: ' + orderId, '')
          : null,
        reprintBlock,
        custName ? lr('Customer: ' + custName, '') : null,
        (sequence.staffName) ? lr('Staff   : ' + sequence.staffName, '') : null,
        dashes,
        hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
        itemLines,
        dashes,
        lr('  Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
        modifierLine,
        chargeLines.length > 0 ? chargeLines.join('\n') : null,
        discountLine,
        gstLines,
        roundOffLine,
        border,
        lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
        border,
        lr('  Payment', payment.method || 'Cash'),
        '',
        showFooter ? centre(footerMsg) : null,
        '',
        '',
      ].filter(function (l) { return l !== null; }).join('\n');
    },

  };

  // ─── Register ─────────────────────────────────────────────────────────────
  global._TF_TEMPLATE_classic = ClassicTemplate;

  // Auto-register with TemplateRegistry if already loaded
  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(ClassicTemplate);
  }

  console.log('[ClassicTemplate] ✅ Phase 19 loaded — id: classic');

}(window));