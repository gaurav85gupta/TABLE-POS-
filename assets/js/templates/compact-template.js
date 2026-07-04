// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/compact-template.js
//  TableFlow Native POS Printing — Phase 23: Compact Template Implementation
//
//  TEMPLATE: compact
//  ─────────────────────────────────────────────────────────────────────────
//  Compact Thermal layout.
//  Designed for maximum paper efficiency — 15–30% shorter than Classic.
//  Ideal for 58mm printers, fast-service counters, high-volume outlets,
//  and any setup where paper cost or print speed matters.
//
//  DESIGN PRINCIPLES
//  ─────────────────────────────────────────────────────────────────────────
//  • Zero leading/trailing blank lines around sections
//  • Single separator line between all sections (no '=' borders mid-receipt)
//  • Header: name + phone on one line when possible; GSTIN/FSSAI on next
//  • Invoice block: Invoice|Date on line 1; Time|Table on line 2 (no label padding)
//  • "TAX INVOICE" header label omitted — receipt type implied
//  • Items: tight format, no column-header line, minimal indentation
//  • GST: single combined line "GST (5%)  Rs.X" — saves 1 line vs Classic CGST+SGST
//  • Totals: no leading spaces — flush left labels
//  • Total row: single '=' border above only; no second '=' below total
//  • Payment: single inline line "Pay: CASH"
//  • Footer: single centred line, no trailing blank line
//
//  PARITY MATRIX (vs Classic — all fields present)
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Restaurant name, address, phone, GSTIN, FSSAI
//  ✅ Invoice number, order ID (when distinct), date, time, table
//  ✅ Customer name, staff name
//  ✅ Print label (PRINT #1 inline) + full reprint block (REPRINT #N)
//  ✅ Item name, qty, size tag, per-unit price, line total
//  ✅ Modifier lines indented under parent item
//  ✅ Subtotal, modifier total, GST (combined), discount, round-off
//  ✅ Grand total
//  ✅ Payment method
//  ✅ Footer message
//
//  LAYOUT ANATOMY (80mm / 40 chars)
//  ─────────────────────────────────────────────────────────────────────────
//  Restaurant Name  Tel:XXXXXXXX
//  GSTIN: XXXXXXXXXXXXX
//  ────────────────────────────────────────
//  #BILL-001  12/06/25  T-3  08:30PM
//  Ord:ORD-456  Cust:Rahul  Staff:Raj
//  ────────────────────────────────────────
//  2x Paneer Tikka           Rs.480
//    + Extra Cheese           Rs.40
//  1x Butter Naan             Rs.60
//  ────────────────────────────────────────
//  Subtotal                  Rs.580
//  GST (5%)                   Rs.29
//  Discount                  -Rs.20
//  ========================================
//  TOTAL                     Rs.589
//  Pay: CASH
//  ────────────────────────────────────────
//    Thank you! Visit Again
//
//  PAPER REDUCTION vs CLASSIC
//  ─────────────────────────────────────────────────────────────────────────
//  Classic fixed skeleton lines : ~17 (header + separators + totals frame)
//  Compact fixed skeleton lines : ~12
//  Saving (no items/GST/mods)   : 5 lines (~18–20%)
//  With typical order (5 items) : ~20–25% shorter
//
//  WIDTH SUPPORT
//  ─────────────────────────────────────────────────────────────────────────
//  58mm  → 32 chars  ✅  (default for compact)
//  76mm  → 36 chars  ✅
//  80mm  → 40 chars  ✅
//  112mm → 56 chars  ✅
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ classic-template.js    — untouched
//  ✘ modern-template.js     — untouched
//  ✘ hotel-template.js      — untouched
//  ✘ template-registry.js   — untouched
//  ✘ template-renderer.js   — untouched
//  ✘ print-service.js       — untouched
//  ✘ Any printer transport or queue logic
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_compact && global._TF_TEMPLATE_compact._phase === '23') {
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var CompactTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'compact',
    name:        'Compact Thermal',
    description: 'Maximum paper efficiency. 15–30% shorter than Classic. Ideal for 58mm printers, fast-service counters, and high-volume outlets.',
    phase:       '23',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:    false,
    supportsColors:  false,
    supportsHTML:    false,
    thermalFriendly: true,
    minCharWidth:    28,
    maxCharWidth:    80,

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  @param {object} billData      — canonical billData (from TemplateRenderer)
    //  @param {object} widthProfile  — { id, charWidth, ... } from WidthProfiles
    //  @returns {string}             — formatted receipt text ready for printing
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 32;   // 58mm default — compact is optimised for narrow printers

      // ── Layout primitives ──────────────────────────────────────────────────
      var dashes = '-'.repeat(W);
      var border = '='.repeat(W);

      // Centre a string within W
      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        return ' '.repeat(Math.floor((W - str.length) / 2)) + str;
      };

      // Left + right aligned on same line, padded to W chars
      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var total = left.length + right.length;
        if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(W - total) + right;
      };

      // Truncate a string to maxLen chars, appending '…' if cut
      var trunc = function (str, maxLen) {
        str = String(str || '');
        if (str.length <= maxLen) return str;
        return str.substring(0, maxLen - 1) + '\u2026';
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
      var identity   = billData.identity   || {};
      var meta       = billData.meta       || {};
      var visibility = billData.visibility || {};
      var totals     = billData.totals     || {};
      var items      = billData.items      || [];
      var payment    = billData.payment    || {};
      var sequence   = billData.sequence   || {};

      // Identity
      var restaurantName = identity.restaurantName || 'RESTAURANT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank you! Visit Again';

      // Meta
      var date       = meta.date     || '';
      var time       = meta.time     || '';
      var table      = meta.table    || '-';
      var orderId    = meta.orderId  || '-';
      var custName   = meta.custName || '';

      // Sequence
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

      // ── HEADER BLOCK ───────────────────────────────────────────────────────
      // Strategy: pack as much onto each line as width allows.
      //
      // Line 1: "RestaurantName  Tel:XXXX" when both fit; else name only.
      // Line 2: Address (if present and didn't fit on line 1).
      // Line 3: GSTIN (conditional).
      // Line 4: FSSAI (conditional).
      //
      // Rule: no borders wrapping the header — just a single dashes below it.

      var nameStr  = restaurantName;
      var phoneStr = (showPhone && phone) ? 'Tel:' + phone : '';

      // Try to fit name + phone on one line (separated by two spaces)
      var headerLine1, headerLine2;
      if (phoneStr && (nameStr.length + 2 + phoneStr.length) <= W) {
        headerLine1 = lr(nameStr, phoneStr);
        headerLine2 = address ? centre(address) : null;
      } else {
        headerLine1 = centre(nameStr);
        // If phone didn't fit alongside name, show address + phone together if possible
        if (phoneStr && address) {
          var addrPhone = address + '  ' + phoneStr;
          headerLine2 = addrPhone.length <= W
            ? centre(addrPhone)
            : centre(address);
          // Phone on its own line only if address+phone didn't fit
          if (addrPhone.length > W) {
            headerLine2 = centre(address);
          }
        } else if (phoneStr) {
          headerLine2 = centre(phoneStr);
        } else if (address) {
          headerLine2 = centre(address);
        } else {
          headerLine2 = null;
        }
      }

      // ── INVOICE / META BLOCK ───────────────────────────────────────────────
      // Compact packs invoice info densely:
      //
      //   Line 1: "#INV-001  12/06/25  T-3  08:30PM"
      //           (invoice# + date + table + time — all on one row)
      //           Falls back to two lines if width is tight (W < 36).
      //
      //   Line 2 (optional): "Ord:ORD-456  Cust:Rahul  Staff:Raj"
      //                       shown only when any of those fields is present
      //                       and orderId differs from invoiceNum.
      //
      // This entire block replaces the 3 classic lines:
      //   lr('Invoice : ' + invoiceNum, date)
      //   lr('Time    : ' + time, 'Table: ' + table)
      //   (orderId line)
      // ... saving 1–2 lines.

      var showOrderId = (orderId && orderId !== '-' && orderId !== invoiceNum);

      // Build meta line 1
      // Format: "#INVOICE  DD/MM/YY  T-X  HH:MMAM"
      // Time shortened: remove space before AM/PM if possible (saves 1 char)
      var shortTime = time.replace(/\s*(AM|PM)/i, function (m, p) { return p.toUpperCase(); });
      var metaL1;
      if (W >= 36) {
        // Wide enough: all 4 tokens on one line
        var metaFull = '#' + invoiceNum + '  ' + date + '  T:' + table + '  ' + shortTime;
        metaL1 = metaFull.length <= W
          ? metaFull
          : lr('#' + invoiceNum, date + '  T:' + table);
      } else {
        // Narrow (58mm / 32 chars): two dedicated lines
        metaL1 = lr('#' + invoiceNum, date);
      }

      // Meta line 2 (narrow only) — time + table
      var metaL2_narrow = (W < 36)
        ? lr(shortTime, 'T:' + table)
        : null;

      // Order ID: always on its own full line (never truncated).
      // Cust + Staff: shared line if they fit; else separate lines.
      // OLD: all 3 packed onto one line → Order ID got cut by Cust name.
      // NEW: Order ID = dedicated line, Cust/Staff = separate line(s).

      var detailLineOrd = showOrderId ? ('Ord: ' + orderId) : null;

      var detailLine = null;
      if (custName || staffName) {
        var custPart  = custName  ? 'Cust:' + custName  : '';
        var staffPart = staffName ? 'Staff:' + staffName : '';
        var combined  = [custPart, staffPart].filter(Boolean).join('  ');
        if (combined.length <= W) {
          detailLine = combined;
        } else {
          detailLine = [custPart, staffPart].filter(Boolean).join('\n');
        }
      }

      // ── PRINT LABEL / REPRINT BLOCK ────────────────────────────────────────
      // PRINT #1  → quiet inline label on detail line suffix (no extra line cost)
      // REPRINT # → one separator + centred label + separator  (2-line block)
      var printLabelInline = null;   // Appended to detail line
      var reprintBlock     = null;   // Full block for reprints

      if (printLabel) {
        if (printLabel === 'PRINT #1') {
          // Show as minimal inline suffix — no extra line
          printLabelInline = '[P#1]';
        } else {
          // Normalise to REPRINT #N
          var _rp = printLabel
            .replace(/^PRINT\s+#/i, 'REPRINT #')
            .replace(/^REPRINT\s+#/i, 'REPRINT #');
          if (_rp.indexOf('REPRINT') === -1) _rp = 'REPRINT ' + printLabel;
          reprintBlock = centre('* ' + _rp + ' *');
        }
      }

      // Append print label inline to detailLine (or create detail line if absent)
      if (printLabelInline) {
        if (detailLine) {
          var withLabel = detailLine + '  ' + printLabelInline;
          detailLine = withLabel.length <= W ? withLabel : detailLine;
        } else {
          detailLine = printLabelInline;
        }
      }

      // ── ITEM LINES ─────────────────────────────────────────────────────────
      // Format:  "2x Item Name          Rs.480"
      //   Qty col : "Nx " (3 chars + space)
      //   Amt col : "Rs.XXXX" right-aligned (6–9 chars depending on W)
      //   Name col: remainder
      //
      // Modifiers indented 2 spaces, prefixed "+ "
      //   "  + Extra Cheese       Rs.40"

      var AMT_COL  = W <= 32 ? 7 : (W <= 40 ? 8 : 10);
      var QTY_COL  = 3;   // "2x " — fixed
      var NAME_COL = W - QTY_COL - 1 - AMT_COL;  // -1 for gap before amount

      var fmtAmt = function (n) {
        var s = 'Rs.' + n.toFixed(0);
        return s.length < AMT_COL
          ? ' '.repeat(AMT_COL - s.length) + s
          : s;
      };

      var itemLines = items.map(function (item) {
        var sizeTag = item.size ? '(' + item.size + ')' : '';
        var rawName = ((item.name || item.item_name || '').trim());
        var name    = sizeTag ? rawName + ' ' + sizeTag : rawName;
        var qty     = item.qty || 1;
        var mods    = Array.isArray(item.modifiers) ? item.modifiers : [];

        // Qty prefix: "2x "
        var qtyStr  = qty + 'x ';

        // Wrap item name instead of truncating
        var nameWords = wrapText(name, NAME_COL);

        var lines = [];
        if (hasPrices && item.price > 0) {
          // First line: qty + name[0] padded + amount
          var firstNamePad = (nameWords[0] + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
          lines.push(qtyStr + firstNamePad + ' ' + fmtAmt(item.price * qty));
          // Continuation lines: indented, no amount
          for (var wi = 1; wi < nameWords.length; wi++) {
            lines.push(' '.repeat(QTY_COL) + nameWords[wi]);
          }
        } else {
          lines.push(qtyStr + nameWords[0]);
          for (var wj = 1; wj < nameWords.length; wj++) {
            lines.push(' '.repeat(QTY_COL) + nameWords[wj]);
          }
        }

        if (mods.length === 0) return lines.join('\n');

        // Modifier lines: "  + ModName         Rs.XX"
        var MOD_AMT_COL  = AMT_COL;
        var MOD_NAME_COL = W - 4 - 1 - MOD_AMT_COL; // "  + " = 4 chars

        var modLines = mods.map(function (m) {
          var mName    = (m.name || '').trim();
          var mNameDisp = trunc(mName, MOD_NAME_COL);
          var mNamePad  = (mNameDisp + ' '.repeat(MOD_NAME_COL)).substring(0, MOD_NAME_COL);

          if (hasPrices && parseFloat(m.price) > 0) {
            return '  + ' + mNamePad + ' ' + fmtAmt(parseFloat(m.price));
          }
          return '  + ' + mName;
        });

        return lines.concat(modLines).join('\n');
      }).join('\n');

      // ── TOTALS LINES ───────────────────────────────────────────────────────
      // Single GST line (saves 1 line vs Classic's CGST + SGST).
      // Discount line support (parity with Modern).
      // No leading spaces on label — flush left.

      var gstLine = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('GST (' + gstRate.toFixed(1) + '%)', 'Rs.' + gstAmt.toFixed(2))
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

      // ── ASSEMBLE ───────────────────────────────────────────────────────────
      return [

        // ── RESTAURANT HEADER ───────────────────────────────────────────────
        headerLine1,
        headerLine2,
        (showGST && gstNumber)     ? centre('GST:' + gstNumber)   : null,
        (showFssai && fssaiNumber) ? centre('FSSAI:' + fssaiNumber) : null,
        dashes,

        // ── INVOICE META ────────────────────────────────────────────────────
        metaL1,
        metaL2_narrow,
        detailLineOrd,
        detailLine,
        reprintBlock,
        dashes,

        // ── ITEMS ───────────────────────────────────────────────────────────
        itemLines,
        dashes,

        // ── TOTALS ──────────────────────────────────────────────────────────
        lr('Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
        modifierLine,
        chargeLines.length > 0 ? chargeLines.join('\n') : null,
        gstLine,
        discountLine,
        roundOffLine,
        border,

        // ── GRAND TOTAL ─────────────────────────────────────────────────────
        lr('TOTAL', 'Rs.' + grandTotal.toFixed(2)),

        // ── PAYMENT ─────────────────────────────────────────────────────────
        'Pay: ' + (payment.method || 'Cash').toUpperCase(),

        // ── FOOTER ──────────────────────────────────────────────────────────
        showFooter ? dashes : null,
        showFooter ? centre(footerMsg) : null,

      ].filter(function (l) { return l !== null; }).join('\n');
    },

  };

  // ─── Register ─────────────────────────────────────────────────────────────
  global._TF_TEMPLATE_compact = CompactTemplate;

  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(CompactTemplate);
  }

  console.log('[CompactTemplate] \u2705 Phase 23 loaded \u2014 id: compact (paper-saving, full parity)');

}(window));