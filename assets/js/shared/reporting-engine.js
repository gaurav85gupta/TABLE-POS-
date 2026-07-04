// ═══════════════════════════════════════════════════════════════════════════
//  shared/reporting-engine.js — TableFlow Phase 7J.9
//  Reporting & Export Engine
//
//  ARCHITECTURE:
//    AnalyticsAPI (data layer)
//         ↓
//    ReportingEngine (this file) — format + export
//         ↓
//    CSV blob download  /  Excel-compatible TSV  /  Print-to-PDF
//
//  DESIGN RULES:
//    • Zero UI — pure data + export layer
//    • Async — never blocks rendering
//    • Self-contained — no external libs required
//    • All data fetched from existing AnalyticsAPI / backend endpoints
//    • CSV/Excel generated client-side (no server round-trip for small data)
//    • Large raw exports (raw orders) use /api/reports/export/csv from server
//
//  EXPORTS:
//    ReportingEngine.exportCSV(type, range, date?)    → downloads .csv
//    ReportingEngine.exportExcel(type, range, date?)  → downloads .xlsx-compatible
//    ReportingEngine.exportPDF(range, date?)          → print dialog → PDF
//    ReportingEngine.exportPayments(range, date?)     → payment breakdown CSV
//    ReportingEngine.exportTax(range, date?)          → GST summary CSV
//    ReportingEngine.exportOrders(range, date?)       → raw orders CSV from server
//    ReportingEngine.status()                         → diagnostic info
//
//  LOAD ORDER (after analytics-api.js):
//    <script src="shared/reporting-engine.js"></script>
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _apiBase() {
    if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000' : window.location.origin;
  }

  function _token() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || '';
  }

  function _headers() {
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token() };
  }

  function _log(msg) { console.log('[ReportingEngine] ' + msg); }
  function _err(msg, e) { console.error('[ReportingEngine] ' + msg, e || ''); }

  // ── Date / label helpers ──────────────────────────────────────────────────

  function _todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function _rangeLabel(range, date) {
    if (range === 'custom' && date) return date;
    if (range === 'week')  return 'week-ending-' + _todayStr();
    if (range === 'month') return new Date().toISOString().slice(0, 7);
    return _todayStr(); // today
  }

  function _tsLabel(range, date) {
    if (range === 'custom' && date) return date;
    var now = new Date();
    if (range === 'week') {
      var from = new Date(now.getTime() - 6 * 86400000);
      return from.toLocaleDateString('en-IN') + ' – ' + now.toLocaleDateString('en-IN');
    }
    if (range === 'month') return now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    return now.toLocaleDateString('en-IN');
  }

  // ── CSV builder ───────────────────────────────────────────────────────────

  /**
   * Build a CSV string from headers array + rows array-of-arrays.
   * Handles values with commas or quotes.
   */
  function _buildCSV(headers, rows) {
    function _cell(v) {
      var s = (v === null || v === undefined) ? '' : String(v);
      if (s.includes(',') || s.includes('"') || s.includes('\n')) {
        return '"' + s.replace(/"/g, '""') + '"';
      }
      return s;
    }
    var lines = [headers.map(_cell).join(',')];
    rows.forEach(function (row) {
      lines.push(row.map(_cell).join(','));
    });
    return lines.join('\r\n');
  }

  /**
   * Trigger a browser download of a text blob.
   * @param {string} content  — file content
   * @param {string} filename — suggested filename
   * @param {string} mime     — MIME type
   */
  function _download(content, filename, mime) {
    mime = mime || 'text/csv;charset=utf-8;';
    var bom = '\uFEFF'; // UTF-8 BOM — makes Excel open CSV correctly
    var blob = new Blob([bom + content], { type: mime });
    var url  = URL.createObjectURL(blob);
    var a    = document.createElement('a');
    a.href        = url;
    a.download    = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      document.body.removeChild(a);
    }, 1000);
    _log('Downloaded: ' + filename);
  }

  // ── Fetch wrapper ─────────────────────────────────────────────────────────

  async function _fetch(path) {
    var res = await fetch(_apiBase() + path, { method: 'GET', headers: _headers() });
    if (!res.ok) {
      var msg = 'HTTP ' + res.status;
      try { var j = await res.json(); msg = j.message || msg; } catch (_) {}
      throw new Error(msg);
    }
    return res.json();
  }

  // ── Data fetchers (use AnalyticsAPI cache when available) ─────────────────

  async function _fetchReports(range, date) {
    if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchReports) {
      return AnalyticsAPI.fetchReports(range, date || null);
    }
    var q = '?range=' + (range || 'today') + (date ? '&date=' + date : '');
    return _fetch('/api/analytics/revenue' + q);
  }

  async function _fetchPayments(range, date) {
    var q = '?range=' + (range || 'today') + (date ? '&date=' + date : '');
    if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchPaymentAnalytics) {
      return AnalyticsAPI.fetchPaymentAnalytics(range, date || null);
    }
    return _fetch('/api/analytics/payments' + q);
  }

  async function _fetchCustomers() {
    if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchCustomers) {
      return AnalyticsAPI.fetchCustomers();
    }
    return _fetch('/api/customers');
  }

  // ── Export: Sales report CSV ──────────────────────────────────────────────

  async function exportCSV(type, range, date) {
    type = type || 'sales';
    range = range || 'today';
    _log('exportCSV type=' + type + ' range=' + range + (date ? ' date=' + date : ''));

    try {
      if (type === 'sales') {
        var d = await _fetchReports(range, date);
        var headers = ['Period', 'Total Revenue (₹)', 'Total Orders', 'Avg Order Value (₹)', 'Online Revenue (₹)', 'Cash Revenue (₹)', 'Paid Orders'];
        var row = [
          _tsLabel(range, date),
          d.revenue || 0,
          d.orders || 0,
          d.aov || 0,
          d.online || d.onlineRev || 0,
          d.cash || d.cashRev || 0,
          d.paidCount || '',
        ];
        var csv = _buildCSV(headers, [row]);
        // Append trend data if available
        if (d.trendLabels && d.trend) {
          csv += '\r\n\r\nRevenue Trend\r\n';
          var tHeaders = ['Label', 'Revenue (₹)', 'Orders'];
          var tRows = d.trendLabels.map(function (lbl, i) {
            return [lbl, d.trend[i] || 0, d.ordersTrend ? (d.ordersTrend[i] || 0) : ''];
          });
          csv += _buildCSV(tHeaders, tRows);
        }
        // Append top items
        if (d.topItems && d.topItems.length) {
          csv += '\r\n\r\nTop Items\r\n';
          var iHeaders = ['Item', 'Orders', 'Est. Revenue (₹)'];
          var iRows = d.topItems.map(function (item) {
            return [item.name, item.count || 0, item.rev || 0];
          });
          csv += _buildCSV(iHeaders, iRows);
        }
        _download(csv, 'sales-report-' + _rangeLabel(range, date) + '.csv');

      } else if (type === 'payments') {
        await exportPayments(range, date);

      } else if (type === 'tax') {
        await exportTax(range, date);

      } else if (type === 'customers') {
        var customers = await _fetchCustomers();
        var list = customers.customers || customers || [];
        var headers = ['Name', 'Phone', 'Total Orders', 'Total Spent (₹)', 'Avg Order (₹)', 'Last Visit', 'Type'];
        var rows = list.map(function (c) {
          return [
            c.name || c.customer || '',
            c.phone || '',
            c.totalOrders || c.orders || 0,
            c.totalSpent || c.spent || 0,
            c.avgOrder || c.aov || 0,
            c.lastVisit || c.last_order_at || '',
            c.type || '',
          ];
        });
        _download(_buildCSV(headers, rows), 'customers-' + _rangeLabel(range, date) + '.csv');

      } else if (type === 'orders') {
        await exportOrders(range, date);

      } else {
        _log('Unknown export type: ' + type);
      }
    } catch (e) {
      _err('exportCSV failed:', e);
      throw e;
    }
  }

  // ── Export: Payment breakdown CSV ─────────────────────────────────────────

  async function exportPayments(range, date) {
    range = range || 'today';
    _log('exportPayments range=' + range);
    try {
      var d = await _fetchPayments(range, date);
      var methods = d.methods || d.paymentMethods || d.breakdown || [];
      var headers = ['Payment Method', 'Transactions', 'Total (₹)', 'Share (%)'];
      var rows = methods.map(function (m) {
        return [m.method || m._id || m.name || '', m.count || 0, m.total || m.amount || 0, m.share || m.pct || ''];
      });
      // Summary row
      var totalRev = methods.reduce(function (s, m) { return s + (m.total || m.amount || 0); }, 0);
      var totalCnt = methods.reduce(function (s, m) { return s + (m.count || 0); }, 0);
      rows.push(['TOTAL', totalCnt, totalRev, '100%']);

      var csv = _buildCSV(headers, rows);

      // Pending payments section
      if (d.unpaid || d.pending) {
        var pending = d.unpaid || d.pending || {};
        csv += '\r\n\r\nPending / Unpaid\r\n';
        csv += _buildCSV(
          ['Orders Count', 'Total Pending (₹)'],
          [[pending.count || pending.orders || 0, pending.amount || pending.total || 0]]
        );
      }

      _download(csv, 'payments-' + _rangeLabel(range, date) + '.csv');
    } catch (e) {
      _err('exportPayments failed:', e);
      throw e;
    }
  }

  // ── Export: GST / Tax summary CSV ─────────────────────────────────────────

  async function exportTax(range, date) {
    range = range || 'today';
    _log('exportTax range=' + range);
    try {
      var d = await _fetchReports(range, date);
      var revenue = d.revenue || 0;
      var online  = d.online  || d.onlineRev || 0;
      var cash    = d.cash    || d.cashRev   || 0;

      // GST computation (standard Indian restaurant GST: 5% composite or 12% normal)
      // Without item-level GST rates we compute at 5% (dine-in composite scheme)
      // The engine correctly marks this as an ESTIMATE — actual GST depends on
      // the restaurant's registered scheme and item-level rates.
      var GST_RATE = 0.05;
      var taxableAmount = Math.round(revenue / (1 + GST_RATE));
      var gstAmount     = revenue - taxableAmount;
      var cgst          = Math.round(gstAmount / 2);
      var sgst          = gstAmount - cgst;

      var headers = ['Particulars', 'Amount (₹)', 'Notes'];
      var rows = [
        ['Period',                  _tsLabel(range, date),        ''],
        ['Gross Revenue',           revenue,                       'All paid orders'],
        ['Online Revenue',          online,                        'UPI / Card / Online'],
        ['Cash Revenue',            cash,                          ''],
        ['',                        '',                            ''],
        ['Taxable Amount (est.)',    taxableAmount,                 'Revenue ÷ 1.05'],
        ['GST @ 5% (est.)',         gstAmount,                     'Composite scheme estimate'],
        ['  CGST @ 2.5% (est.)',    cgst,                          ''],
        ['  SGST @ 2.5% (est.)',    sgst,                          ''],
        ['Total Orders',            d.orders || 0,                 ''],
        ['Paid Orders (est.)',       d.paidCount || '',             ''],
        ['Avg Order Value',         d.aov || 0,                    ''],
      ];

      var csv = _buildCSV(headers, rows);
      csv += '\r\n\r\n"Note: GST figures are estimates based on 5% composite scheme. Verify against your registered GST rate and actual invoice data."';

      _download(csv, 'gst-tax-report-' + _rangeLabel(range, date) + '.csv');
    } catch (e) {
      _err('exportTax failed:', e);
      throw e;
    }
  }

  // ── Export: Raw orders CSV (streamed from server) ─────────────────────────

  async function exportOrders(range, date) {
    range = range || 'today';
    _log('exportOrders range=' + range);
    try {
      var q = '/api/reports/export/csv?range=' + range + (date ? '&date=' + date : '');
      var res = await fetch(_apiBase() + q, { method: 'GET', headers: _headers() });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var csv = await res.text();
      _download(csv, 'orders-' + _rangeLabel(range, date) + '.csv', 'text/csv;charset=utf-8;');
    } catch (e) {
      _err('exportOrders failed — server endpoint may not exist yet:', e);
      // Fallback: fetch from orders API and build locally
      try {
        var q2 = '/api/orders?limit=5000' + (range === 'today' ? '&range=today' : '');
        var data = await _fetch(q2);
        var orders = Array.isArray(data) ? data : (data.orders || []);
        var headers = ['Order ID', 'Date', 'Customer', 'Phone', 'Table', 'Items', 'Amount (₹)', 'Payment Method', 'Payment Status', 'Status', 'Source', 'Waiter'];
        var rows = orders.map(function (o) {
          return [
            o.order_id || o.orderId || '',
            o.created_at ? new Date(o.created_at).toLocaleString('en-IN') : '',
            o.customer || '',
            o.phone || '',
            o.table || '',
            o.items || '',
            o.amount || 0,
            o.payment_method || '',
            o.paymentStatus || '',
            o.status || '',
            o.source || '',
            o.waiter || '',
          ];
        });
        _download(_buildCSV(headers, rows), 'orders-' + _rangeLabel(range, date) + '.csv');
      } catch (e2) {
        _err('exportOrders fallback failed:', e2);
        throw e2;
      }
    }
  }

  // ── Export: Excel-compatible (TSV as .xlsx alternative) ──────────────────
  //    For true .xlsx without a library we generate a TSV with .csv extension
  //    and advise users to open in Excel. When SheetJS is available on the page
  //    (loaded by another module), we use it for native .xlsx.

  async function exportExcel(type, range, date) {
    range = range || 'today';
    type  = type  || 'sales';
    _log('exportExcel type=' + type + ' range=' + range);

    // If SheetJS (XLSX library) is available on the page, use it
    if (typeof XLSX !== 'undefined') {
      return _exportExcelNative(type, range, date);
    }

    // Fallback: generate CSV with .csv extension — opens fine in Excel
    _log('SheetJS not found — falling back to CSV format (opens in Excel)');
    return exportCSV(type, range, date);
  }

  async function _exportExcelNative(type, range, date) {
    // Uses SheetJS (xlsx) if available
    try {
      var wb  = XLSX.utils.book_new();

      if (type === 'sales') {
        var d = await _fetchReports(range, date);
        // Summary sheet
        var summaryData = [
          ['TableFlow — Sales Report'],
          ['Period: ' + _tsLabel(range, date)],
          ['Generated: ' + new Date().toLocaleString('en-IN')],
          [],
          ['Metric', 'Value'],
          ['Total Revenue (₹)', d.revenue || 0],
          ['Total Orders',       d.orders || 0],
          ['Avg Order Value (₹)', d.aov || 0],
          ['Online Revenue (₹)', d.online || 0],
          ['Cash Revenue (₹)',   d.cash || 0],
        ];
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summaryData), 'Summary');

        // Trend sheet
        if (d.trendLabels && d.trend) {
          var trendData = [['Period', 'Revenue (₹)', 'Orders']].concat(
            d.trendLabels.map(function (l, i) { return [l, d.trend[i] || 0, d.ordersTrend ? (d.ordersTrend[i] || 0) : '']; })
          );
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(trendData), 'Trend');
        }

        // Top Items sheet
        if (d.topItems && d.topItems.length) {
          var itemData = [['Item', 'Orders', 'Est. Revenue (₹)']].concat(
            d.topItems.map(function (i) { return [i.name, i.count || 0, i.rev || 0]; })
          );
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(itemData), 'Top Items');
        }
      } else {
        // For other types, generate single sheet from CSV data
        var csvContent = await _generateCSVData(type, range, date);
        var rows = csvContent.split('\r\n').map(function (r) { return r.split(','); });
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), type);
      }

      XLSX.writeFile(wb, type + '-' + _rangeLabel(range, date) + '.xlsx');
      _log('Excel file generated: ' + type + '-' + _rangeLabel(range, date) + '.xlsx');
    } catch (e) {
      _err('exportExcelNative failed:', e);
      throw e;
    }
  }

  // ── Export: PDF (print dialog) ────────────────────────────────────────────
  //    Generates an in-memory print-ready HTML page and opens the browser's
  //    print dialog. The user selects "Save as PDF" from the print dialog.
  //    This requires no PDF library and works in all browsers.

  async function exportPDF(range, date) {
    range = range || 'today';
    _log('exportPDF range=' + range);
    try {
      var d = await _fetchReports(range, date);
      var html = _buildPrintHTML(d, range, date);
      var win = window.open('', '_blank', 'width=900,height=700');
      if (!win) {
        _err('Could not open print window — popup may be blocked.');
        return;
      }
      win.document.write(html);
      win.document.close();
      // Give the window time to render, then trigger print
      win.onload = function () { win.print(); };
      setTimeout(function () { try { win.print(); } catch (_) {} }, 600);
    } catch (e) {
      _err('exportPDF failed:', e);
      throw e;
    }
  }

  function _buildPrintHTML(d, range, date) {
    var period  = _tsLabel(range, date);
    var genTime = new Date().toLocaleString('en-IN');

    // Build top items rows
    var itemRows = '';
    (d.topItems || []).forEach(function (item, i) {
      itemRows += '<tr>' +
        '<td style="padding:6px 12px">' + (i + 1) + '. ' + (item.name || '') + '</td>' +
        '<td style="padding:6px 12px;text-align:right">' + (item.count || 0) + '</td>' +
        '<td style="padding:6px 12px;text-align:right">₹' + (item.rev || 0).toLocaleString('en-IN') + '</td>' +
        '</tr>';
    });

    // Payment breakdown rows
    var payRows = '';
    if (d.online !== undefined) {
      payRows += '<tr><td style="padding:6px 12px">Online (UPI/Card)</td>' +
        '<td style="padding:6px 12px;text-align:right">₹' + (d.online || 0).toLocaleString('en-IN') + '</td></tr>';
      payRows += '<tr><td style="padding:6px 12px">Cash</td>' +
        '<td style="padding:6px 12px;text-align:right">₹' + (d.cash || 0).toLocaleString('en-IN') + '</td></tr>';
    }

    return '<!DOCTYPE html><html><head><meta charset="utf-8">' +
      '<title>TableFlow — Sales Report (' + period + ')</title>' +
      '<style>' +
        'body { font-family: -apple-system, Arial, sans-serif; margin: 32px; color: #1e1e2e; }' +
        'h1 { font-size: 22px; margin: 0 0 4px; color: #7C3AED; }' +
        '.sub { color: #888; font-size: 13px; margin-bottom: 28px; }' +
        '.kpi-row { display: flex; gap: 16px; margin-bottom: 28px; flex-wrap: wrap; }' +
        '.kpi { background: #f5f3ff; border-radius: 10px; padding: 16px 20px; min-width: 140px; }' +
        '.kpi-label { font-size: 11px; color: #7C3AED; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px; }' +
        '.kpi-val { font-size: 22px; font-weight: 700; color: #1e1e2e; }' +
        'table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }' +
        'th { background: #7C3AED; color: #fff; padding: 8px 12px; text-align: left; font-size: 12px; }' +
        'td { border-bottom: 1px solid #ede9fe; font-size: 13px; }' +
        'tr:last-child td { border-bottom: none; }' +
        '.section { margin-bottom: 28px; }' +
        '.section-title { font-size: 14px; font-weight: 700; color: #7C3AED; margin-bottom: 10px; border-bottom: 2px solid #ede9fe; padding-bottom: 4px; }' +
        '.footer { font-size: 11px; color: #aaa; margin-top: 32px; border-top: 1px solid #ede9fe; padding-top: 10px; }' +
        '@media print { body { margin: 16px; } }' +
      '</style></head><body>' +
      '<h1>TableFlow — Sales Report</h1>' +
      '<div class="sub">Period: ' + period + ' &nbsp;|&nbsp; Generated: ' + genTime + '</div>' +

      '<div class="kpi-row">' +
        '<div class="kpi"><div class="kpi-label">Revenue</div><div class="kpi-val">₹' + (d.revenue || 0).toLocaleString('en-IN') + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Orders</div><div class="kpi-val">' + (d.orders || 0) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Avg Order Value</div><div class="kpi-val">₹' + (d.aov || 0).toLocaleString('en-IN') + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Online Revenue</div><div class="kpi-val">₹' + (d.online || 0).toLocaleString('en-IN') + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Cash Revenue</div><div class="kpi-val">₹' + (d.cash || 0).toLocaleString('en-IN') + '</div></div>' +
      '</div>' +

      (payRows ? '<div class="section"><div class="section-title">Payment Breakdown</div>' +
        '<table><thead><tr><th>Method</th><th style="text-align:right">Amount</th></tr></thead><tbody>' + payRows + '</tbody></table></div>' : '') +

      (itemRows ? '<div class="section"><div class="section-title">Top Selling Items</div>' +
        '<table><thead><tr><th>#&nbsp;Item</th><th style="text-align:right">Orders</th><th style="text-align:right">Est. Revenue</th></tr></thead>' +
        '<tbody>' + itemRows + '</tbody></table></div>' : '') +

      '<div class="footer">TableFlow POS &nbsp;|&nbsp; This report is generated from live order data &nbsp;|&nbsp; GST figures, if any, are estimates only.</div>' +
      '</body></html>';
  }

  // ── Export: Staff analytics CSV ───────────────────────────────────────────

  async function exportStaff(range, date) {
    range = range || 'today';
    _log('exportStaff range=' + range);
    try {
      var q = '/api/staff/analytics?range=' + range + (date ? '&date=' + date : '');
      var d = await _fetch(q);
      var waiters = d.waiters || d.staff || [];
      var headers = ['Staff Name', 'Role', 'Orders Handled', 'Revenue Generated (₹)', 'Settlements', 'Cancellations'];
      var rows = waiters.map(function (s) {
        return [s.name || '', s.role || '', s.ordersCreated || 0, s.revenue || s.amount || 0, s.settled || 0, s.cancelled || 0];
      });
      _download(_buildCSV(headers, rows), 'staff-' + _rangeLabel(range, date) + '.csv');
    } catch (e) {
      _err('exportStaff failed:', e);
      throw e;
    }
  }

  // ── Status ────────────────────────────────────────────────────────────────

  var _exportCount = 0;

  function status() {
    return {
      exportCount:  _exportCount,
      xlsxAvail:    typeof XLSX !== 'undefined',
      apiBase:      _apiBase(),
    };
  }

  // ── Wrap public methods to count exports ──────────────────────────────────

  function _track(fn) {
    return async function () {
      _exportCount++;
      return fn.apply(null, arguments);
    };
  }

  // ── Public API ────────────────────────────────────────────────────────────

  var ReportingEngine = {
    exportCSV:      _track(exportCSV),
    exportExcel:    _track(exportExcel),
    exportPDF:      _track(exportPDF),
    exportPayments: _track(exportPayments),
    exportTax:      _track(exportTax),
    exportOrders:   _track(exportOrders),
    exportStaff:    _track(exportStaff),
    status:         status,
  };

  global.ReportingEngine = ReportingEngine;
  _log('Module loaded — Phase 7J.9.');

})(window);
