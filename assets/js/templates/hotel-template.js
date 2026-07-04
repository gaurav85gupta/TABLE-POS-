// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/hotel-template.js
//  TableFlow Native POS Printing — Phase 24: Hotel Template
//
//  TEMPLATE: hotel
//  ─────────────────────────────────────────────────────────────────────────
//  Premium Invoice layout for Hotels, Resorts, Banquet Services,
//  Room Service, and Corporate Billing.
//
//  DESIGN PHILOSOPHY
//  ─────────────────────────────────────────────────────────────────────────
//  This template is NOT a reskin of Classic. It is a formal invoice.
//  Every structural decision is driven by professional invoice conventions:
//
//    ● Sections are clearly labeled with uppercase section headers
//    ● A thin-line separator (─) is used for internal divisions
//    ● A thick-line separator (═) is used for major section boundaries
//    ● Item table has explicit column headers: QTY · DESCRIPTION · AMOUNT
//    ● Unit rate is shown separately from line total (hotel billing standard)
//    ● GST is broken into CGST + SGST with rates labeled
//    ● Grand Total has its own heavy-bordered block
//    ● Payment block is labeled as "SETTLEMENT DETAILS"
//    ● Footer is formal: centered, lowercase, wide-margin
//
//  FUTURE HOTEL DATA SUPPORT
//  ─────────────────────────────────────────────────────────────────────────
//  The render() function already reads from billData._raw for:
//    guestName   — override for custName in hotel context
//    roomNumber  — room assignment (hide gracefully if absent)
//    checkIn     — check-in date string
//    checkOut    — check-out date string
//    folioNumber — hotel-specific folio/booking reference
//    paxCount    — number of guests/covers
//  When these fields are absent, their rows are silently hidden.
//  No redesign needed when the data contract is extended.
//
//  WIDTH SUPPORT
//  ─────────────────────────────────────────────────────────────────────────
//  57mm  (charWidth 30) — minimal but functional; section headers abbreviated
//  58mm  (charWidth 32) — compact hotel receipt
//  76mm  (charWidth 40) — kitchen impact / dot-matrix copy
//  80mm  (charWidth 42) — primary target; full layout
//  112mm (charWidth 56) — luxury format; maximum information density
//
//  PARITY CHECKLIST
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Invoice Number        ✅ Order ID
//  ✅ Date / Time           ✅ Print Label (reprint handling)
//  ✅ Customer / Guest Name ✅ Staff Name
//  ✅ Table                 ✅ GST (CGST + SGST breakdown)
//  ✅ Discount              ✅ Modifiers
//  ✅ Round Off             ✅ Payment Method
//  ✅ Footer Message        ✅ GSTIN / FSSAI / Phone
//  ✅ hasPrices flag        ✅ No-price (KOT-style) mode
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ Classic Template  ✘ Modern Template  ✘ Compact Template
//  ✘ Template Renderer ✘ Template Registry
//  ✘ PrinterEngine / PrintService / print-helpers.js
//  ✘ Any localStorage keys or BCM storage
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_hotel) return;

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var HotelTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'hotel',
    name:        'Hotel Invoice',
    description: 'Premium invoice layout for hotels, resorts, banquet halls, room service, and corporate billing. Formal, sectioned, professional.',
    phase:       '24',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:       false,
    supportsColors:     false,
    supportsHTML:       false,
    thermalFriendly:    true,
    minCharWidth:       30,
    maxCharWidth:       112,

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  @param {object} billData      — canonical billData from TemplateRenderer
    //  @param {object} widthProfile  — from WidthProfiles.getById()
    //  @returns {string}             — formatted invoice text
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 42;   // 80mm primary target

      // ── Width-adaptive label column ────────────────────────────────────────
      // For narrow prints (≤32 chars), shorten the label column to 10.
      // For mid-range (33–45), use 13. For wide (>45), use 15.
      var LABEL_W = W <= 32 ? 10 : W <= 45 ? 13 : 15;

      // ── Width-adaptive item column widths ──────────────────────────────────
      // QTY is always 4 chars. AMT is 10 chars for wide, 8 for narrow.
      var AMT_W   = W <= 32 ? 8 : 10;
      var QTY_W   = 4;
      var ITEM_W  = W - QTY_W - AMT_W - 2;   // 2 = spacers between columns

      // ── Layout primitives ──────────────────────────────────────────────────
      var heavy  = '='.repeat(W);
      var light  = '-'.repeat(W);
      var dotted = '.'.repeat(W);

      // Centre a string within W
      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var pad = Math.floor((W - str.length) / 2);
        return ' '.repeat(pad) + str;
      };

      // Left-right justified line, padded to W
      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var gap = W - left.length - right.length;
        if (gap <= 0) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(gap) + right;
      };

      // Label–value row: "LABEL          : value"
      // Label is padded to LABEL_W, then ': ', then value
      var lv = function (label, value, labelW) {
        labelW = labelW || LABEL_W;
        var paddedLabel = (String(label || '') + ' '.repeat(labelW)).substring(0, labelW);
        return paddedLabel + ': ' + String(value || '');
      };

      // Section header: uppercase, centered, with surrounding light lines
      var sectionHeader = function (title) {
        return light + '\n' + centre(title.toUpperCase()) + '\n' + light;
      };

      // Truncate a string to maxLen, appending '…' if cut
      var trunc = function (str, maxLen) {
        str = String(str || '');
        if (str.length <= maxLen) return str;
        return str.substring(0, maxLen - 1) + '\u2026';
      };

      // Wrap a string into multiple lines of maxLen each (word-aware).
      // Returns an array of line strings.
      var wrapText = function (str, maxLen) {
        str = String(str || '').trim();
        if (!maxLen || maxLen < 1) maxLen = 20;
        if (str.length <= maxLen) return [str];
        var lines = [];
        while (str.length > maxLen) {
          var breakAt = str.lastIndexOf(' ', maxLen);
          if (breakAt <= 0) breakAt = maxLen; // hard break if no space
          lines.push(str.substring(0, breakAt).replace(/\s+$/, ''));
          str = str.substring(breakAt).replace(/^\s+/, '');
        }
        if (str.length > 0) lines.push(str);
        return lines;
      };

      // Right-align a string within a fixed column width.
      // NOTE: never truncates from the left — if str exceeds width, return as-is.
      // lr() will adjust the left column to compensate.
      var rAlign = function (str, width) {
        str = String(str || '');
        if (str.length >= width) return str;
        return ' '.repeat(width - str.length) + str;
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity   = billData.identity   || {};
      var meta       = billData.meta       || {};
      var visibility = billData.visibility || {};
      var totals     = billData.totals     || {};
      var items      = billData.items      || [];
      var payment    = billData.payment    || {};
      var sequence   = billData.sequence   || {};
      var raw        = billData._raw       || {};

      // ── Identity fields ────────────────────────────────────────────────────
      var restaurantName = identity.restaurantName || 'ESTABLISHMENT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank you for your patronage.';

      // ── Meta / sequence fields ─────────────────────────────────────────────
      var date       = meta.date     || '';
      var time       = meta.time     || '';
      var table      = (meta.table === 'Takeaway' || !meta.table) ? 'Dine In' : meta.table;
      var orderId    = meta.orderId  || '-';
      var custName   = meta.custName || '';
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';
      var staffName  = sequence.staffName  || raw.staffName || '';

      // ── Future hotel fields (from _raw; hidden when absent) ────────────────
      var guestName   = raw.guestName   || '';   // overrides custName in hotel context
      var roomNumber  = raw.roomNumber  || '';
      var checkIn     = raw.checkIn     || '';
      var checkOut    = raw.checkOut    || '';
      var folioNumber = raw.folioNumber || '';
      var paxCount    = raw.paxCount    ? String(raw.paxCount) : '';

      // Resolve display name: hotel guest name takes priority over order custName
      var displayGuest = guestName || custName;

      // ── Visibility flags ───────────────────────────────────────────────────
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // ── Totals ─────────────────────────────────────────────────────────────
      var baseSubtotal  = totals.baseSubtotal  || 0;
      var modifierTotal = totals.modifierTotal || 0;
      var gstAmt        = totals.gstAmt        || 0;
      var grandTotal    = totals.grandTotal    || 0;
      var roundDiff     = totals.roundDiff     || 0;
      var gstRate       = totals.gstRate       || 0;
      var hasPrices     = totals.hasPrices     !== false;
      var chargesTotal  = totals.chargesTotal  || 0;   // [CHARGES FIX]
      var chargesList   = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // [PHASE 25.2] prefer totals.discountAmt (canonical snapshot); fall back to _raw for legacy callers
      var discountAmt   = parseFloat(totals.discountAmt || raw.discountAmt || raw.discount || 0) || 0;

      // ── SECTION A: LETTERHEAD ──────────────────────────────────────────────
      var letterheadLines = [
        '',
        heavy,
        centre(restaurantName.toUpperCase()),
      ];
      if (address)                    letterheadLines.push(centre(address));
      if (showPhone && phone)         letterheadLines.push(centre('Tel: ' + phone));
      if (showGST && gstNumber)       letterheadLines.push(centre('GSTIN: ' + gstNumber));
      if (showFssai && fssaiNumber)   letterheadLines.push(centre('FSSAI: ' + fssaiNumber));
      letterheadLines.push(heavy);
      letterheadLines.push(centre('TAX INVOICE'));
      letterheadLines.push(heavy);

      // ── SECTION B: INVOICE REFERENCE ──────────────────────────────────────
      var invoiceRefLines = [
        sectionHeader('Invoice Details'),
        lv('Invoice No', invoiceNum),
      ];
      if (orderId && orderId !== '-' && orderId !== invoiceNum) {
        invoiceRefLines.push(lv('Order ID', orderId));
      }
      if (folioNumber) {
        invoiceRefLines.push(lv('Folio No', folioNumber));
      }
      invoiceRefLines.push(lv('Date', date));
      invoiceRefLines.push(lv('Time', time));

      // Print / Reprint label block — PRINT #1 shown too (hotel formal style)
      if (printLabel) {
        var reprintTag;
        if (printLabel === 'PRINT #1') {
          reprintTag = 'PRINT #1';
        } else {
          reprintTag = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
          if (reprintTag.indexOf('REPRINT') === -1) reprintTag = 'REPRINT ' + printLabel;
        }
        invoiceRefLines.push(light);
        invoiceRefLines.push(centre('[ ' + reprintTag.toUpperCase() + ' ]'));
      }

      // ── SECTION C: GUEST / TABLE DETAILS ──────────────────────────────────
      var guestLines = [sectionHeader('Guest Details')];
      var hasGuestSection = false;

      if (displayGuest) {
        guestLines.push(lv('Guest', displayGuest));
        hasGuestSection = true;
      }
      if (roomNumber) {
        guestLines.push(lv('Room', roomNumber));
        hasGuestSection = true;
      }
      if (checkIn) {
        guestLines.push(lv('Check-in', checkIn));
        hasGuestSection = true;
      }
      if (checkOut) {
        guestLines.push(lv('Check-out', checkOut));
        hasGuestSection = true;
      }
      if (paxCount) {
        guestLines.push(lv('Covers', paxCount));
        hasGuestSection = true;
      }
      // Table is always shown
      guestLines.push(lv('Table', table));
      hasGuestSection = true;

      if (staffName) {
        guestLines.push(lv('Served by', staffName));
      }

      // ── SECTION D: ITEM TABLE ──────────────────────────────────────────────
      // Column header line: QTY  DESCRIPTION             AMOUNT
      var itemTableLines = [sectionHeader('Item Details')];

      if (hasPrices) {
        var colHeader = 'QTY' + ' '.repeat(QTY_W - 3 + 1)
          + trunc('DESCRIPTION', ITEM_W)
          + ' '.repeat(Math.max(0, ITEM_W - Math.min(11, ITEM_W)))
          + rAlign('AMOUNT', AMT_W);
        // Use a simple lr approach for column header
        itemTableLines.push(lr(
          'QTY  ' + trunc('DESCRIPTION', ITEM_W),
          rAlign('AMOUNT', AMT_W)
        ));
      } else {
        itemTableLines.push('QTY  ITEMS');
      }
      itemTableLines.push(dotted);

      // Item rows
      var itemBodyLines = items.map(function (item) {
        var name = (item.name || '').trim();
        var qty  = item.qty || 1;
        var mods = Array.isArray(item.modifiers) ? item.modifiers : [];

        var lines = [];

        if (hasPrices && item.price > 0) {
          var lineTotal = (item.price * qty);
          var amtStr    = 'Rs.' + lineTotal.toFixed(2);

          // Main item line: qty + name (wrapped) left, total right
          var nameWords = wrapText(name, ITEM_W);
          // First line gets the amount
          lines.push(lr(qty + 'x  ' + nameWords[0], rAlign(amtStr, AMT_W)));
          // Continuation lines — indented, no amount
          for (var wi = 1; wi < nameWords.length; wi++) {
            lines.push('     ' + nameWords[wi]);
          }

          // Unit rate annotation when qty > 1 (hotel billing standard)
          if (qty > 1) {
            var rateStr = '     @Rs.' + item.price.toFixed(2) + ' each';
            lines.push(rateStr.substring(0, W));
          }
        } else {
          // No-price mode: wrap the name too
          var nameWordsFree = wrapText(name, W - 5);
          lines.push(qty + 'x  ' + nameWordsFree[0]);
          for (var wj = 1; wj < nameWordsFree.length; wj++) {
            lines.push('     ' + nameWordsFree[wj]);
          }
        }

        // Modifier lines indented under parent
        mods.forEach(function (m) {
          if (!m || !m.name) return;
          var modLabel = '     + ' + (m.name || '');
          if (hasPrices && parseFloat(m.price) > 0) {
            var modAmt = 'Rs.' + parseFloat(m.price).toFixed(2);
            lines.push(lr(trunc(modLabel, W - AMT_W - 1), rAlign(modAmt, AMT_W)));
          } else {
            lines.push(modLabel.substring(0, W));
          }
        });

        return lines.join('\n');
      }).join('\n');

      itemTableLines.push(itemBodyLines);

      // ── SECTION E: CHARGES SUMMARY ─────────────────────────────────────────
      var chargesLines = [sectionHeader('Charges')];

      chargesLines.push(lr('  Sub-Total', rAlign('Rs.' + baseSubtotal.toFixed(2), AMT_W + 4)));

      // [CHARGES FIX] — per-charge breakdown lines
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
          chargesLines.push(lr(chLabel, rAlign('+Rs.' + chAmt.toFixed(2), AMT_W + 4)));
        });
      } else if (chargesTotal > 0) {
        // Fallback: no breakdown available, show total as one line
        chargesLines.push(lr('  Charges', rAlign('+Rs.' + chargesTotal.toFixed(2), AMT_W + 4)));
      }

      if (modifierTotal > 0) {
        chargesLines.push(lr('  Add-ons', rAlign('Rs.' + modifierTotal.toFixed(2), AMT_W + 4)));
      }

      if (discountAmt > 0) {
        chargesLines.push(lr('  Discount', rAlign('-Rs.' + discountAmt.toFixed(2), AMT_W + 4)));
      }

      if (showGST && gstRate > 0 && gstAmt > 0) {
        var halfGST  = gstRate / 2;
        var halfAmt  = (gstAmt / 2).toFixed(2);
        chargesLines.push(lr(
          '  CGST @ ' + halfGST.toFixed(1) + '%',
          rAlign('Rs.' + halfAmt, AMT_W + 4)
        ));
        chargesLines.push(lr(
          '  SGST @ ' + halfGST.toFixed(1) + '%',
          rAlign('Rs.' + halfAmt, AMT_W + 4)
        ));
      }

      if (roundDiff && roundDiff !== 0) {
        var roundSign = roundDiff >= 0 ? '+' : '-';
        chargesLines.push(lr(
          '  Round Off',
          rAlign(roundSign + 'Rs.' + Math.abs(roundDiff).toFixed(2), AMT_W + 4)
        ));
      }

      // ── SECTION F: GRAND TOTAL ─────────────────────────────────────────────
      var grandTotalLines = [
        heavy,
        lr('  GRAND TOTAL', rAlign('Rs.' + grandTotal.toFixed(2), AMT_W + 4)),
        heavy,
      ];

      // ── SECTION G: SETTLEMENT DETAILS ─────────────────────────────────────
      var settlementLines = [
        sectionHeader('Settlement Details'),
        lv('Mode', (payment.method || 'Cash').toUpperCase()),
        light,
      ];

      // ── SECTION H: FOOTER ─────────────────────────────────────────────────
      var footerLines = [];
      if (showFooter) {
        footerLines.push('');
        footerLines.push(centre(footerMsg));
      }
      footerLines.push('');
      footerLines.push('');

      // ── ASSEMBLE COMPLETE INVOICE ──────────────────────────────────────────
      var sections = [].concat(
        letterheadLines,
        invoiceRefLines,
        hasGuestSection ? guestLines : [],
        itemTableLines,
        chargesLines,
        grandTotalLines,
        settlementLines,
        footerLines
      );

      return sections
        .filter(function (l) { return l !== null && l !== undefined; })
        .join('\n');
    },

  };

  // ── Register with TemplateRegistry ────────────────────────────────────────
  global._TF_TEMPLATE_hotel = HotelTemplate;

  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(HotelTemplate);
  }

  console.log('[HotelTemplate] ✅ Phase 24 loaded — id: hotel');

}(window));