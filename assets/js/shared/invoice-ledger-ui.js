// ═══════════════════════════════════════════════════════════════════════════
//  settings/invoice-ledger-ui.js — TableFlow / NextGenAutomations POS
//  Phase 7H.4 — Invoice Ledger UI Controller
//
//  Drives the Invoice Ledger panel inside settings.html.
//  Depends on: InvoiceLedgerManager (invoice-ledger-manager.js)
//
//  LOAD ORDER:
//    1. eventbus.js
//    2. invoice-lifecycle-manager.js
//    3. invoice-ledger-manager.js
//    4. invoice-ledger-ui.js   ← this file (or inline in settings.js)
//
//  PUBLIC API:
//    InvoiceLedgerUI.onEnter()          → called when tab becomes active
//    InvoiceLedgerUI.onSearch()         → live search handler (oninput)
//    InvoiceLedgerUI.resetFilters()     → clears all filters
//    InvoiceLedgerUI.clearSearch()      → clears search input only
//    InvoiceLedgerUI.toggleChip(k, el)  → toggles filter chip
//    InvoiceLedgerUI.openDrawer(inv)    → opens detail drawer
//    InvoiceLedgerUI.closeDrawer()      → closes drawer
//    InvoiceLedgerUI.rebuildIndex()     → triggers InvoiceLedgerManager.rebuildIndex()
//    InvoiceLedgerUI.exportCSV()        → downloads ledger as CSV
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard ────────────────────────────────────────────────────────────────
  if (global.InvoiceLedgerUI && global.InvoiceLedgerUI._phase === '7H.8') {
    console.log('[INVOICE LEDGER UI] Already loaded — skipping re-init.');
    return;
  }

  // ─── State ────────────────────────────────────────────────────────────────
  var _activeFilters = {
    reprints: false,
    fraud:    false,
  };
  var _liveReactBound = false;

  // ─── DOM helpers ──────────────────────────────────────────────────────────
  function _el(id) { return document.getElementById(id); }

  // ─── Format helpers ───────────────────────────────────────────────────────

  function _fmtDate(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear()
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function _fmtAmount(amt) {
    if (!amt && amt !== 0) return '—';
    return '₹' + Number(amt).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Phase 7H.8 — Risk level badge
  function _riskBadge(riskLevel) {
    var map = {
      safe:       { cls: 'il-badge il-badge--paid',      icon: '🟢', label: 'Safe'      },
      suspicious: { cls: 'il-badge il-badge--partial',   icon: '🟡', label: 'Suspicious' },
      high_risk:  { cls: 'il-badge il-badge--cancelled', icon: '🔴', label: 'High Risk'  },
    };
    var v = map[riskLevel] || map['safe'];
    return '<span class="' + v.cls + '">' + v.icon + ' ' + v.label + '</span>';
  }

  function _statusBadge(status) {
    var map = {
      paid:         'il-badge il-badge--paid',
      settled:      'il-badge il-badge--paid',      // lifecycle alias for paid
      completed:    'il-badge il-badge--paid',      // lifecycle alias for paid
      partial:      'il-badge il-badge--partial',
      pending:      'il-badge il-badge--pending',
      cancelled:    'il-badge il-badge--cancelled',
      refunded:     'il-badge il-badge--refunded',
      voided:       'il-badge il-badge--cancelled',
      saved:        'il-badge il-badge--saved',
      printed_only: 'il-badge il-badge--printed',
      draft:        'il-badge il-badge--draft',
    };
    var key = (status || 'pending').toLowerCase();
    var cls = map[key] || 'il-badge il-badge--pending';
    // Normalise display label: show 'SETTLED' as 'PAID' for clarity
    var label = (key === 'settled' || key === 'completed') ? 'paid' : (status || 'pending');
    return '<span class="' + cls + '">' + label + '</span>';
  }

  function _printBadge(count) {
    if (!count || count < 2) return '<span class="il-print-badge">PRINT #1</span>';
    var cls = (count >= InvoiceLedgerManager.REPRINT_ALERT_THRESHOLD)
      ? 'il-print-badge il-print-badge--fraud'
      : 'il-print-badge il-print-badge--reprint';
    return '<span class="' + cls + '">×' + count + '</span>';
  }

  function _escHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ─── Build table row ──────────────────────────────────────────────────────

  function _buildRow(e) {
    var fraudIcon = e.fraudFlag
      ? '<svg class="il-fraud-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
      : '';

    var inv   = _escHtml(e.invoiceNumber);
    var ord   = _escHtml(e.orderId);
    var cust  = _escHtml(e.customerName) || '—';
    var mob   = _escHtml(e.mobileNumber) || '—';
    var tbl   = _escHtml(e.table)        || '—';
    var cash  = _escHtml(e.cashier)      || '—';
    var pmode = _escHtml(e.paymentMode)  || '—';
    var otype = _escHtml(e.orderType)    || '—';

    // [LEDGER UI] Build enterprise table row — Phase 7H.6
    var invNoCell = '<span class="il-inv-no">' + fraudIcon + inv + '</span>'
      + (e.invoiceStatus ? '<span style="display:block;margin-top:2px;">' + _statusBadge(e.invoiceStatus) + '</span>' : '');

    var custCell  = '<span style="font-weight:600;color:var(--text-primary,#f8fafc);">' + cust + '</span>'
      + (mob !== '—' ? '<span style="display:block;font-size:10px;color:var(--text-muted,#64748b);font-family:var(--font-mono);">' + mob + '</span>' : '');

    var actions = '<div class="il-row-actions">'
      + '<button class="il-row-action-btn il-row-action-btn--view" title="View" onclick="event.stopPropagation();InvoiceLedgerUI.openDrawer(' + JSON.stringify(e.invoiceNumber) + ')">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
      + '</button>'
      + '</div>';

    return '<tr class="il-row' + (e.fraudFlag ? ' il-row--fraud' : '') + '" onclick="InvoiceLedgerUI.openDrawer(' + JSON.stringify(e.invoiceNumber) + ')" title="Click to view full details">'
      + '<td class="il-td il-td--inv">' + invNoCell + '</td>'
      + '<td class="il-td il-td--ord"><span class="il-ord-id">' + ord + '</span></td>'
      + '<td class="il-td">' + custCell + '</td>'
      + '<td class="il-td"><span class="il-type-tag il-type-tag--' + _escHtml(e.orderType || 'other') + '">' + otype + '</span></td>'
      + '<td class="il-td il-td--amt">' + _fmtAmount(e.amount) + '</td>'
      + '<td class="il-td">' + _statusBadge(e.paymentStatus) + '</td>'
      + '<td class="il-td">' + _printBadge(e.printCount) + '</td>'
      + '<td class="il-td">' + cash + '</td>'
      + '<td class="il-td il-td--mono il-td--sm">' + _fmtDate(e.createdAt) + '</td>'
      + '<td class="il-td">' + actions + '</td>'
      + '</tr>';
  }

  // ─── Render table ─────────────────────────────────────────────────────────

  function render(entries) {
    var tbody = _el('il-table-body');
    var empty = _el('il-empty');
    if (!tbody) return;

    if (!entries || entries.length === 0) {
      tbody.innerHTML = '';
      if (empty) empty.style.display = 'flex';
      return;
    }

    if (empty) empty.style.display = 'none';
    var html = '';
    for (var i = 0; i < entries.length; i++) {
      html += _buildRow(entries[i]);
    }
    tbody.innerHTML = html;
  }

  // ─── Update stat cards ────────────────────────────────────────────────────

  function _updateStats() {
    if (typeof InvoiceLedgerManager === 'undefined') return;
    var s = InvoiceLedgerManager.getSummaryStats();
    var set = function (id, val) { var el = _el(id); if (el) el.textContent = val; };
    set('il-stat-total',   s.total);
    set('il-stat-paid',    s.paid);
    set('il-stat-unpaid',  s.unpaid);
    set('il-stat-reprints',s.reprints);
    set('il-stat-fraud',   s.fraud);
    set('il-stat-revenue', '₹' + Number(s.revenue).toLocaleString('en-IN', { maximumFractionDigits: 0 }));
  }

  // ─── Read current filter state ────────────────────────────────────────────

  function _readFilters() {
    return {
      dateFrom:      (_el('il-filter-date-from')  || {}).value || '',
      dateTo:        (_el('il-filter-date-to')    || {}).value || '',
      invoiceStatus: (_el('il-filter-status')     || {}).value || '',
      paymentMode:   (_el('il-filter-payment')    || {}).value || '',
      orderType:     (_el('il-filter-type')       || {}).value || '',
      reprints:      _activeFilters.reprints,
      fraudOnly:     _activeFilters.fraud,
    };
  }

  // ─── Main search handler ──────────────────────────────────────────────────

  function onSearch() {
    if (typeof InvoiceLedgerManager === 'undefined') return;

    var query   = (_el('il-search-input') || {}).value || '';
    var filters = _readFilters();
    var results = InvoiceLedgerManager.search(query, filters);

    render(results);

    // Update result meta line
    var meta = _el('il-result-meta');
    if (meta) {
      var total = InvoiceLedgerManager.getAll().length;
      if (query || filters.dateFrom || filters.dateTo || filters.invoiceStatus ||
          filters.paymentMode || filters.orderType || filters.reprints || filters.fraudOnly) {
        meta.textContent = 'Showing ' + results.length + ' of ' + total + ' invoices';
      } else {
        meta.textContent = 'Showing all ' + total + ' invoices';
      }
    }

    // Toggle clear button
    var clearBtn = _el('il-search-clear');
    if (clearBtn) clearBtn.style.display = query ? 'flex' : 'none';
  }

  // ─── Toggle filter chip ───────────────────────────────────────────────────

  function toggleChip(key, el) {
    if (key === 'reprints') _activeFilters.reprints = !_activeFilters.reprints;
    if (key === 'fraud')    _activeFilters.fraud    = !_activeFilters.fraud;
    if (el) {
      el.classList.toggle('il-chip--active');
    }
    onSearch();
  }

  // ─── Reset all filters ────────────────────────────────────────────────────

  function resetFilters() {
    var inputs = ['il-search-input','il-filter-date-from','il-filter-date-to',
                  'il-filter-status','il-filter-payment','il-filter-type'];
    inputs.forEach(function (id) { var el = _el(id); if (el) el.value = ''; });

    _activeFilters.reprints = false;
    _activeFilters.fraud    = false;

    var chips = document.querySelectorAll('.il-chip');
    chips.forEach(function (c) { c.classList.remove('il-chip--active'); });

    var clearBtn = _el('il-search-clear');
    if (clearBtn) clearBtn.style.display = 'none';

    onSearch();
  }

  function clearSearch() {
    var inp = _el('il-search-input');
    if (inp) inp.value = '';
    onSearch();
  }

  // ─── Detail drawer ────────────────────────────────────────────────────────

  function openDrawer(invoiceNumber) {
    if (typeof InvoiceLedgerManager === 'undefined') return;
    var entry = InvoiceLedgerManager.findByInvoiceNo(invoiceNumber);
    if (!entry) return;

    // Also try to fetch full record from InvoiceLifecycleManager
    var full = null;
    if (typeof InvoiceLifecycleManager !== 'undefined') {
      full = InvoiceLifecycleManager.findByInvoiceNumber(invoiceNumber) || null;
    }

    var overlay = _el('il-drawer-overlay');
    var drawer  = _el('il-drawer');
    var title   = _el('il-drawer-title');
    var sub     = _el('il-drawer-sub');
    var body    = _el('il-drawer-body');

    if (!drawer) return;

    if (title) title.textContent = entry.invoiceNumber || 'Invoice Detail';
    if (sub)   sub.textContent   = 'Order ID: ' + (entry.orderId || '—') + '  |  Cashier: ' + (entry.cashier || '—');

    if (body) body.innerHTML = _buildDrawerContent(entry, full);

    if (overlay) overlay.classList.add('il-drawer-overlay--open');
    drawer.classList.add('il-drawer--open');
    document.body.style.overflow = 'hidden';
  }

  function closeDrawer() {
    var overlay = _el('il-drawer-overlay');
    var drawer  = _el('il-drawer');
    if (overlay) overlay.classList.remove('il-drawer-overlay--open');
    if (drawer)  drawer.classList.remove('il-drawer--open');
    document.body.style.overflow = '';
  }

  function _buildDrawerContent(entry, full) {
    var html = '';

    // ── Order summary ─────────────────────────────────────────────────────
    html += '<div class="il-drawer-section">';
    html += '<div class="il-drawer-section-title">Order Summary</div>';
    html += '<div class="il-detail-grid">';
    html += _detailRow('Invoice No',   entry.invoiceNumber);
    html += _detailRow('Order ID',     entry.orderId || '—');
    html += _detailRow('Order Type',   entry.orderType || '—');
    html += _detailRow('Table',        entry.table || '—');
    html += _detailRow('Customer',     entry.customerName || '—');
    html += _detailRow('Mobile',       entry.mobileNumber || '—');
    html += _detailRow('Cashier',      entry.cashier || '—');
    html += _detailRow('Created',      _fmtDate(entry.createdAt));
    html += _detailRow('Amount',       _fmtAmount(entry.amount));
    html += _detailRow('Invoice Status', entry.invoiceStatus || '—');
    html += '</div></div>';

    // ── Payment info ─────────────────────────────────────────────────────
    html += '<div class="il-drawer-section">';
    html += '<div class="il-drawer-section-title">Payment Lifecycle</div>';
    html += '<div class="il-detail-grid">';
    html += _detailRow('Payment Status', entry.paymentStatus || 'pending');
    html += _detailRow('Payment Mode',  entry.paymentMode || '—');
    html += '</div>';

    if (entry.paymentHistory && entry.paymentHistory.length > 0) {
      html += '<div class="il-timeline">';
      entry.paymentHistory.forEach(function (p) {
        html += '<div class="il-timeline-item">';
        html += '<span class="il-timeline-dot"></span>';
        html += '<div class="il-timeline-content">';
        html += '<span class="il-timeline-label">' + _escHtml(p.status || p.mode || 'Payment') + '</span>';
        html += '<span class="il-timeline-meta">' + _fmtDate(p.ts) + ' — ' + _escHtml(p.cashier || '') + '</span>';
        html += '</div></div>';
      });
      html += '</div>';
    }
    html += '</div>';

    // ── Print audit ───────────────────────────────────────────────────────
    html += '<div class="il-drawer-section">';
    html += '<div class="il-drawer-section-title">Print Audit Trail</div>';
    // Phase 7H.3.A — summary grid: Total Prints, Print Status, Last Reprint, Reprinted By
    html += '<div class="il-detail-grid">';
    html += _detailRow('Total Prints',  entry.printCount || 1);
    html += _detailRow('Print Status',  entry.printLabel || 'PRINT #1');
    html += _detailRow('Last Reprint',  entry.lastReprint ? _fmtDate(new Date(entry.lastReprint).getTime()) : '—');
    var _reprintedBy = '—';
    if (entry.printHistory && entry.printHistory.length > 1) {
      var _lastPrint = entry.printHistory[entry.printHistory.length - 1];
      _reprintedBy = _escHtml(_lastPrint.cashier || '—');
    }
    html += _detailRow('Reprinted By',  _reprintedBy);
    // Phase 7H.8 — Risk level + audit status
    html += _detailRow('Risk Level',    _riskBadge(entry.riskLevel || 'safe'));
    html += _detailRow('Audit Status',  _escHtml(entry.auditStatus || 'clean'));
    if (entry.printSource) {
      html += _detailRow('Print Source', _escHtml(entry.printSource));
    }
    if (entry.fraudFlag) {
      html += _detailRow('\u26a0 Fraud Flag', 'YES — ' + (entry.printCount || 0) + ' prints detected');
    }
    html += '</div>';
    if (entry.printHistory && entry.printHistory.length > 0) {
      html += '<div class="il-timeline">';
      entry.printHistory.forEach(function (p) {
        var isFraud = p.count >= InvoiceLedgerManager.REPRINT_ALERT_THRESHOLD;
        html += '<div class="il-timeline-item' + (isFraud ? ' il-timeline-item--fraud' : '') + '">';
        html += '<span class="il-timeline-dot' + (isFraud ? ' il-timeline-dot--fraud' : '') + '"></span>';
        html += '<div class="il-timeline-content">';
        html += '<span class="il-timeline-label">' + _escHtml(p.label || ('PRINT #' + p.count)) + (isFraud ? ' ⚠' : '') + '</span>';
        html += '<span class="il-timeline-meta">' + _fmtDate(p.ts) + ' — ' + _escHtml(p.cashier || '') + (p.source ? ' [' + _escHtml(p.source) + ']' : '') + '</span>';
        html += '</div></div>';
      });
      html += '</div>';
    } else {
      html += '<p class="il-drawer-empty">No print history recorded.</p>';
    }
    html += '</div>';

    // ── Phase 7H.8 — Fraud Flags Timeline ────────────────────────────────
    if (entry.fraudFlags && entry.fraudFlags.length > 0) {
      html += '<div class="il-drawer-section il-drawer-section--danger">';
      html += '<div class="il-drawer-section-title">🔴 Fraud Detection Flags</div>';
      html += '<div class="il-timeline">';
      entry.fraudFlags.forEach(function (flag) {
        html += '<div class="il-timeline-item il-timeline-item--fraud">';
        html += '<span class="il-timeline-dot il-timeline-dot--fraud"></span>';
        html += '<div class="il-timeline-content">';
        html += '<span class="il-timeline-label">' + _escHtml(flag.rule || 'UNKNOWN_RULE') + '</span>';
        html += '<span class="il-timeline-meta">' + _fmtDate(flag.ts) + ' — ' + _escHtml(flag.reason || '') + '</span>';
        if (flag.cashier) {
          html += '<span class="il-timeline-meta">Cashier: ' + _escHtml(flag.cashier) + '</span>';
        }
        html += '</div></div>';
      });
      html += '</div></div>';
    }

    // ── Phase 7H.8 — Settlement History ─────────────────────────────────
    if (entry.settlementHistory && entry.settlementHistory.length > 0) {
      html += '<div class="il-drawer-section">';
      html += '<div class="il-drawer-section-title">Settlement History</div>';
      html += '<div class="il-timeline">';
      entry.settlementHistory.forEach(function (s) {
        html += '<div class="il-timeline-item">';
        html += '<span class="il-timeline-dot"></span>';
        html += '<div class="il-timeline-content">';
        html += '<span class="il-timeline-label">' + _escHtml(s.mode || 'Settlement') + ' — ' + _escHtml(String(s.amount || '')) + '</span>';
        html += '<span class="il-timeline-meta">' + _fmtDate(s.ts) + (s.reference ? ' — Ref: ' + _escHtml(s.reference) : '') + '</span>';
        html += '</div></div>';
      });
      html += '</div></div>';
    }

    // ── Void / cancel info (if applicable) ───────────────────────────────
    if (entry.invoiceStatus === 'cancelled' || entry.invoiceStatus === 'voided') {
      html += '<div class="il-drawer-section il-drawer-section--danger">';
      html += '<div class="il-drawer-section-title">Void / Cancellation</div>';
      html += '<div class="il-detail-grid">';
      html += _detailRow('Voided By',  entry.voidedBy   || '—');
      html += _detailRow('Voided At',  entry.voidedAtIso ? _fmtDate(new Date(entry.voidedAtIso).getTime()) : '—');
      html += _detailRow('Reason',     entry.voidReason || '—');
      html += '</div></div>';
    }

    // ── Dashboard link ────────────────────────────────────────────────────
    if (entry.orderId) {
      html += '<div class="il-drawer-section">';
      html += '<div class="il-drawer-section-title">Quick Actions</div>';
      html += '<div class="il-drawer-actions">';
      html += '<button class="il-btn il-btn--ghost" onclick="InvoiceLedgerUI.goToDashboard(\'' + _escHtml(entry.orderId) + '\')">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13" stroke-linecap="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>'
        + ' View in Dashboard</button>';
      html += '</div></div>';
    }

    return html;
  }

  function _detailRow(label, value) {
    return '<div class="il-detail-row">'
      + '<span class="il-detail-label">' + _escHtml(label) + '</span>'
      + '<span class="il-detail-value">' + _escHtml(value) + '</span>'
      + '</div>';
  }

  // ─── Dashboard link ───────────────────────────────────────────────────────

  function goToDashboard(orderId) {
    // Encode orderId into URL so dashboard can auto-locate the order
    var dashboardUrl = '../dashboard/dashboard.html?orderId=' + encodeURIComponent(orderId);
    window.open(dashboardUrl, '_blank');
  }

  // ─── Rebuild index ────────────────────────────────────────────────────────

  function rebuildIndex() {
    if (typeof InvoiceLedgerManager === 'undefined') return;

    // Prefer a fresh MongoDB sync (ILM → rebuildFromList) over an in-memory
    // rebuildIndex() which only sees whatever ILM._cache has at this moment.
    if (typeof InvoiceLifecycleManager !== 'undefined' &&
        typeof InvoiceLifecycleManager.syncFromServer === 'function') {
      InvoiceLifecycleManager.syncFromServer().then(function (count) {
        alert('Ledger rebuilt from MongoDB — ' + count + ' invoices loaded.');
        onEnter();
      });
    } else {
      // Fallback: use in-memory ILM cache
      var count = InvoiceLedgerManager.rebuildIndex();
      alert('Ledger index rebuilt — ' + count + ' invoices re-indexed.');
      onEnter();
    }
  }

  // ─── Export CSV ───────────────────────────────────────────────────────────

  function exportCSV() {
    if (typeof InvoiceLedgerManager === 'undefined') return;
    var rows = InvoiceLedgerManager.getAll();
    if (!rows.length) { alert('No invoices to export.'); return; }

    var headers = [
      'Invoice No','Order ID','Order Type','Customer','Mobile','Table',
      'Amount','Payment Status','Payment Mode','Cashier',
      'Print Count','Created At','Last Reprint','Invoice Status','Void Reason',
    ];

    var csvLines = [headers.join(',')];
    rows.forEach(function (e) {
      var cols = [
        e.invoiceNumber, e.orderId, e.orderType, e.customerName, e.mobileNumber,
        e.table, e.amount, e.paymentStatus, e.paymentMode, e.cashier,
        e.printCount, e.createdAtIso, e.lastReprint || '', e.invoiceStatus, e.voidReason || '',
      ];
      csvLines.push(cols.map(function (c) {
        var s = String(c == null ? '' : c).replace(/"/g, '""');
        return '"' + s + '"';
      }).join(','));
    });

    var blob = new Blob([csvLines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    var url  = URL.createObjectURL(blob);
    var a    = document.createElement('a');
    a.href     = url;
    a.download = 'invoice-ledger-' + new Date().toISOString().slice(0,10) + '.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 1000);
  }

  // ─── Live event binding (realtime updates) ────────────────────────────────

  function _bindLiveEvents() {
    if (_liveReactBound) return;
    if (typeof eventBus === 'undefined') return;
    _liveReactBound = true;

    var _refreshIfVisible = function () {
      // Only re-render if ledger section is currently shown
      var section = document.getElementById('section-invoice-ledger');
      if (!section) return;
      if (section.style.display === 'none' || section.hidden) return;
      onSearch();
      _updateStats();
    };

    eventBus.on('ledger:invoice_added',   _refreshIfVisible);
    eventBus.on('ledger:invoice_updated', _refreshIfVisible);
    eventBus.on('ledger:payment_updated', _refreshIfVisible);
    eventBus.on('ledger:reprint_updated', _refreshIfVisible);
    eventBus.on('ledger:invoice_voided',  _refreshIfVisible);
    // Phase 7H.8 — refresh on fraud events
    eventBus.on('fraud:flagged',          _refreshIfVisible);
    eventBus.on('fraud:print_blocked',    _refreshIfVisible);

    console.log('[INVOICE LEDGER UI] ✅ Live event bindings registered.');
  }

  // ─── onEnter — called when user navigates to this section ────────────────

  function onEnter() {
    if (typeof InvoiceLedgerManager === 'undefined') {
      console.warn('[INVOICE LEDGER UI] InvoiceLedgerManager not loaded.');
      return;
    }
    _updateStats();
    onSearch();
    _bindLiveEvents();
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.InvoiceLedgerUI = {
    _phase: '7H.8',
    onEnter:     onEnter,
    onSearch:    onSearch,
    resetFilters:resetFilters,
    clearSearch: clearSearch,
    toggleChip:  toggleChip,
    openDrawer:  openDrawer,
    closeDrawer: closeDrawer,
    goToDashboard: goToDashboard,
    rebuildIndex: rebuildIndex,
    exportCSV:   exportCSV,
    render:      render,
  };

  console.log('[INVOICE LEDGER UI] ✅ Phase 7H.8 — InvoiceLedgerUI loaded.');

}(window));