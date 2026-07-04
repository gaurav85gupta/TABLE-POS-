// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/modern-template.js
//  TableFlow Native POS Printing — Phase 22.1: Modern Template Parity Fix
//
//  TEMPLATE: modern
//  ─────────────────────────────────────────────────────────────────────────
//  Modern Thermal layout.
//  Clean, structured receipt with clear visual hierarchy.
//  Suitable for restaurants, cafes, cloud kitchens, and contemporary QSRs.
//
//  DIFFERENCES FROM CLASSIC (Phase 22)
//  ─────────────────────────────────────────────────────────────────────────
//  • Header: restaurant name UPPERCASE + centered; GSTIN below name
//  • No "** TAX INVOICE **" label — title implied by layout
//  • Invoice meta block: label-aligned rows (Invoice / Date / Time / Table)
//  • Customer block: separated with its own dashes section
//  • Items: 3-column header (Qty | Item | Amount) with column alignment
//  • Modifier lines indented under parent item, prefixed with "+"
//  • Discount line support (labeled "Discount")
//  • GST: labeled "CGST" / "SGST" without percentage in label (shown in value)
//  • Total section: double-border above + below "GRAND TOTAL" (all caps)
//  • Payment: "Payment : METHOD" on its own line inside border block
//  • Footer: centered inside double border
//
//  LAYOUT ANATOMY (80mm / 40 chars)
//  ─────────────────────────────────────────────────────────────────────────
//  ════════════════════════════════════════
//        RESTAURANT NAME
//        GSTIN: XXXXXXXX
//  ════════════════════════════════════════
//  Invoice : BILL-2025-001
//  Date    : 03/06/2026
//  Time    : 08:45 PM
//  Table   : T1
//  ────────────────────────────────────────
//  Customer : Rahul
//  ────────────────────────────────────────
//  Qty  Item                       Amount
//  2x   Paneer Tikka               Rs.480
//       + Extra Cheese               Rs.40
//  1x   Butter Naan                 Rs.60
//  ────────────────────────────────────────
//  Subtotal                        Rs.620
//  CGST (2.5%)                     Rs.15.50
//  SGST (2.5%)                     Rs.15.50
//  Discount                        -Rs.50
//  ────────────────────────────────────────
//  ════════════════════════════════════════
//  GRAND TOTAL                     Rs.651
//  ════════════════════════════════════════
//  Payment : Cash
//  ════════════════════════════════════════
//        Thank You For Visiting
//  ════════════════════════════════════════
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ classic-template.js — untouched
//  ✘ template-registry.js — untouched
//  ✘ template-renderer.js — untouched
//  ✘ print-service.js — untouched
//  ✘ Any printer transport or queue logic
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_modern && global._TF_TEMPLATE_modern._phase === '22.1') {
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var ModernTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'modern',
    name:        'Modern Thermal',
    description: 'Clean structured layout with label-aligned invoice details and a bold GRAND TOTAL block. Ideal for restaurants, cafes, and cloud kitchens.',
    phase:       '22.1',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:       false,
    supportsColors:     false,
    supportsHTML:       false,
    thermalFriendly:    true,
    minCharWidth:       28,
    maxCharWidth:       80,

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  @param {object} billData      — structured bill data
    //  @param {object} widthProfile  — { id, charWidth, ... }
    //  @returns {string}             — formatted receipt text
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 40;   // 80mm fallback

      // ── Layout primitives ──────────────────────────────────────────────────
      var border = '='.repeat(W);
      var dashes = '-'.repeat(W);

      // Center a string within W
      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var spaces = Math.floor((W - str.length) / 2);
        return ' '.repeat(spaces) + str;
      };

      // Left + Right aligned on same line, padded to W chars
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

      // Label row: "Label   : Value" — label padded to fixed width for alignment
      // labelW controls the label column width (auto-fit to W)
      var LABEL_W = W <= 32 ? 7 : 8;
      var labelVal = function (label, value) {
        var pad = (label + '        ').substring(0, LABEL_W);
        return pad + ': ' + (value || '-');
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity    = billData.identity    || {};
      var meta        = billData.meta        || {};
      var visibility  = billData.visibility  || {};
      var totals      = billData.totals      || {};
      var items       = billData.items       || [];
      var payment     = billData.payment     || {};
      var sequence    = billData.sequence    || {};

      // Identity
      var restaurantName = identity.restaurantName || 'RESTAURANT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank You For Visiting';

      // Meta
      var date       = meta.date     || '';
      var time       = meta.time     || '';
      var table      = (meta.table === 'Takeaway' || !meta.table) ? 'Dine In' : meta.table;
      var orderId    = meta.orderId  || '-';
      var custName   = meta.custName || '';
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';
      var staffName  = sequence.staffName  || '';

      // Visibility
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // Totals
      var baseSubtotal  = totals.baseSubtotal  || 0;
      var modifierTotal = totals.modifierTotal || 0;
      var discountAmt   = totals.discountAmt   || 0;
      var gstAmt        = totals.gstAmt        || 0;
      var grandTotal    = totals.grandTotal    || 0;
      var roundDiff     = totals.roundDiff     || 0;
      var gstRate       = totals.gstRate       || 0;
      var hasPrices     = totals.hasPrices     !== false;
      var chargesTotal  = totals.chargesTotal  || 0;   // [CHARGES FIX]
      var chargesList   = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // ── Item column widths ─────────────────────────────────────────────────
      // Layout: "Qty  Item...          Amount"
      // Qty col: 4 chars ("2x  "), Amount col: dynamic based on W
      var QTY_COL  = 4;                          // "2x  "
      var AMT_COL  = W <= 32 ? 7 : 9;           // "Rs.XXXX" / "Rs.XXXXXX"
      var NAME_COL = W - QTY_COL - AMT_COL - 1; // remaining - 1 gap

      // itemLine — builds a single formatted item row (used for header)
      var itemLine = function (qtyStr, nameStr, amtStr) {
        var name = nameStr.length > NAME_COL
          ? nameStr.substring(0, NAME_COL - 1) + '…'
          : nameStr;
        var namePadded = (name + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
        var qty = (qtyStr + '    ').substring(0, QTY_COL);
        var amt = amtStr || '';
        if (amt.length < AMT_COL) amt = ' '.repeat(AMT_COL - amt.length) + amt;
        return qty + namePadded + ' ' + amt;
      };

      // Column header
      var itemHeader = hasPrices
        ? itemLine('Qty', 'Item', 'Amount')
        : itemLine('Qty', 'Item', '');

      // ── Item lines ─────────────────────────────────────────────────────────
      var itemLines = items.map(function (item) {
        var sizeTag = item.size ? ' (' + item.size + ')' : '';
        var name    = ((item.name || item.item_name || '').trim()) + sizeTag;
        var qty     = item.qty || 1;
        var mods    = Array.isArray(item.modifiers) ? item.modifiers : [];

        var qtyStr = (qty + 'x' + '    ').substring(0, QTY_COL);
        var amtStr = (hasPrices && item.price > 0)
          ? 'Rs.' + (item.price * qty).toFixed(0)
          : '';
        var amtFormatted = amtStr;
        if (amtFormatted.length < AMT_COL) amtFormatted = ' '.repeat(AMT_COL - amtFormatted.length) + amtFormatted;

        // Wrap name across multiple lines
        var nameWords = wrapText(name, NAME_COL);
        var lines = [];

        // First line: qty + name[0] padded + amount
        var firstNamePad = (nameWords[0] + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
        lines.push(qtyStr + firstNamePad + ' ' + amtFormatted);

        // Continuation lines: indented by QTY_COL, no amount
        for (var wi = 1; wi < nameWords.length; wi++) {
          lines.push(' '.repeat(QTY_COL) + nameWords[wi]);
        }

        if (mods.length === 0) return lines.join('\n');

        // Modifier lines — indented under parent
        var modLines = mods.map(function (m) {
          var modName = '+ ' + (m.name || '');
          var modAmt  = (hasPrices && parseFloat(m.price) > 0)
            ? 'Rs.' + parseFloat(m.price).toFixed(0)
            : '';
          var indent  = ' '.repeat(QTY_COL);
          var mName   = modName.length > NAME_COL
            ? modName.substring(0, NAME_COL - 1) + '…'
            : modName;
          var mNamePad = (mName + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
          var mAmt    = modAmt;
          if (mAmt.length < AMT_COL) mAmt = ' '.repeat(AMT_COL - mAmt.length) + mAmt;
          return indent + mNamePad + ' ' + mAmt;
        });

        return lines.concat(modLines).join('\n');
      }).join('\n');

      // ── Totals section ─────────────────────────────────────────────────────
      var halfGST = gstRate / 2;

      var cgstLine = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
        : null;

      var sgstLine = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
        : null;

      var modifierLine = (modifierTotal > 0)
        ? lr('Modifiers', 'Rs.' + modifierTotal.toFixed(2))
        : null;

      // [CHARGES FIX] — per-charge lines
      var chargeLines = [];
      if (chargesList.length > 0) {
        chargesList.forEach(function (c) {
          var chLabel = (c.label || c.name || 'Charge');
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
        chargeLines.push(lr('Charges', '+Rs.' + chargesTotal.toFixed(2)));
      }

      var discountLine = (discountAmt && discountAmt > 0)
        ? lr('Discount', '-Rs.' + discountAmt.toFixed(2))
        : null;

      var roundOffLine = (roundDiff && roundDiff !== 0)
        ? lr('Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
        : null;

      // ── Order ID — shown when distinct from invoiceNum (same rule as Classic) ─
      var showOrderId = (orderId && orderId !== '-' && orderId !== invoiceNum);

      // ── Print / Reprint label ──────────────────────────────────────────────
      //  PRINT #1  → show inline label only (no separator block)
      //  PRINT #2+ → show full reprint block with dashes (same data as Classic)
      var printLabelLine  = null;   // inline label for first print
      var reprintBlock    = null;   // full block for reprints

      if (printLabel) {
        if (printLabel === 'PRINT #1') {
          // First print — show as a quiet inline label (presentation differs from Classic;
          // Classic uses centre(), Modern keeps it in the label-aligned invoice block)
          printLabelLine = labelVal('Print', 'PRINT #1');
        } else {
          // Reprint — normalise label then show as a prominent centred block
          var _rp = printLabel
            .replace(/^PRINT\s+#/i, 'REPRINT #')
            .replace(/^REPRINT\s+#/i, 'REPRINT #');
          if (_rp.indexOf('REPRINT') === -1) _rp = 'REPRINT ' + printLabel;
          reprintBlock = dashes + '\n' + centre('[ ' + _rp + ' ]') + '\n' + dashes;
        }
      }

      // ── Header info lines ──────────────────────────────────────────────────
      // Address + phone: if both present, show address centered then phone centered
      // If W is wide enough (>=40), show them on one line lr()
      var addrLine = address ? centre(address) : null;
      var phoneLine = (showPhone && phone) ? centre('Tel: ' + phone) : null;
      if (address && showPhone && phone && W >= 36) {
        addrLine  = centre(address + '  |  Tel: ' + phone);
        phoneLine = null;
      }

      // ── Customer / Staff block ─────────────────────────────────────────────
      var hasCustBlock = !!(custName || staffName);
      var custLine   = custName  ? labelVal('Customer', custName)  : null;
      var staffLine  = staffName ? labelVal('Staff', staffName)    : null;

      // ── Assemble ───────────────────────────────────────────────────────────
      return [

        // ── RESTAURANT HEADER ─────────────────────────────────────────────
        '',
        border,
        centre(restaurantName.toUpperCase()),
        addrLine,
        phoneLine,
        (showGST && gstNumber)     ? centre('GSTIN: ' + gstNumber)   : null,
        (showFssai && fssaiNumber) ? centre('FSSAI: ' + fssaiNumber) : null,
        border,

        // ── INVOICE DETAILS ───────────────────────────────────────────────
        labelVal('Invoice', invoiceNum),
        labelVal('Date', date),
        labelVal('Time', time),
        labelVal('Table', table),
        showOrderId  ? labelVal('Order ID', orderId)  : null,
        printLabelLine,

        // ── REPRINT ───────────────────────────────────────────────────────
        reprintBlock,

        // ── CUSTOMER / STAFF ─────────────────────────────────────────────
        hasCustBlock ? dashes : null,
        custLine,
        staffLine,

        // ── ITEMS ─────────────────────────────────────────────────────────
        dashes,
        itemHeader,
        dashes,
        itemLines,
        dashes,

        // ── TOTALS ────────────────────────────────────────────────────────
        lr('Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
        modifierLine,
        chargeLines.length > 0 ? chargeLines.join('\n') : null,
        cgstLine,
        sgstLine,
        discountLine,
        roundOffLine,

        // ── GRAND TOTAL ───────────────────────────────────────────────────
        dashes,
        border,
        lr('GRAND TOTAL', 'Rs.' + grandTotal.toFixed(2)),
        border,

        // ── PAYMENT ───────────────────────────────────────────────────────
        labelVal('Payment', (payment.method || 'Cash').toUpperCase()),
        border,

        // ── FOOTER ────────────────────────────────────────────────────────
        showFooter ? centre(footerMsg) : null,
        showFooter ? border : null,
        '',

      ].filter(function (l) { return l !== null; }).join('\n');
    },

  };

  // ─── Register ─────────────────────────────────────────────────────────────
  global._TF_TEMPLATE_modern = ModernTemplate;

  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(ModernTemplate);
  }

  console.log('[ModernTemplate] ✅ Phase 22.1 loaded — id: modern (parity fix: Order ID + Print Label restored)');

}(window));