// ═══════════════════════════════════════════════════════════════════════════
//  intelligence/intelligence.js — TableFlow Phase 7J.1
//  Intelligence Module — Analytics, CRM & Reporting Engine
//
//  ARCHITECTURE (Phase 7J.1):
//    This module is FULLY INDEPENDENT of dashboard.js.
//    All data comes exclusively through shared/analytics-api.js.
//    Zero dependency on dashboard DOM, state variables, or runtime arrays.
//
//  Responsibilities:
//    • CRM — customer profiles, lifetime value, visit history
//    • Reports — revenue analytics, charts, KPI cards
//    • Realtime sync — auto-refresh via EventBus/BroadcastChannel
//
//  Data flow:
//    MongoDB/API → AnalyticsAPI (shared cache layer) → Intelligence UI
//
//  Dependencies (load order in intelligence.html):
//    1. intelligence-guard.js  (auth gate — first, throws on bad role)
//    2. shared/eventbus.js
//    3. shared/auth.js
//    4. shared/api.js
//    5. shared/analytics-api.js   ← Phase 7J.1 shared data layer
//    6. shared/broadcast-sync.js
//    7. intelligence.js           (this file)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

// ─── Bootstrap ───────────────────────────────────────────────────────────────

window.addEventListener('DOMContentLoaded', function () {
  // Auth is already guaranteed by intelligence-guard.js (throws+redirects on bad session).
  // Secondary check for belt-and-suspenders.
  var token = localStorage.getItem('tf_token') ||
              localStorage.getItem('authToken') ||
              localStorage.getItem('token');
  if (!token) {
    window.location.replace('../login/login.html');
    return;
  }

  // Phase 7J.1: Initialize AnalyticsAPI listeners (auto-binds to eventBus)
  // AnalyticsAPI self-initializes on load; nothing extra needed here.

  // Phase 7J.3: Subscribe RevenueEngine to the active revenue page so it
  // auto-refreshes cards whenever new data arrives.
  if (typeof RevenueEngine !== 'undefined') {
    RevenueEngine.subscribe(function (state) {
      var pg = document.getElementById('page-revenue');
      if (pg && pg.classList.contains('active')) {
        _renderRevenuePage(state);
      }
    });
  }

  // Boot the UI
  _initUI();
  _attachRealtimeListeners();

  console.log('[Intelligence] ✅ Module booted — Phase 7J.3 Revenue Engine integrated.');
});

// ─── UI Init ─────────────────────────────────────────────────────────────────

function _initUI() {
  // Default to Customers page
  showPage('customers');
  // Set today's date on the reports date picker
  var dateInput = document.getElementById('rpt-custom-date');
  if (dateInput) dateInput.value = _todayStr();
}

// ─── Realtime listeners ───────────────────────────────────────────────────────
// Intelligence listens for order/payment events (via BroadcastSync from other panels)
// and schedules lightweight debounced refreshes. AnalyticsAPI handles cache invalidation.

function _attachRealtimeListeners() {
  if (typeof eventBus === 'undefined') {
    console.warn('[Intelligence][Realtime] eventBus not available — realtime sync disabled. Manual refresh still works.');
    return;
  }

  // Revenue/report-affecting events → refresh active reports view
  ['PAYMENT_SUCCESS', 'ORDER_PREPARED', 'ORDER_CANCELLED', 'CONFIG_UPDATED'].forEach(function (evt) {
    eventBus.on(evt, function (payload) {
      console.log('[Intelligence][Realtime] ← [' + evt + '] — scheduling reports refresh', payload);
      _debounceRefreshReports();
    });
  });

  // CRM-affecting events → refresh active customers view
  ['ORDER_CREATED', 'ORDER_UPDATED', 'PAYMENT_SUCCESS', 'CUSTOMER_CREATED', 'CUSTOMER_UPDATED', 'CUSTOMER_REPEAT_VISIT'].forEach(function (evt) {
    eventBus.on(evt, function (payload) {
      console.log('[Intelligence][Realtime] ← [' + evt + '] — scheduling CRM refresh', payload);
      _debounceRefreshCRM();
    });
  });

  console.log('[Intelligence][Realtime] ✅ Inbound listeners attached.');
}

// ─── Debounced refresh helpers ────────────────────────────────────────────────

var _reportsRefreshTimer = null;
function _debounceRefreshReports() {
  if (_reportsRefreshTimer) return;
  _reportsRefreshTimer = setTimeout(function () {
    _reportsRefreshTimer = null;
    // AnalyticsAPI cache was already busted by its own event listener.
    // Re-render only if reports page is currently visible.
    var pg = document.getElementById('page-reports');
    if (pg && pg.classList.contains('active')) {
      console.log('[Intelligence][Realtime] Reports page active — reloading.');
      renderReportsPage(_rptRange);
    }
  }, 500);
}

var _crmRefreshTimer = null;
function _debounceRefreshCRM() {
  if (_crmRefreshTimer) return;
  _crmRefreshTimer = setTimeout(function () {
    _crmRefreshTimer = null;
    // AnalyticsAPI cache was already busted. Re-render if on customers page.
    var pg = document.getElementById('page-customers');
    if (pg && pg.classList.contains('active')) {
      console.log('[Intelligence][Realtime] Customers page active — reloading.');
      _crmLoaded = false; // force re-fetch from AnalyticsAPI (cache is fresh-busted)
    if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateCustomerIntelligence) {
      AnalyticsAPI.invalidateCustomerIntelligence(); // Phase 7J.4: bust intelligence caches too
    }
      initCustomersPage();
    }
  }, 500);
}

// ─── Page routing ─────────────────────────────────────────────────────────────

function showPage(name) {
  document.querySelectorAll('.page').forEach(function (p) { p.classList.remove('active'); });
  document.querySelectorAll('.sidebar-nav-btn').forEach(function (b) { b.classList.remove('active'); });
  var page = document.getElementById('page-' + name);
  var btn  = document.getElementById('nav-' + name);
  if (page) page.classList.add('active');
  if (btn)  btn.classList.add('active');

  if (name === 'customers') initCustomersPage();
  if (name === 'reports')   initReportsPage();
  // Phase 7J.3: Revenue page is powered by RevenueEngine
  if (name === 'revenue')   initRevenuePage();
  // Phase 7J.5: Item Intelligence Engine
  if (name === 'items')     initItemsPage();
}

// ─── Sidebar (mobile) ─────────────────────────────────────────────────────────

function toggleSidebar() {
  document.getElementById('main-sidebar').classList.toggle('drawer-open');
  document.getElementById('sidebar-overlay').classList.toggle('open');
  document.getElementById('hamburger-btn').classList.toggle('open');
}
function closeSidebar() {
  document.getElementById('main-sidebar').classList.remove('drawer-open');
  document.getElementById('sidebar-overlay').classList.remove('open');
  document.getElementById('hamburger-btn').classList.remove('open');
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function _todayStr() {
  var d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

// ═══════════════════════════════════════════════════════════════════════════
//  CRM — Customer Intelligence
//  Phase 7J.1: All data via AnalyticsAPI.fetchCustomers()
// ═══════════════════════════════════════════════════════════════════════════

var CRM_CUSTOMERS = [];
var CRM_AVATAR_COLORS = ['#7C3AED','#3B82F6','#10B981','#F59E0B','#EF4444','#8B5CF6','#06B6D4'];
var _crmFilter  = 'all';
var _crmSearch  = '';
var _crmLoaded  = false;
var _crmLoading = false;

async function initCustomersPage() {
  if (_crmLoading) return;
  if (_crmLoaded)  { renderCrmTable(); return; }

  _crmLoading = true;
  _setCrmLoadingState(true);

  try {
    // Phase 7J.1: Use shared AnalyticsAPI — never fetch directly
    // Phase 7J.4: Use enriched Customer Intelligence endpoint
    // Falls back to legacy fetchCustomers() if unavailable.
    var data;
    try {
      data = await AnalyticsAPI.fetchCustomerIntelligence();
    } catch (_e) {
      console.warn('[Intelligence][CRM] fetchCustomerIntelligence unavailable, falling back');
      data = await AnalyticsAPI.fetchCustomers();
    }

    CRM_CUSTOMERS = (data.customers || []).map(function (c, i) {
      return {
        id:              c.id || ('C' + String(i + 1).padStart(3, '0')),
        name:            c.name  || 'Guest',
        phone:           c.phone || '',
        orders:          c.total_orders    || 0,
        spend:           c.lifetime_spend  || 0,
        last:            c.last_visit      || null,
        first:           c.first_visit     || null,
        type:            c.type            || 'New',
        favs:            c.favs            || [],
        fav_items:       c.fav_items       || [],
        fav_categories:  c.fav_categories  || [],
        pay:             c.pay             || 'Cash',
        freq:            c.frequency       || (
                           c.total_orders === 1 ? 'First visit'
                         : c.total_orders <= 3  ? 'Occasional'
                         : c.total_orders <= 8  ? '1x / week'
                         :                        '2-3x / week'),
        loyalty_score:   c.loyalty_score   || 0,
        avg_order_value: c.avg_order_value || 0,
        days_since_last: c.days_since_last != null ? c.days_since_last : null,
        peak_visit_time: c.peak_visit_time || null,
      };
    });

    var stats = data.stats || {};
    var el;
    el = document.getElementById('crm-stat-total');  if (el) el.textContent = stats.total  != null ? stats.total  : CRM_CUSTOMERS.length;
    el = document.getElementById('crm-stat-repeat'); if (el) el.textContent = stats.repeat != null ? stats.repeat : CRM_CUSTOMERS.filter(function (c) { return c.orders > 1; }).length;
    el = document.getElementById('crm-stat-vip');    if (el) el.textContent = stats.vip    != null ? stats.vip    : CRM_CUSTOMERS.filter(function (c) { return c.type === 'VIP'; }).length;

    var avg = stats.avgSpend != null
      ? stats.avgSpend
      : (CRM_CUSTOMERS.length
        ? Math.round(CRM_CUSTOMERS.reduce(function (s, c) { return s + c.spend; }, 0) / CRM_CUSTOMERS.length)
        : 0);
    el = document.getElementById('crm-stat-avg'); if (el) el.textContent = '₹' + avg.toLocaleString('en-IN');

    // Phase 7H.11: Enrich with local CustomerIntelligenceEngine stats (Top Paying, Repeat Revenue %)
    if (typeof CustomerIntelligenceEngine !== 'undefined') {
      try {
        var localStats = CustomerIntelligenceEngine.getStats();
        var topEl      = document.getElementById('crm-stat-top-name');
        var topSpendEl = document.getElementById('crm-stat-top-spend');
        var repRevEl   = document.getElementById('crm-stat-repeat-rev');
        if (topEl && localStats.topPaying) {
          topEl.textContent = localStats.topPaying.name || '—';
          if (topSpendEl) topSpendEl.textContent = '₹' + (localStats.topPaying.totalSpent || 0).toLocaleString('en-IN') + ' lifetime';
        } else if (topEl) {
          topEl.textContent = '—';
        }
        if (repRevEl) repRevEl.textContent = (localStats.repeatRevenuePct || 0) + '%';
        console.log('[Intelligence][CRM] Local CustomerIntelligenceEngine stats applied:', localStats.total, 'profiles');
      } catch (_ciErr) {
        console.warn('[Intelligence][CRM] CustomerIntelligenceEngine.getStats() failed:', _ciErr);
      }
    }

    _crmLoaded = true;
  } catch (err) {
    console.error('[Intelligence][CRM] Failed to load customers:', err);
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('SYNC_FAILURE', { reason: 'Intelligence CRM: ' + err.message });
    }
    _setCrmErrorState();
  } finally {
    _crmLoading = false;
  }

  renderCrmTable();
}

function _setCrmLoadingState(show) {
  var tbody = document.getElementById('crm-tbody');
  if (!tbody || !show) return;
  tbody.innerHTML =
    '<tr><td colspan="9" style="text-align:center;padding:40px;color:var(--text-dim)">' +
    '<div class="spinner" style="margin:0 auto 14px"></div>' +
    '<div style="font-size:13px">Loading customers…</div>' +
    '</td></tr>';
}

function _setCrmErrorState() {
  var tbody = document.getElementById('crm-tbody');
  if (!tbody) return;
  tbody.innerHTML =
    '<tr><td colspan="9" style="text-align:center;padding:40px;color:var(--text-dim);font-size:13px">' +
    '⚠️ Could not load customers. Check your connection and try again.' +
    '</td></tr>';
}

function setCrmFilter(filter, el) {
  _crmFilter = filter;
  document.querySelectorAll('.crm-pill').forEach(function (p) { p.classList.remove('active'); });
  if (el) el.classList.add('active');
  renderCrmTable();
}

function filterCustomers(q) {
  _crmSearch = q.trim().toLowerCase();
  renderCrmTable();
}

function renderCrmTable() {
  var rows = CRM_CUSTOMERS;
  if (_crmFilter === 'New')     rows = rows.filter(function (c) { return c.type === 'New'; });
  if (_crmFilter === 'Regular') rows = rows.filter(function (c) { return c.type === 'Regular'; });
  if (_crmFilter === 'VIP')     rows = rows.filter(function (c) { return c.type === 'VIP'; });
  if (_crmFilter === 'high')    rows = rows.filter(function (c) { return c.spend >= 5000; });
  if (_crmSearch) {
    var q = _crmSearch;
    rows = rows.filter(function (c) {
      return c.name.toLowerCase().includes(q) || c.phone.includes(q);
    });
  }

  var tbody = document.getElementById('crm-tbody');
  if (!tbody) return;

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;padding:40px;color:var(--text-dim);font-size:13px">No customers match your filter.</td></tr>';
    return;
  }

  tbody.innerHTML = rows.map(function (c, i) {
    var color     = CRM_AVATAR_COLORS[i % CRM_AVATAR_COLORS.length];
    var badgeClass = c.type === 'VIP' ? 'vip' : c.type === 'New' ? 'new' : 'regular';
    var badgeIcon  = c.type === 'VIP' ? '⭐' : c.type === 'New' ? '🆕' : '🔁';
    // Phase 7J.4: loyalty progress bar
    var loyalty = c.loyalty_score || 0;
    var loyColor = loyalty >= 70 ? 'var(--violet)' : loyalty >= 40 ? '#3B82F6' : 'var(--text-dim)';
    var loyBar = '<div style="display:flex;align-items:center;gap:5px">' +
      '<div style="flex:1;height:3px;background:rgba(255,255,255,0.08);border-radius:3px;overflow:hidden">' +
      '<div style="width:' + loyalty + '%;height:100%;background:' + loyColor + ';border-radius:3px"></div>' +
      '</div><span style="font-size:10px;color:' + loyColor + ';font-weight:700">' + loyalty + '</span>' +
      '</div>';
    var lastDate   = c.last ? new Date(c.last).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—';

    // Phase 7H.11: enrich with local CustomerIntelligenceEngine profile
    var _localProfile = (typeof CustomerIntelligenceEngine !== 'undefined')
      ? CustomerIntelligenceEngine.lookup(c.phone, c.name) : null;
    var avgOrder  = _localProfile ? _localProfile.avgOrderValue : (c.avg_order_value || 0);
    var favItem   = _localProfile && _localProfile.favoriteItems && _localProfile.favoriteItems[0]
      ? _localProfile.favoriteItems[0].name + (_localProfile.favoriteItems[0].count > 1 ? ' ×' + _localProfile.favoriteItems[0].count : '')
      : (c.fav_items && c.fav_items[0] ? (typeof c.fav_items[0] === 'object' ? c.fav_items[0].name : c.fav_items[0]) : '—');
    var riskFlags = _localProfile ? (_localProfile.riskFlags || []) : [];
    var riskCell  = riskFlags.length
      ? '<span style="font-size:10px;font-weight:700;color:#f87171;background:rgba(220,38,38,0.1);padding:2px 7px;border-radius:6px;border:1px solid rgba(220,38,38,0.25)">⚠ ' + riskFlags.length + ' flag' + (riskFlags.length > 1 ? 's' : '') + '</span>'
      : '<span style="font-size:11px;color:var(--text-dim)">—</span>';
    // Use local customerType if richer
    if (_localProfile && _localProfile.customerType) {
      var lt = _localProfile.customerType;
      badgeClass = lt === 'VIP' ? 'vip' : lt === 'New' ? 'new' : lt === 'Risky' ? 'risky' : 'regular';
      badgeIcon  = lt === 'VIP' ? '⭐' : lt === 'New' ? '🆕' : lt === 'Risky' ? '⚠️' : '🔁';
    }

    return '<tr onclick="openCrmDrawer(\'' + c.id + '\')">' +
      '<td><div style="display:flex;align-items:center;gap:12px">' +
      '<div style="width:36px;height:36px;border-radius:12px;background:' + color + ';display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:800;color:#fff;flex-shrink:0">' + c.name.charAt(0) + '</div>' +
      '<div><div class="crm-name-cell">' + c.name + '</div><div class="crm-name-sub">' + c.id + '</div></div>' +
      '</div></td>' +
      '<td class="crm-dim">' + c.phone + '</td>' +
      '<td style="font-weight:700">' + c.orders + '</td>' +
      '<td class="crm-mono">₹' + c.spend.toLocaleString('en-IN') + '</td>' +
      '<td class="crm-mono" style="font-size:12px">₹' + (avgOrder || 0).toLocaleString('en-IN') + '</td>' +
      '<td style="font-size:11px;color:var(--text-dim);max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + favItem + '">' + favItem + '</td>' +
      '<td class="crm-dim">' + lastDate + '</td>' +
      '<td><span class="crm-badge ' + badgeClass + '">' + badgeIcon + ' ' + ((_localProfile && _localProfile.customerType) || c.type) + '</span></td>' +
      '<td>' + riskCell + '</td>' +
      '</tr>';
  }).join('');
}

async function openCrmDrawer(id) {
  var c = CRM_CUSTOMERS.find(function (x) { return x.id === id; });
  if (!c) return;

  var idx   = CRM_CUSTOMERS.indexOf(c);
  var color = CRM_AVATAR_COLORS[idx % CRM_AVATAR_COLORS.length];

  var avatarEl = document.getElementById('crm-drawer-avatar');
  var nameEl   = document.getElementById('crm-drawer-name');
  var phoneEl  = document.getElementById('crm-drawer-phone');
  if (avatarEl) { avatarEl.textContent = c.name.charAt(0); avatarEl.style.background = 'linear-gradient(135deg,' + color + 'cc,' + color + ')'; }
  if (nameEl)  nameEl.textContent  = c.name;
  if (phoneEl) phoneEl.textContent = c.phone;

  var badgeClass = c.type === 'VIP' ? 'vip' : c.type === 'New' ? 'new' : 'regular';
  var badgeIcon  = c.type === 'VIP' ? '⭐' : c.type === 'New' ? '🆕' : '🔁';
  var lastDate   = c.last
    ? new Date(c.last).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : '—';

  var drawerBody = document.getElementById('crm-drawer-body');
  if (drawerBody) {
    // Phase 7H.11: load local CIE profile for enrichment
    var _localP = (typeof CustomerIntelligenceEngine !== 'undefined')
      ? CustomerIntelligenceEngine.lookup(c.phone, c.name) : null;

    var _localAvgOrder  = _localP ? _localP.avgOrderValue  : (c.avg_order_value || 0);
    var _localFavItems  = (_localP && _localP.favoriteItems && _localP.favoriteItems.length) ? _localP.favoriteItems : null;
    var _localRiskFlags = _localP ? (_localP.riskFlags || []) : [];
    var _localTimeline  = _localP ? (_localP.activityTimeline || []) : [];
    var _localPayBeh    = _localP ? (_localP.paymentBehavior || {}) : {};

    // Risk flags block
    var riskBlock = '';
    if (_localRiskFlags.length) {
      var riskLabels = { excessive_refunds: '↩ Excessive Refunds', reprint_abuse: '🖨️ Reprint Abuse', unpaid_orders: '💸 Unpaid Orders', cancellation_abuse: '❌ Cancellation Abuse' };
      riskBlock = '<div class="crm-drawer-section">' +
        '<div class="crm-drawer-section-title">⚠️ Risk Flags</div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:6px">' +
        _localRiskFlags.map(function(f) {
          return '<span style="font-size:11px;font-weight:700;color:#f87171;background:rgba(220,38,38,0.1);padding:3px 10px;border-radius:8px;border:1px solid rgba(220,38,38,0.25)">' + (riskLabels[f] || f) + '</span>';
        }).join('') + '</div></div>';
    }

    // Payment behavior block
    var payBehBlock = '';
    if (_localP && (_localPayBeh.cashCount || _localPayBeh.upiCount || _localPayBeh.refundCount || _localPayBeh.reprintCount)) {
      payBehBlock = '<div class="crm-drawer-section">' +
        '<div class="crm-drawer-section-title">Payment Behaviour</div>' +
        '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">' +
        _pbTile('Cash', _localPayBeh.cashCount || 0, 'var(--text-dim)') +
        _pbTile('UPI/Card', _localPayBeh.upiCount || 0, '#60a5fa') +
        _pbTile('Split', _localPayBeh.splitCount || 0, '#a78bfa') +
        _pbTile('Refunds', _localPayBeh.refundCount || 0, '#f87171') +
        _pbTile('Reprints', _localPayBeh.reprintCount || 0, '#fbbf24') +
        _pbTile('Unpaid', _localPayBeh.unpaidCount || 0, '#f87171') +
        '</div></div>';
    }

    // Activity timeline block
    var timelineBlock = '';
    if (_localTimeline.length) {
      timelineBlock = '<div class="crm-drawer-section">' +
        '<div class="crm-drawer-section-title">Activity Timeline</div>' +
        '<div style="display:flex;flex-direction:column;gap:6px">' +
        _localTimeline.slice(0, 10).map(function(ev) {
          var d = ev.ts ? new Date(ev.ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
          return '<div style="display:flex;align-items:center;gap:10px;padding:7px 10px;background:rgba(167,139,250,0.05);border:1px solid rgba(167,139,250,0.1);border-radius:8px">' +
            '<span style="font-size:15px">' + (ev.icon || '📋') + '</span>' +
            '<div style="flex:1"><div style="font-size:12px;font-weight:600">' + (ev.label || '') + '</div>' +
            (d ? '<div style="font-size:10px;color:var(--text-dim)">' + d + '</div>' : '') + '</div>' +
            (ev.amount ? '<div style="font-size:12px;font-weight:700;color:var(--emerald)">₹' + ev.amount.toLocaleString('en-IN') + '</div>' : '') +
            '</div>';
        }).join('') + '</div></div>';
    }

    // Determine fav items source
    var _favSrc = _localFavItems || (c.fav_items && c.fav_items.length ? c.fav_items : null);

    drawerBody.innerHTML =
      '<div class="crm-drawer-section">' +
      '<div class="crm-drawer-section-title">Summary</div>' +
      '<div class="crm-stat-grid">' +
      '<div class="crm-stat-tile"><div class="crm-stat-tile-label">Total Orders</div><div class="crm-stat-tile-val">' + c.orders + '</div></div>' +
      '<div class="crm-stat-tile"><div class="crm-stat-tile-label">Lifetime Spend</div><div class="crm-stat-tile-val" style="font-size:16px;color:var(--violet)">₹' + c.spend.toLocaleString('en-IN') + '</div></div>' +
      '<div class="crm-stat-tile"><div class="crm-stat-tile-label">Avg Order Value</div><div class="crm-stat-tile-val" style="font-size:14px">&#8377;' + (_localAvgOrder || 0).toLocaleString('en-IN') + '</div></div>' +
      '<div class="crm-stat-tile"><div class="crm-stat-tile-label">Preferred Payment</div><div class="crm-stat-tile-val" style="font-size:14px">' + c.pay + '</div></div>' +
      '</div></div>' +
      '<div class="crm-drawer-section">' +
      '<div class="crm-drawer-section-title">Customer Type</div>' +
      '<div style="display:flex;align-items:center;gap:12px;padding:14px;background:rgba(237,233,254,0.4);border:1px solid rgba(167,139,250,0.2);border-radius:12px">' +
      '<span class="crm-badge ' + badgeClass + '" style="font-size:12px;padding:5px 14px">' + badgeIcon + ' ' + c.type + '</span>' +
      '<span style="font-size:12px;color:var(--text-dim)">Last visit: ' + lastDate + '</span>' +
      '</div></div>' +
      // Phase 7J.4: loyalty score block
      '<div class="crm-drawer-section"><div class="crm-drawer-section-title">Loyalty Score</div>' +
      '<div style="padding:12px;background:rgba(237,233,254,0.2);border:1px solid rgba(167,139,250,0.2);border-radius:12px">' +
      '<div style="display:flex;align-items:center;gap:8px">' +
      '<div style="flex:1;height:6px;background:rgba(255,255,255,0.08);border-radius:6px;overflow:hidden">' +
      '<div style="width:' + (c.loyalty_score||0) + '%;height:100%;background:' + (c.loyalty_score>=70?'var(--violet)':c.loyalty_score>=40?'#3B82F6':'var(--text-dim)') + ';border-radius:6px"></div>' +
      '</div><span style="font-size:11px;font-weight:700;color:var(--violet)">' + (c.loyalty_score||0) + ' / 100</span></div>' +
      (c.peak_visit_time ? '<div style="margin-top:8px;font-size:11px;color:var(--text-dim)">Peak time: ' + c.peak_visit_time + '</div>' : '') +
      '<div style="margin-top:6px;font-size:11px;color:var(--text-dim)">Frequency: ' + c.freq + '</div>' +
      '</div></div>' +
      riskBlock +
      payBehBlock +
      (_favSrc && _favSrc.length
        ? '<div class="crm-drawer-section"><div class="crm-drawer-section-title">Favourite Items</div><div>' +
          _favSrc.map(function (f) { var nm=(f && typeof f==='object') ? (f.name||'') : String(f||''); var ct=(f && typeof f==='object') ? (f.count||f.qty||1) : 1; if (!nm) return ''; return '<span class="crm-fav-chip">&#127997; ' + nm + (ct>1?' x'+ct:'') + '</span>'; }).filter(Boolean).join('') +
          '</div></div>'
        : (c.favs && c.favs.length
          ? '<div class="crm-drawer-section"><div class="crm-drawer-section-title">Favourite Items</div><div>' +
            c.favs.map(function (f) { return '<span class="crm-fav-chip">&#127997; ' + f + '</span>'; }).join('') +
            '</div></div>'
          : '')) +
      (c.fav_categories && c.fav_categories.length
        ? '<div class="crm-drawer-section"><div class="crm-drawer-section-title">Favourite Categories</div><div>' +
          c.fav_categories.slice(0,4).map(function(cat){ var nm=typeof cat==='object'?cat.name:cat; return '<span class="crm-fav-chip" style="background:rgba(59,130,246,0.1);border-color:rgba(59,130,246,0.2);color:#93c5fd">&#128194; ' + nm + '</span>'; }).join('') +
          '</div></div>'
        : '') +
      timelineBlock +
      '<div class="crm-drawer-section" id="crm-orders-section">' +
      '<div class="crm-drawer-section-title">Recent Orders</div>' +
      '<div id="crm-drawer-orders" style="text-align:center;padding:20px;color:var(--text-dim);font-size:12px">' +
      '<div class="spinner" style="margin:0 auto 8px;width:20px;height:20px"></div>Loading orders…</div>' +
      '</div>';
  }

  document.getElementById('crm-overlay').classList.add('open');
  document.getElementById('crm-drawer').classList.add('open');

  // Phase 7J.1: Fetch order history via AnalyticsAPI
  try {
    var custOrders = await AnalyticsAPI.fetchCustomerOrders(c.phone);
    var ordersEl = document.getElementById('crm-drawer-orders');
    if (!ordersEl) return;

    if (!custOrders.length) {
      ordersEl.innerHTML = '<div style="font-size:12px;color:var(--text-dim);text-align:center;padding:16px">No orders found for this customer.</div>';
      return;
    }
    ordersEl.innerHTML = custOrders.map(function (o) {
      var itemsStr = Array.isArray(o.items) ? o.items.map(function(it){ return typeof it==='object'?(it.name||it.item||''):String(it); }).join(', ') : (o.items||'').toString();
      return '<div class="crm-order-item">' +
        '<div class="crm-order-item-left">' +
        '<div class="crm-order-item-id">' + (o.id || o.order_id || '—') + '</div>' +
        '<div class="crm-order-item-label">' + itemsStr.slice(0, 40) + (itemsStr.length > 40 ? '…' : '') + '</div>' +
        '</div>' +
        '<div class="crm-order-item-amt">₹' + (o.amount || 0).toLocaleString('en-IN') + '</div>' +
        '</div>';
    }).join('') +
    '<div style="font-size:11px;color:var(--text-dim);margin-top:10px;text-align:center">' +
    'Showing ' + custOrders.length + ' of ' + c.orders + ' orders</div>';
  } catch (err) {
    var el = document.getElementById('crm-drawer-orders');
    if (el) el.innerHTML = '<div style="font-size:12px;color:var(--text-dim)">Could not load orders.</div>';
  }
}

function closeCrmDrawer() {
  document.getElementById('crm-overlay').classList.remove('open');
  document.getElementById('crm-drawer').classList.remove('open');
}

// ═══════════════════════════════════════════════════════════════════════════
//  REPORTS — Analytics & Revenue Intelligence
//  Phase 7J.1: All data via AnalyticsAPI.fetchReports()
// ═══════════════════════════════════════════════════════════════════════════

var _rptRange        = 'today';
var _rptInitialized  = false;
var _rptLoading      = false;

// ─── Phase 7J.9: Export handlers ──────────────────────────────────────────────
// Called by export buttons in the reports toolbar.
// Delegates all export logic to ReportingEngine (shared/reporting-engine.js).

var _rptExporting = false;

function rptExport(type) {
  if (_rptExporting) return;
  if (typeof ReportingEngine === 'undefined') {
    console.warn('[Intelligence][Export] ReportingEngine not loaded.');
    alert('Export engine not available. Please refresh the page.');
    return;
  }
  // Close the dropdown if open
  var menu = document.getElementById('rpt-export-menu');
  if (menu) menu.style.display = 'none';

  var statusEl = document.getElementById('rpt-export-status');
  var range    = _rptRange;
  var date     = null;
  if (range === 'custom') {
    var dateInput = document.getElementById('rpt-custom-date');
    date = dateInput ? dateInput.value : null;
  }

  _rptExporting = true;
  if (statusEl) statusEl.textContent = '⏳ Generating…';

  // Disable export buttons during export
  document.querySelectorAll('.rpt-export-btn').forEach(function (b) { b.disabled = true; });

  var exportPromise;
  switch (type) {
    case 'csv':       exportPromise = ReportingEngine.exportCSV('sales', range, date);    break;
    case 'excel':     exportPromise = ReportingEngine.exportExcel('sales', range, date);  break;
    case 'pdf':       exportPromise = ReportingEngine.exportPDF(range, date);             break;
    case 'payments':  exportPromise = ReportingEngine.exportPayments(range, date);        break;
    case 'tax':       exportPromise = ReportingEngine.exportTax(range, date);             break;
    case 'orders':    exportPromise = ReportingEngine.exportOrders(range, date);          break;
    case 'customers': exportPromise = ReportingEngine.exportCSV('customers', range, date); break;
    default:          exportPromise = ReportingEngine.exportCSV(type, range, date);
  }

  exportPromise
    .then(function () {
      if (statusEl) {
        statusEl.textContent = '✓ Done';
        setTimeout(function () { if (statusEl) statusEl.textContent = ''; }, 2500);
      }
    })
    .catch(function (err) {
      console.error('[Intelligence][Export] Failed:', err);
      if (statusEl) {
        statusEl.textContent = '⚠ Error';
        setTimeout(function () { if (statusEl) statusEl.textContent = ''; }, 3000);
      }
    })
    .finally(function () {
      _rptExporting = false;
      document.querySelectorAll('.rpt-export-btn').forEach(function (b) { b.disabled = false; });
    });
}

function rptToggleExportMenu(btn) {
  var menu = document.getElementById('rpt-export-menu');
  if (!menu) return;
  var visible = menu.style.display !== 'none';
  menu.style.display = visible ? 'none' : 'block';
  // Close when clicking outside
  if (!visible) {
    function _closeMenu(e) {
      if (!menu.contains(e.target) && e.target !== btn) {
        menu.style.display = 'none';
        document.removeEventListener('click', _closeMenu);
      }
    }
    setTimeout(function () { document.addEventListener('click', _closeMenu); }, 0);
  }
}

function initReportsPage() {
  if (!_rptInitialized) {
    _rptInitialized = true;
    var dateInput = document.getElementById('rpt-custom-date');
    if (dateInput) dateInput.value = _todayStr();
  }
  renderReportsPage(_rptRange);
}

function setRptRange(range, el, customVal) {
  document.querySelectorAll('.rpt-range-btn').forEach(function (b) { b.classList.remove('active'); });

  if (range === 'custom' && customVal) {
    _rptRange = 'custom';
    renderReportsPage('custom', customVal);
    return;
  }

  _rptRange = range;
  if (el) el.classList.add('active');
  renderReportsPage(range);
}

async function renderReportsPage(range, customDate) {
  if (_rptLoading) return;
  _rptLoading = true;

  _setReportsLoadingState();

  try {
    // Phase 7J.1: Use shared AnalyticsAPI — cache + dedup handled automatically
    var data = await AnalyticsAPI.fetchReports(range, customDate || null);
    _renderReportsUI(data);
  } catch (err) {
    console.error('[Intelligence][Reports] Failed:', err);
    var el = document.getElementById('rpt-sales-chart-wrap');
    if (el) el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-dim);font-size:13px">⚠️ Could not load report data.</div>';
  } finally {
    _rptLoading = false;
  }
}

function _setReportsLoadingState() {
  ['rpt-sales-chart-wrap','rpt-orders-chart-wrap','rpt-top-items-wrap','rpt-donut-wrap','rpt-status-block'].forEach(function (id) {
    var el = document.getElementById(id);
    if (!el) return;
    var h = (id.includes('donut') || id.includes('status')) ? '120' : '160';
    el.innerHTML = '<div style="height:' + h + 'px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
  });
}

function _renderReportsUI(d) {
  if (!d) return;

  // KPI cards
  var _s = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };
  _s('rpt-kpi-revenue',       '₹' + (d.revenue || 0).toLocaleString('en-IN'));
  _s('rpt-kpi-orders',        d.orders || 0);
  _s('rpt-kpi-aov',           '₹' + (d.aov || 0).toLocaleString('en-IN'));
  _s('rpt-kpi-split',         (d.onlinePct || 0) + '% / ' + (d.cashPct || 0) + '%');
  _s('rpt-kpi-revenue-delta', d.revDelta    || '—');
  _s('rpt-kpi-orders-delta',  d.ordersDelta || '—');
  _s('rpt-kpi-aov-delta',     d.aovDelta    || '—');
  _s('rpt-kpi-split-delta',   d.splitDelta  || '—');

  _renderSalesChart(d.trend || [], d.trendLabels || []);
  _renderOrdersChart(d.ordersTrend || [], d.trendLabels || []);
  _renderDonut(d.onlinePct || 0, d.cashPct || 0, d.onlineRev || 0, d.cashRev || 0);
  _renderTopItems(d.topItems || []);
  _renderDailyBlock(d);
  _renderWeeklyBlock(_rptRange, d);
  _renderStatusBlock(d.statusDist || {});

  var badge = document.getElementById('rpt-sales-chart-badge');
  if (badge) badge.textContent = (d.trendLabels || []).length ? d.trendLabels.length + ' data points' : 'No data';
  var sub = document.getElementById('rpt-sales-chart-sub');
  if (sub) sub.textContent = _rptRange === 'today' ? 'Hourly revenue today' : _rptRange === 'week' ? 'Daily revenue this week' : 'Daily revenue this month';
}

// ─── Chart renderers ──────────────────────────────────────────────────────────

function _renderSalesChart(trend, labels) {
  var el = document.getElementById('rpt-sales-chart-wrap');
  if (!el) return;
  if (!trend.length) {
    el.innerHTML = '<div style="height:160px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">No data for this period</div>';
    return;
  }
  var W = 560, H = 160, PAD = 32;
  var max = Math.max.apply(null, trend.concat([1]));
  var xStep = (W - PAD * 2) / (trend.length - 1 || 1);
  var pts = trend.map(function (v, i) {
    return (PAD + i * xStep) + ',' + (H - PAD - (v / max) * (H - PAD * 2));
  }).join(' ');
  var areaPts = PAD + ',' + (H - PAD) + ' ' + pts + ' ' + (PAD + (trend.length - 1) * xStep) + ',' + (H - PAD);
  var dotRadius = trend.length > 20 ? 0 : 3;

  var gridLines = [0.25, 0.5, 0.75, 1].map(function (f) {
    var y = H - PAD - (f * (H - PAD * 2));
    return '<line class="rpt-grid-line" x1="' + PAD + '" y1="' + y + '" x2="' + (W - PAD) + '" y2="' + y + '"/>';
  }).join('');

  var dots = dotRadius ? trend.map(function (v, i) {
    var cx = PAD + i * xStep;
    var cy = H - PAD - (v / max) * (H - PAD * 2);
    return '<circle cx="' + cx + '" cy="' + cy + '" r="' + dotRadius + '" fill="#7C3AED" class="rpt-chart-dot"/>';
  }).join('') : '';

  var step = Math.ceil(labels.length / 6);
  var axisLabels = labels.filter(function (_, i) {
    return i % step === 0 || i === 0 || i === labels.length - 1;
  }).map(function (l) {
    var origIdx = labels.indexOf(l);
    return '<text class="rpt-axis-label" x="' + (PAD + origIdx * xStep) + '" y="' + (H - 8) + '" text-anchor="middle">' + l + '</text>';
  }).join('');

  el.innerHTML =
    '<svg class="rpt-svg-chart" viewBox="0 0 ' + W + ' ' + H + '">' +
    '<defs><linearGradient id="lineGrad" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="#7C3AED" stop-opacity="0.25"/>' +
    '<stop offset="100%" stop-color="#7C3AED" stop-opacity="0"/>' +
    '</linearGradient></defs>' +
    gridLines +
    '<polygon points="' + areaPts + '" fill="url(#lineGrad)" class="rpt-chart-area-fill"/>' +
    '<polyline points="' + pts + '" class="rpt-chart-line" stroke="#7C3AED"/>' +
    dots + axisLabels + '</svg>';
}

function _renderOrdersChart(trend, labels) {
  var el = document.getElementById('rpt-orders-chart-wrap');
  if (!el) return;
  if (!trend.length) {
    el.innerHTML = '<div style="height:140px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">No data</div>';
    return;
  }
  var max = Math.max.apply(null, trend.concat([1]));
  el.innerHTML = '<div class="rpt-bar-wrap">' +
    trend.map(function (v, i) {
      var h = Math.max(4, (v / max) * 100);
      return '<div class="rpt-bar-col">' +
        '<div class="rpt-bar-val">' + (v || '') + '</div>' +
        '<div class="rpt-bar" style="height:' + h + '%;background:linear-gradient(180deg,#3B82F6,#2563EB)" title="' + (labels[i] || '') + ': ' + v + ' orders"></div>' +
        '<div class="rpt-bar-label">' + (labels[i] || '') + '</div>' +
        '</div>';
    }).join('') + '</div>';
}

function _renderDonut(onlinePct, cashPct, onlineRev, cashRev) {
  var el = document.getElementById('rpt-donut-wrap');
  if (!el) return;
  var R = 44, CX = 54, CY = 54, circ = 2 * Math.PI * R;
  var onlineD = circ * (onlinePct / 100);
  var cashD   = circ - onlineD;
  el.innerHTML =
    '<svg class="rpt-donut-svg" width="108" height="108" viewBox="0 0 108 108">' +
    '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="rgba(167,139,250,0.15)" stroke-width="12"/>' +
    '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="#7C3AED" stroke-width="12"' +
    ' stroke-dasharray="' + onlineD + ' ' + cashD + '" stroke-dashoffset="' + (circ * 0.25) + '" stroke-linecap="round"/>' +
    '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="#F59E0B" stroke-width="12"' +
    ' stroke-dasharray="' + cashD + ' ' + onlineD + '" stroke-dashoffset="' + (circ * 0.25 - onlineD) + '" stroke-linecap="round"/>' +
    '<text x="' + CX + '" y="' + (CY + 4) + '" text-anchor="middle" font-family="Plus Jakarta Sans,sans-serif" font-size="13" font-weight="800" fill="#1E1B4B">' + onlinePct + '%</text>' +
    '</svg>' +
    '<div class="rpt-donut-legend">' +
    '<div class="rpt-donut-legend-item"><div class="rpt-donut-swatch" style="background:#7C3AED"></div>' +
    '<span class="rpt-donut-legend-label">Online / UPI</span><span class="rpt-donut-legend-val">₹' + (onlineRev || 0).toLocaleString('en-IN') + '</span></div>' +
    '<div class="rpt-donut-legend-item"><div class="rpt-donut-swatch" style="background:#F59E0B"></div>' +
    '<span class="rpt-donut-legend-label">Cash</span><span class="rpt-donut-legend-val">₹' + (cashRev || 0).toLocaleString('en-IN') + '</span></div>' +
    '</div>';
}

function _renderTopItems(items) {
  var el = document.getElementById('rpt-top-items-wrap');
  if (!el) return;
  if (!items.length) {
    el.innerHTML = '<div style="height:140px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">No data</div>';
    return;
  }
  el.innerHTML = items.map(function (it, i) {
    return '<div class="rpt-item-row">' +
      '<div class="rpt-rank-num">' + (i + 1) + '</div>' +
      '<div style="font-size:12px;font-weight:600;color:var(--text);min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + it.name + '</div>' +
      '<div class="rpt-item-bar-bg"><div class="rpt-item-bar-fill" style="width:' + it.pct + '%"></div></div>' +
      '<div style="font-family:\'JetBrains Mono\',monospace;font-size:12px;font-weight:700;color:var(--violet);flex-shrink:0">₹' + it.rev.toLocaleString('en-IN') + '</div>' +
      '</div>';
  }).join('');
}

function _renderDailyBlock(d) {
  var aov = d.orders ? Math.round(d.revenue / d.orders) : 0;
  var _s = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };
  _s('rb-daily-rev',    '₹' + (d.revenue || 0).toLocaleString('en-IN'));
  _s('rb-daily-orders', d.orders || 0);
  _s('rb-daily-avg',    '₹' + aov.toLocaleString('en-IN'));
  _s('rb-daily-online', '₹' + (d.onlineRev || d.online || 0).toLocaleString('en-IN'));
  _s('rb-daily-cash',   '₹' + (d.cashRev   || d.cash   || 0).toLocaleString('en-IN'));
}

function _renderWeeklyBlock(range, d) {
  var labels = d.trendLabels || [];
  var trend  = d.trend || [];
  var maxIdx = trend.indexOf(Math.max.apply(null, trend));
  var minIdx = trend.indexOf(Math.min.apply(null, trend));
  var nonZero = trend.filter(function (v) { return v > 0; });
  var avgDaily = Math.round((d.revenue || 0) / (nonZero.length || 1));
  var _s = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };
  _s('rb-week-best',   labels[maxIdx] || '—');
  _s('rb-week-worst',  labels[minIdx] || '—');
  _s('rb-week-avg',    '₹' + avgDaily.toLocaleString('en-IN'));
  _s('rb-week-peak',   range === 'today' ? '12pm–2pm' : 'Friday');
  _s('rb-week-orders', d.orders || 0);
}

function _renderStatusBlock(statusDist) {
  var colors = { Paid: '#10B981', Confirmed: '#3B82F6', Pending: '#F59E0B', Cancelled: '#EF4444', Preparing: '#10B981', Prepared: '#10B981' };
  var total  = Object.values(statusDist).reduce(function (a, b) { return a + b; }, 0) || 1;
  var el = document.getElementById('rpt-status-block');
  if (!el) return;
  el.innerHTML = Object.entries(statusDist).map(function (pair) {
    var s = pair[0], n = pair[1];
    var color = colors[s] || 'var(--text-dim)';
    var pct = Math.round(n / total * 100);
    return '<div class="rpt-block-row">' +
      '<div style="display:flex;align-items:center;gap:8px">' +
      '<div class="rpt-status-dot" style="background:' + color + '"></div>' +
      '<span class="rpt-block-row-label">' + s + '</span></div>' +
      '<div style="display:flex;align-items:center;gap:10px">' +
      '<div style="width:60px;height:4px;background:rgba(167,139,250,0.15);border-radius:3px;overflow:hidden">' +
      '<div style="height:100%;width:' + pct + '%;background:' + color + ';border-radius:3px"></div></div>' +
      '<span class="rpt-block-row-val">' + n + '</span></div></div>';
  }).join('');
}

// ═══════════════════════════════════════════════════════════════════════════
//  REVENUE PAGE — Phase 7J.3 Revenue Analytics Engine
//
//  This page is EXCLUSIVELY powered by RevenueEngine (revenue-engine.js).
//  No revenue calculations happen here. The module only renders what the
//  engine delivers via its reactive state store.
//
//  Revenue cards:
//    Total Revenue, Completed Revenue, Pending Revenue, Cancelled Revenue
//  AOV metrics:
//    Average Order Value, Revenue per Table, AOV Delta
//  Payment mix:
//    Cash %, UPI %, Card %, Split Total, Online vs Offline
//  Trend chart:
//    Revenue trend with peak / low period annotation
// ═══════════════════════════════════════════════════════════════════════════

var _revRange       = 'today';
var _revInitialized = false;

function initRevenuePage() {
  if (!_revInitialized) {
    _revInitialized = true;
    // Ensure date input has today's value if present
    var di = document.getElementById('rev-custom-date');
    if (di) di.value = _todayStr();
  }
  _loadRevenuePage(_revRange);
}

function setRevRange(range, el, customVal) {
  document.querySelectorAll('.rev-range-btn').forEach(function (b) { b.classList.remove('active'); });
  _revRange = range;
  if (el) el.classList.add('active');
  if (range === 'custom' && customVal) {
    _loadRevenuePage('custom', customVal);
  } else {
    _loadRevenuePage(range);
  }
}

function _loadRevenuePage(range, date) {
  if (typeof RevenueEngine === 'undefined') {
    console.warn('[Intelligence][Revenue] RevenueEngine not loaded — cannot render revenue page.');
    _setRevenueErrorState('Revenue Engine not available.');
    return;
  }
  // Show loading skeleton
  _setRevenueLoadingState();
  // Delegate to RevenueEngine — subscriber in DOMContentLoaded will render
  RevenueEngine.load(range, date).catch(function (err) {
    console.error('[Intelligence][Revenue] Load failed:', err);
    _setRevenueErrorState(err.message);
  });
}

function _setRevenueLoadingState() {
  var ids = ['rev-kpi-total','rev-kpi-completed','rev-kpi-pending','rev-kpi-cancelled',
             'rev-kpi-aov','rev-kpi-per-table','rev-kpi-aov-delta',
             'rev-pay-cash','rev-pay-upi','rev-pay-card','rev-pay-split',
             'rev-pay-online-pct','rev-pay-cash-pct'];
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.textContent = '…';
  });
  var trendEl = document.getElementById('rev-trend-chart-wrap');
  if (trendEl) trendEl.innerHTML = '<div style="height:160px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
}

function _setRevenueErrorState(msg) {
  var trendEl = document.getElementById('rev-trend-chart-wrap');
  if (trendEl) trendEl.innerHTML = '<div style="height:160px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">⚠️ ' + (msg || 'Could not load revenue data.') + '</div>';
}

function _renderRevenuePage(state) {
  if (!state || state.loading) return;
  if (state.error) { _setRevenueErrorState(state.error); return; }

  var _s = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };
  var _fmt = typeof RevenueEngine !== 'undefined' ? RevenueEngine.formatCurrency : function (n) { return '₹' + (n || 0).toLocaleString('en-IN'); };
  var _delta = typeof RevenueEngine !== 'undefined' ? RevenueEngine.formatDelta : function (d) { return { text: d || '—', positive: null }; };

  // Revenue summary cards
  var sum = state.summary || {};
  _s('rev-kpi-total',      _fmt(sum.totalRevenue));
  _s('rev-kpi-completed',  _fmt(sum.completedRevenue));
  _s('rev-kpi-pending',    _fmt(sum.pendingRevenue));
  _s('rev-kpi-cancelled',  _fmt(sum.cancelledRevenue));

  // Delta badge
  var delta = _delta(sum.revDelta);
  var deltaEl = document.getElementById('rev-kpi-total-delta');
  if (deltaEl) {
    deltaEl.textContent = delta.text;
    deltaEl.style.color = delta.positive === false ? '#EF4444' : '#10B981';
  }

  // AOV metrics
  var aov = state.aov || {};
  _s('rev-kpi-aov',        _fmt(aov.aov));
  _s('rev-kpi-per-table',  _fmt(aov.revenuePerTable));
  var aovDelta = _delta(aov.aovDelta);
  var aovDeltaEl = document.getElementById('rev-kpi-aov-delta');
  if (aovDeltaEl) {
    aovDeltaEl.textContent = aovDelta.text;
    aovDeltaEl.style.color = aovDelta.positive === false ? '#EF4444' : '#10B981';
  }

  // Payment mix
  var pay = state.payments || {};
  _s('rev-pay-cash',        _fmt(pay.cashRevenue));
  _s('rev-pay-upi',         _fmt(pay.upiRevenue));
  _s('rev-pay-card',        _fmt(pay.cardRevenue));
  _s('rev-pay-split',       _fmt(pay.splitTotal));
  _s('rev-pay-online-pct',  (pay.onlinePct || 0) + '%');
  _s('rev-pay-cash-pct',    (pay.cashPct   || 0) + '%');

  // Peak / low trend annotation
  var tr = state.trends || {};
  _s('rev-trend-peak',      tr.peakPeriod || '—');
  _s('rev-trend-peak-val',  _fmt(tr.peakRevenue));
  _s('rev-trend-low',       tr.lowPeriod  || '—');
  _s('rev-trend-low-val',   _fmt(tr.lowRevenue));
  var gr = tr.growthRate;
  _s('rev-trend-growth',    gr !== null && gr !== undefined ? (gr >= 0 ? '+' : '') + gr + '%' : '—');

  // Trend chart (SVG)
  _renderRevenueTrendChart(tr.trend || [], tr.trendLabels || [], tr.peakRevenue);
}

function _renderRevenueTrendChart(trend, labels, peakRevenue) {
  var el = document.getElementById('rev-trend-chart-wrap');
  if (!el) return;
  if (!trend.length) {
    el.innerHTML = '<div style="height:160px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">No revenue data for this period</div>';
    return;
  }
  var W = 560, H = 160, PAD = 32;
  var max = Math.max.apply(null, trend.concat([1]));
  var xStep = (W - PAD * 2) / (trend.length - 1 || 1);

  var pts = trend.map(function (v, i) {
    return (PAD + i * xStep) + ',' + (H - PAD - (v / max) * (H - PAD * 2));
  }).join(' ');

  var areaPts = PAD + ',' + (H - PAD) + ' ' + pts + ' ' + (PAD + (trend.length - 1) * xStep) + ',' + (H - PAD);

  var gridLines = [0.25, 0.5, 0.75, 1].map(function (f) {
    var y = H - PAD - f * (H - PAD * 2);
    return '<line x1="' + PAD + '" y1="' + y + '" x2="' + (W - PAD) + '" y2="' + y + '" stroke="rgba(167,139,250,0.1)" stroke-dasharray="4,4"/>';
  }).join('');

  var dotRadius = trend.length > 20 ? 0 : 3;
  var dots = dotRadius ? trend.map(function (v, i) {
    var cx = PAD + i * xStep;
    var cy = H - PAD - (v / max) * (H - PAD * 2);
    var isPeak = v === peakRevenue && v > 0;
    return '<circle cx="' + cx + '" cy="' + cy + '" r="' + (isPeak ? 5 : dotRadius) + '" fill="' + (isPeak ? '#F59E0B' : '#7C3AED') + '"/>';
  }).join('') : '';

  var step = Math.ceil(labels.length / 6);
  var axisLabels = labels.filter(function (_, i) {
    return i % step === 0 || i === 0 || i === labels.length - 1;
  }).map(function (l, _, arr) {
    var origIdx = labels.indexOf(l);
    return '<text x="' + (PAD + origIdx * xStep) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="10" fill="rgba(100,80,160,0.7)" font-family="Plus Jakarta Sans,sans-serif">' + l + '</text>';
  }).join('');

  el.innerHTML =
    '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto">' +
    '<defs><linearGradient id="revLineGrad" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="#7C3AED" stop-opacity="0.22"/>' +
    '<stop offset="100%" stop-color="#7C3AED" stop-opacity="0"/>' +
    '</linearGradient></defs>' +
    gridLines +
    '<polygon points="' + areaPts + '" fill="url(#revLineGrad)"/>' +
    '<polyline points="' + pts + '" fill="none" stroke="#7C3AED" stroke-width="2" stroke-linejoin="round"/>' +
    dots + axisLabels + '</svg>';
}

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7J.5 — ITEM INTELLIGENCE ENGINE
//  Consumer UI for AnalyticsAPI.fetchItemIntelligence / fetchBestsellers /
//  fetchItemCategories / fetchModifierIntelligence / fetchComboIntelligence.
//
//  Architecture:
//    AnalyticsAPI (shared cache layer) → initItemsPage() → render helpers
//
//  Rules:
//    • Zero analytics calculations here — all data from AnalyticsAPI
//    • async / debounced refreshes — never blocks dashboard runtime
//    • Enterprise purple/glass UI consistency
// ═══════════════════════════════════════════════════════════════════════════

var _itemsRange   = 'week';
var _itemsLoaded  = false;
var _itemsLoading = false;

// Category color palette (cycled for visual variety)
var _CAT_COLORS = ['#7C3AED','#06B6D4','#10B981','#F59E0B','#EF4444','#8B5CF6','#3B82F6','#EC4899','#F97316','#14B8A6'];

// ─── Entry points ─────────────────────────────────────────────────────────────

function initItemsPage() {
  if (_itemsLoading) return;
  if (_itemsLoaded)  return;
  _loadItemsPage(_itemsRange);
}

function onItemsRangeChange() {
  var sel = document.getElementById('items-range');
  if (!sel) return;
  _itemsRange  = sel.value;
  _itemsLoaded = false;
  _loadItemsPage(_itemsRange);
}

function refreshItemsPage() {
  _itemsLoaded = false;
  if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateItemIntelligence) {
    AnalyticsAPI.invalidateItemIntelligence();
  }
  _loadItemsPage(_itemsRange);
}

// ─── Main loader (parallel fetch of all 4 endpoints) ─────────────────────────

async function _loadItemsPage(range) {
  if (_itemsLoading) return;
  _itemsLoading = true;
  _itemsSetLoading(true);

  try {
    if (typeof AnalyticsAPI === 'undefined') throw new Error('AnalyticsAPI not loaded');

    var results = await Promise.allSettled([
      AnalyticsAPI.fetchItemIntelligence(range),
      AnalyticsAPI.fetchBestsellers(range),
      AnalyticsAPI.fetchItemCategories(range),
      AnalyticsAPI.fetchModifierIntelligence(range),
      AnalyticsAPI.fetchComboIntelligence(range),
    ]);

    var intel      = results[0].status === 'fulfilled' ? results[0].value : null;
    var bestsellers= results[1].status === 'fulfilled' ? results[1].value : null;
    var categories = results[2].status === 'fulfilled' ? results[2].value : null;
    var modifiers  = results[3].status === 'fulfilled' ? results[3].value : null;
    var combos     = results[4].status === 'fulfilled' ? results[4].value : null;

    _renderItemsKpis(intel, combos);
    _renderBestsellers(bestsellers ? bestsellers.topSelling : (intel ? intel.topItems : []));
    _renderCategories(categories ? categories.categories : (intel ? intel.categories : []));
    _renderCombos(combos);
    _renderModifiers(modifiers);
    _renderLowSellers(bestsellers ? bestsellers.lowSelling : (intel ? intel.lowItems : []));

    _itemsLoaded = true;
    console.log('[Intelligence][Items] ✅ Item Intelligence page loaded for range:', range);
  } catch (err) {
    console.error('[Intelligence][Items] Load error:', err);
    _itemsShowError('Could not load item intelligence. ' + err.message);
  } finally {
    _itemsLoading = false;
    _itemsSetLoading(false);
  }
}

// ─── KPI cards ────────────────────────────────────────────────────────────────

function _renderItemsKpis(intel, combos) {
  var topItem    = (intel && intel.topItems && intel.topItems[0]) ? intel.topItems[0] : null;
  var topCat     = (intel && intel.categories && intel.categories[0]) ? intel.categories[0] : null;
  var comboRate  = combos ? combos.comboConversionRate : null;

  _setText('items-kpi-top', topItem ? _truncate(topItem.name, 14) : '—');
  _setText('items-kpi-top-count', topItem ? topItem.count + ' orders' : 'no data');
  _setText('items-kpi-unique', intel ? intel.uniqueItems : '—');
  _setText('items-kpi-orders', intel ? intel.totalOrders + ' total orders' : '—');
  _setText('items-kpi-cat', topCat ? _truncate(topCat.category, 12) : '—');
  _setText('items-kpi-cat-pct', topCat ? topCat.pct + '% of orders' : '—');
  _setText('items-kpi-combo', comboRate != null ? comboRate + '%' : '—');
  _setText('items-kpi-combo-sub', combos ? combos.multiItemOrders + ' multi-item orders' : '—');
}

// ─── Bestsellers list ─────────────────────────────────────────────────────────

function _renderBestsellers(items) {
  var el = document.getElementById('items-bestsellers-list');
  if (!el) return;
  if (!items || !items.length) {
    el.innerHTML = _emptyState('No item data for this period');
    return;
  }
  el.innerHTML = items.slice(0, 8).map(function (it, i) {
    var rankClass = i === 0 ? 'gold' : i === 1 ? 'silver' : i === 2 ? 'bronze' : '';
    var pct = it.pct || 0;
    return '<div class="item-intel-row">' +
      '<div class="item-intel-rank ' + rankClass + '">' + (it.rank || i + 1) + '</div>' +
      '<div class="item-intel-name" title="' + _esc(it.name) + '">' + _esc(_truncate(it.name, 22)) + '</div>' +
      (it.category ? '<div class="item-intel-cat-tag">' + _esc(_truncate(it.category, 10)) + '</div>' : '') +
      '<div class="item-intel-bar-wrap"><div class="item-intel-bar-fill" style="width:' + pct + '%"></div></div>' +
      '<div class="item-intel-count">' + it.count + '</div>' +
    '</div>';
  }).join('');
}

// ─── Category performance list ────────────────────────────────────────────────

function _renderCategories(cats) {
  var el = document.getElementById('items-categories-list');
  if (!el) return;
  if (!cats || !cats.length) {
    el.innerHTML = _emptyState('No category data for this period');
    return;
  }
  el.innerHTML = cats.slice(0, 8).map(function (c, i) {
    var color = _CAT_COLORS[i % _CAT_COLORS.length];
    return '<div class="item-cat-row">' +
      '<div class="item-cat-dot" style="background:' + color + '"></div>' +
      '<div class="item-cat-name" title="' + _esc(c.category) + '">' + _esc(_truncate(c.category, 20)) + '</div>' +
      '<div class="item-cat-meta">' + c.itemCount + ' items</div>' +
      '<div class="item-cat-meta">' + c.count + ' orders</div>' +
      '<div class="item-cat-pct">' + c.pct + '%</div>' +
    '</div>';
  }).join('');
}

// ─── Combo intelligence ────────────────────────────────────────────────────────

function _renderCombos(data) {
  var el = document.getElementById('items-combos-list');
  var badge = document.getElementById('items-combo-rate-badge');
  if (!el) return;

  if (badge && data) badge.textContent = (data.comboConversionRate || 0) + '% combo rate';

  if (!data || !data.topCombos || !data.topCombos.length) {
    el.innerHTML = _emptyState('No combo data — orders may be single-item');
    return;
  }

  el.innerHTML = data.topCombos.slice(0, 6).map(function (c) {
    return '<div class="combo-row">' +
      '<div class="combo-items-label">' + _esc(c.items.map(function (n) { return _truncate(n, 18); }).join('\n+ ')) + '</div>' +
      '<div class="combo-conv">' + c.conversionRate + '%</div>' +
      '<div class="combo-count">' + c.count + ' orders</div>' +
    '</div>';
  }).join('');
}

// ─── Modifier intelligence ────────────────────────────────────────────────────

function _renderModifiers(data) {
  var el    = document.getElementById('items-modifiers-list');
  var badge = document.getElementById('items-mod-attach-badge');
  if (!el) return;

  if (badge && data) badge.textContent = (data.attachRate || 0) + '% attach rate';

  if (!data || !data.topModifiers || !data.topModifiers.length) {
    el.innerHTML = _emptyState('No modifier data — structured orderItems may not be in use');
    return;
  }

  el.innerHTML = data.topModifiers.slice(0, 7).map(function (m) {
    return '<div class="mod-row">' +
      '<div class="mod-name" title="' + _esc(m.name) + '">' + _esc(_truncate(m.name, 24)) + '</div>' +
      (m.group ? '<div class="mod-group-tag">' + _esc(_truncate(m.group, 10)) + '</div>' : '') +
      '<div class="mod-attach">' + m.attachRate + '%</div>' +
      '<div class="item-intel-count">' + m.count + '</div>' +
    '</div>';
  }).join('');
}

// ─── Low sellers block ────────────────────────────────────────────────────────

function _renderLowSellers(items) {
  var wrap = document.getElementById('items-low-sellers-wrap');
  var el   = document.getElementById('items-low-sellers-list');
  if (!wrap || !el) return;

  if (!items || !items.length) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';

  el.innerHTML = items.map(function (it) {
    return '<span class="low-item-chip">⚠️ ' + _esc(it.name) + ' (' + it.count + ')' + '</span>';
  }).join('');
}

// ─── Loading / error states ───────────────────────────────────────────────────

function _itemsSetLoading(loading) {
  var ids = ['items-bestsellers-list','items-categories-list','items-combos-list','items-modifiers-list'];
  if (!loading) return;
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = '<div style="height:120px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
  });
}

function _itemsShowError(msg) {
  var ids = ['items-bestsellers-list','items-categories-list','items-combos-list','items-modifiers-list'];
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = _emptyState('⚠️ ' + msg);
  });
}

// ─── Realtime invalidation ────────────────────────────────────────────────────
// When payment/order events arrive, bust item caches and re-render if visible.

(function _attachItemsRealtimeListener() {
  if (typeof eventBus === 'undefined') return;
  ['PAYMENT_SUCCESS','ORDER_CREATED','ORDER_UPDATED','ORDER_CANCELLED'].forEach(function (evt) {
    eventBus.on(evt, function () {
      var pg = document.getElementById('page-items');
      if (pg && pg.classList.contains('active')) {
        _itemsLoaded = false;
        if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateItemIntelligence) {
          AnalyticsAPI.invalidateItemIntelligence();
        }
        setTimeout(function () { _loadItemsPage(_itemsRange); }, 600);
      }
    });
  });
})();

// ─── Shared helpers (local, non-conflicting) ─────────────────────────────────

function _setText(id, val) {
  var el = document.getElementById(id);
  if (el) el.textContent = val;
}

function _esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function _truncate(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function _emptyState(msg) {
  return '<div style="height:100px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">' + (msg || 'No data') + '</div>';
}

// Phase 7H.11: payment behaviour tile helper (used in openCrmDrawer)
function _pbTile(label, val, color) {
  return '<div style="text-align:center;padding:8px 6px;background:rgba(255,255,255,0.04);border:1px solid rgba(167,139,250,0.1);border-radius:8px">' +
    '<div style="font-size:16px;font-weight:800;color:' + (color || 'var(--text)') + '">' + (val || 0) + '</div>' +
    '<div style="font-size:10px;color:var(--text-dim);margin-top:2px">' + label + '</div>' +
    '</div>';
}

console.log('[Intelligence] ✅ Item Intelligence Engine UI module loaded (Phase 7J.5).');

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7J.6 — OPERATIONAL INTELLIGENCE UI
//  Consumer only — all data comes from AnalyticsAPI.fetchOps*()
//  Never calculates analytics directly.
// ═══════════════════════════════════════════════════════════════════════════

var _opsLoaded = false;
var _opsRange  = 'today';

// ── Entry point — called by showPage('operations') ───────────────────────

function _loadOperationsPage(range) {
  _opsRange = range || _opsRange;
  _opsSetLoading(true);

  if (typeof AnalyticsAPI === 'undefined' || !AnalyticsAPI.fetchOpsAll) {
    _opsShowError('AnalyticsAPI not available — check script load order.');
    return;
  }

  AnalyticsAPI.fetchOpsAll()
    .then(function (data) {
      _opsSetLoading(false);
      _opsLoaded = true;
      _renderOpsOverview(data.overview);
      _renderOpsKitchen(data.kitchen);
      _renderOpsTables(data.tables);
      _renderOpsStaff(data.staff);
      _renderOpsDelays(data.delays, data.overview);
    })
    .catch(function (err) {
      _opsSetLoading(false);
      _opsShowError('Failed to load operational data: ' + err.message);
    });

  // Phase 7F.DISCOUNT.INTEL.1 — Load discount feed (in-memory, always resolves)
  if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchDiscountFeed) {
    AnalyticsAPI.fetchDiscountFeed(30).then(function (feed) {
      _renderOpsDiscountFeed(feed);
    });
  } else {
    // Pipeline not loaded yet — show empty state gracefully
    _renderOpsDiscountFeed([]);
  }
}

function _refreshOpsPage() {
  _opsLoaded = false;
  if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateOps) {
    AnalyticsAPI.invalidateOps();
  }
  _loadOperationsPage(_opsRange);
}

// ── Overview KPI Cards ────────────────────────────────────────────────────

function _renderOpsOverview(d) {
  if (!d) return;
  _setText('ops-kpi-active',    d.activeOrders    != null ? d.activeOrders    : '—');
  _setText('ops-kpi-delayed',   d.delayedCount    != null ? d.delayedCount    : '—');
  _setText('ops-kpi-sla-score', d.overallSlaScore != null ? d.overallSlaScore + '%' : '—');

  var avgMs = d.avgCompletionTime;
  _setText('ops-kpi-avg-prep', avgMs != null ? _fmtMinutes(avgMs) : '—');
}

// ── Kitchen Efficiency ────────────────────────────────────────────────────

function _renderOpsKitchen(d) {
  if (!d) { _setText('ops-kitchen-avg-prep', '—'); return; }

  _setText('ops-kitchen-avg-prep', d.avgPrepTime  != null ? _fmtMinutes(d.avgPrepTime) : '—');
  _setText('ops-kitchen-eff',      d.prepEfficiency != null ? d.prepEfficiency + '%'    : '—');
  _setText('ops-kitchen-delayed',  d.delayedCount  != null ? d.delayedCount             : '—');

  // Also push avg prep into the overview KPI card
  if (d.avgPrepTime != null) _setText('ops-kpi-avg-prep', _fmtMinutes(d.avgPrepTime));

  var stationsEl = document.getElementById('ops-kitchen-stations');
  if (!stationsEl) return;
  var stations = d.stations || [];
  if (!stations.length) {
    stationsEl.innerHTML = _emptyState('No station data available');
    return;
  }
  var maxLoad = Math.max.apply(null, stations.map(function (s) { return s.orderCount || 0; })) || 1;
  stationsEl.innerHTML = stations.slice(0, 5).map(function (s) {
    var pct = Math.round(((s.orderCount || 0) / maxLoad) * 100);
    var barColor = pct > 75 ? 'var(--crimson)' : pct > 40 ? '#f59e0b' : 'var(--emerald)';
    return '<div style="margin-bottom:4px">' +
      '<div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:2px">' +
        '<span>' + _esc(s.station || s.name || 'Station') + '</span>' +
        '<span style="color:var(--text-dim)">' + (s.orderCount || 0) + ' orders</span>' +
      '</div>' +
      '<div style="height:6px;background:var(--surface);border-radius:4px;overflow:hidden">' +
        '<div style="height:100%;width:' + pct + '%;background:' + barColor + ';border-radius:4px;transition:width 0.4s"></div>' +
      '</div>' +
    '</div>';
  }).join('');
}

// ── Table Utilization ─────────────────────────────────────────────────────

function _renderOpsTables(d) {
  if (!d) { _setText('ops-tables-ratio', '—'); return; }

  _setText('ops-kpi-tables-occ', (d.occupied != null && d.totalTables != null)
    ? d.occupied + ' / ' + d.totalTables : '—');
  _setText('ops-tables-ratio', (d.occupied != null && d.totalTables != null)
    ? d.occupied + ' / ' + d.totalTables : '—');
  _setText('ops-tables-util',       d.utilizationRate != null ? d.utilizationRate + '%'    : '—');
  _setText('ops-tables-avg-dining', d.avgDiningTime   != null ? _fmtMinutes(d.avgDiningTime) : '—');
  _setText('ops-tables-oversla',    d.overSlaCount    != null ? d.overSlaCount               : '—');
  _setText('ops-kpi-turnover',      d.avgTurnoverTime != null ? _fmtMinutes(d.avgTurnoverTime) : '—');

  var listEl = document.getElementById('ops-tables-long-list');
  if (!listEl) return;
  var longTables = d.longOccupancyTables || [];
  if (!longTables.length) {
    listEl.innerHTML = '<div style="font-size:12px;color:var(--text-dim)">No long-occupancy tables right now</div>';
    return;
  }
  listEl.innerHTML = longTables.slice(0, 5).map(function (t) {
    return '<div style="display:flex;justify-content:space-between;font-size:12px;padding:4px 0;border-bottom:1px solid var(--edge)">' +
      '<span>Table ' + _esc(String(t.table || '—')) + '</span>' +
      '<span style="color:var(--crimson)">' + _fmtMinutes(t.elapsed) + ' occupied</span>' +
    '</div>';
  }).join('');
}

// ── Staff Performance (Operations page summary — top 5 from /api/staff/waiters) ─

function _renderOpsStaff(d) {
  var el = document.getElementById('ops-staff-list');
  if (!el) return;

  // Try new staff API first (richer data); fall back to legacy ops/staff shape
  var staff = [];
  if (d && Array.isArray(d.waiters) && d.waiters.length) {
    staff = d.waiters;
  } else if (d && Array.isArray(d.staffPerformance) && d.staffPerformance.length) {
    staff = d.staffPerformance.map(function(s) {
      return {
        name: s.name, ordersHandled: s.ordersHandled,
        tablesHandled: s.tablesHandled, efficiencyScore: s.settledOrders > 0 ? Math.round((s.settledOrders / s.ordersHandled) * 100) : 0,
        avgSettlementMin: s.avgSettlementTime || 0,
      };
    });
  } else if (d && Array.isArray(d.staff) && d.staff.length) {
    staff = d.staff;
  }

  if (!staff.length) {
    el.innerHTML = _emptyState('No staff activity recorded for this period');
    return;
  }

  el.innerHTML = staff.slice(0, 5).map(function (s, idx) {
    var rankColors = ['#F59E0B','#94A3B8','#CD7F32','#A78BFA','#A78BFA'];
    var eff = s.efficiencyScore != null ? s.efficiencyScore : (s.settledOrders != null && s.ordersHandled > 0 ? Math.round((s.settledOrders/s.ordersHandled)*100) : null);
    return '<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:var(--surface);border:1px solid var(--edge);border-radius:10px">' +
      '<div style="display:flex;align-items:center;gap:12px">' +
        '<div style="width:36px;height:36px;border-radius:50%;background:linear-gradient(135deg,#A78BFA,#7C3AED);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:#fff">' +
          _esc((s.name || '?')[0].toUpperCase()) +
        '</div>' +
        '<div>' +
          '<div style="font-size:13px;font-weight:600">' + _esc(s.name || 'Staff') + '</div>' +
          '<div style="font-size:11px;color:var(--text-dim)">' + (s.role || 'Waiter') + '</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:18px;text-align:center">' +
        '<div><div style="font-size:15px;font-weight:700;color:var(--violet)">' + (s.ordersHandled || 0) + '</div><div style="font-size:10px;color:var(--text-dim)">Orders</div></div>' +
        '<div><div style="font-size:15px;font-weight:700;color:var(--emerald)">' + (s.tablesHandled || 0) + '</div><div style="font-size:10px;color:var(--text-dim)">Tables</div></div>' +
        (eff != null ? '<div><div style="font-size:15px;font-weight:700;color:' + (eff>=70?'var(--emerald)':eff>=40?'#f59e0b':'var(--crimson)') + '">' + eff + '%</div><div style="font-size:10px;color:var(--text-dim)">Efficiency</div></div>' : '') +
      '</div>' +
    '</div>';
  }).join('') +
  '<div style="text-align:center;margin-top:10px"><button onclick="showPage(\'staff\')" style="background:none;border:none;color:var(--violet);font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">View Full Staff Analytics →</button></div>';
}

// ── SLA & Delay Alerts ────────────────────────────────────────────────────

function _renderOpsDelays(d, overview) {
  // Update SLA score badge from whichever source has it
  var slaScore = (d && d.overallSlaScore != null) ? d.overallSlaScore
               : (overview && overview.overallSlaScore != null) ? overview.overallSlaScore
               : null;
  var badge = document.getElementById('ops-sla-score-badge');
  if (badge && slaScore != null) {
    badge.textContent = 'SLA: ' + slaScore + '%';
    badge.style.color = slaScore >= 80 ? 'var(--emerald)' : slaScore >= 60 ? '#f59e0b' : 'var(--crimson)';
  }

  var el = document.getElementById('ops-delays-list');
  if (!el) return;

  var delayed  = (d && d.delayedOrders)   || [];
  var violated = (d && d.slaViolations)   || [];
  var slowKit  = (d && d.slowKitchenAlerts) || [];
  var highWait = (d && d.highWaitAlerts)  || [];

  if (!delayed.length && !violated.length && !slowKit.length && !highWait.length) {
    el.innerHTML = '<div style="padding:20px;text-align:center;color:var(--emerald);font-size:14px">✅ No active delays or SLA violations</div>';
    return;
  }

  var rows = [];

  violated.slice(0, 5).forEach(function (v) {
    rows.push(_delayRow('🔴', 'SLA Violation', 'Table ' + (v.table || '—'), v.elapsed, 'critical'));
  });
  slowKit.slice(0, 5).forEach(function (v) {
    rows.push(_delayRow('🟠', 'Kitchen Slow', 'Table ' + (v.table || '—') + ' — ' + _esc(String(v.items || '')), v.elapsed, 'warning'));
  });
  highWait.slice(0, 5).forEach(function (v) {
    rows.push(_delayRow('🟡', 'High Wait', 'Table ' + (v.table || '—'), v.elapsed, 'info'));
  });
  delayed.slice(0, 5).forEach(function (v) {
    if (!violated.some(function(x){ return x.table === v.table; })) {
      rows.push(_delayRow('⏱', 'Delayed Order', 'Table ' + (v.table || '—'), v.elapsed, 'info'));
    }
  });

  el.innerHTML = rows.join('');
}

function _delayRow(icon, label, detail, elapsedMs, severity) {
  var colors = { critical: 'var(--crimson)', warning: '#f59e0b', info: 'var(--text-dim)' };
  var color  = colors[severity] || colors.info;
  return '<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:var(--surface);border:1px solid var(--edge);border-radius:8px">' +
    '<div style="display:flex;align-items:center;gap:10px">' +
      '<span style="font-size:16px">' + icon + '</span>' +
      '<div>' +
        '<div style="font-size:13px;font-weight:600;color:' + color + '">' + label + '</div>' +
        '<div style="font-size:11px;color:var(--text-dim)">' + _esc(detail) + '</div>' +
      '</div>' +
    '</div>' +
    '<div style="font-size:13px;font-weight:700;color:' + color + '">' + (elapsedMs != null ? _fmtMinutes(elapsedMs) : '—') + '</div>' +
  '</div>';
}

// ── Loading / error helpers ───────────────────────────────────────────────

function _opsSetLoading(loading) {
  var spinnerIds = ['ops-staff-list', 'ops-delays-list'];
  if (!loading) return;
  spinnerIds.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = '<div style="height:80px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
  });
  var kpiIds = ['ops-kpi-active','ops-kpi-delayed','ops-kpi-tables-occ','ops-kpi-avg-prep','ops-kpi-sla-score','ops-kpi-turnover'];
  kpiIds.forEach(function (id) { _setText(id, '…'); });
}

function _opsShowError(msg) {
  var ids = ['ops-staff-list', 'ops-delays-list', 'ops-kitchen-stations', 'ops-tables-long-list'];
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = _emptyState('⚠️ ' + msg);
  });
}

// ── Format helper ─────────────────────────────────────────────────────────

function _fmtMinutes(ms) {
  if (ms == null || isNaN(ms)) return '—';
  var totalSec = Math.round(ms / 1000);
  var m = Math.floor(totalSec / 60);
  var s = totalSec % 60;
  if (m >= 60) {
    var h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }
  return m > 0 ? m + 'm ' + s + 's' : s + 's';
}

// ── Wire into showPage() ──────────────────────────────────────────────────
// Patch showPage to trigger ops load when Operations tab is activated.

(function _patchShowPageForOps() {
  var _origShowPage = typeof showPage === 'function' ? showPage : null;
  if (!_origShowPage) return;
  window.showPage = function (name) {
    _origShowPage(name);
    if (name === 'operations' && !_opsLoaded) {
      var rangeEl = document.getElementById('ops-range');
      _opsRange = rangeEl ? rangeEl.value : 'today';
      _loadOperationsPage(_opsRange);
    }
  };
  // Range selector change
  document.addEventListener('DOMContentLoaded', function () {
    var rangeEl = document.getElementById('ops-range');
    if (rangeEl) {
      rangeEl.addEventListener('change', function () {
        _opsRange  = rangeEl.value;
        _opsLoaded = false;
        if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateOps) AnalyticsAPI.invalidateOps();
        _loadOperationsPage(_opsRange);
      });
    }
  });
})();

// ── Realtime auto-refresh when ops page is visible ────────────────────────

(function _attachOpsRealtimeListener() {
  if (typeof eventBus === 'undefined') return;
  ['ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_PREPARED', 'ORDER_CANCELLED', 'PAYMENT_SUCCESS'].forEach(function (evt) {
    eventBus.on(evt, function () {
      var pg = document.getElementById('page-operations');
      if (pg && pg.classList.contains('active')) {
        _opsLoaded = false;
        setTimeout(_refreshOpsPage, 800);
      }
    });
  });
})();

console.log('[Intelligence] ✅ Operational Intelligence UI module loaded (Phase 7J.6).');

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.INTEL.1 — Discount Intelligence UI
//
//  Renders:
//    • Operations page → #ops-discount-feed  (live event timeline)
//    • Staff page      → #staff-discount-list (per-staff stats)
//
//  Data source: DiscountAuditPipeline (in-memory) via AnalyticsAPI extensions.
//  No backend call — always instant.
// ═══════════════════════════════════════════════════════════════════════════

// ── Operations page: Live Discount Feed ───────────────────────────────────

// ── 7F.DISCOUNT.INTEL.2: active filter for live activity feed
var _opsFeedFilter = 'all';

/**
 * Filter the live activity feed by event type.
 * Called from HTML filter chip buttons.
 * @param {string} type  — 'all' | 'discount_applied' | 'override_approved' | 'blocked'
 * @param {Element} btnEl
 */
function _setOpsFeedFilter(type, btnEl) {
  _opsFeedFilter = type || 'all';
  document.querySelectorAll('.ops-feed-filter-btn').forEach(function (b) { b.classList.remove('active'); });
  if (btnEl) btnEl.classList.add('active');
  // Re-render from pipeline (instant — in-memory)
  var feed = (typeof DiscountAuditPipeline !== 'undefined')
    ? DiscountAuditPipeline.getLiveFeed(50)
    : [];
  if (feed.length) {
    _renderOpsDiscountFeed(feed);
  } else if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchDiscountFeed) {
    AnalyticsAPI.fetchDiscountFeed(50).then(function (f) { _renderOpsDiscountFeed(f); });
  } else {
    _renderOpsDiscountFeed([]);
  }
}

// Expose for HTML onclick
window._setOpsFeedFilter = _setOpsFeedFilter;

function _renderOpsDiscountFeed(feed) {
  var el = document.getElementById('ops-discount-feed');
  if (!el) return;

  // Apply active filter (newest-first order preserved from pipeline)
  var filtered = (feed || []).filter(function (e) {
    if (_opsFeedFilter === 'all') return true;
    if (_opsFeedFilter === 'override_approved') return e.type === 'override_approved' || e.type === 'override_used';
    return e.type === _opsFeedFilter;
  });

  // Update counter badge with total (unfiltered count)
  var ctr = document.getElementById('ops-discount-count');
  if (ctr) {
    var n = (feed || []).length;
    ctr.textContent = n ? n + ' event' + (n > 1 ? 's' : '') + ' today' : '';
  }

  if (!filtered.length) {
    el.innerHTML = '<div data-empty style="height:60px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:13px">' +
      (_opsFeedFilter !== 'all' ? 'No events of this type yet' : 'No discount events recorded yet') +
      '</div>';
    return;
  }

  // Type → visual metadata map
  var TYPE_META = {
    discount_applied : { color: 'var(--violet)',  borderColor: 'rgba(124,58,237,0.4)',  badge: 'Discount Applied',  badgeBg: 'rgba(124,58,237,0.1)',  badgeColor: '#a78bfa' },
    override_used    : { color: '#f59e0b',         borderColor: 'rgba(245,158,11,0.4)',  badge: 'Override Used',     badgeBg: 'rgba(245,158,11,0.1)',  badgeColor: '#fcd34d' },
    override_approved: { color: 'var(--emerald)',  borderColor: 'rgba(16,185,129,0.4)',  badge: 'Override Approved', badgeBg: 'rgba(16,185,129,0.1)',  badgeColor: '#6ee7b7' },
    blocked          : { color: 'var(--crimson)',  borderColor: 'rgba(220,38,38,0.4)',   badge: 'Blocked',           badgeBg: 'rgba(220,38,38,0.1)',   badgeColor: '#fca5a5' },
  };
  var DEFAULT_META = { color: 'var(--text-dim)', borderColor: 'var(--edge)', badge: 'Event', badgeBg: 'rgba(255,255,255,0.04)', badgeColor: 'var(--text-dim)' };

  el.innerHTML = filtered.map(function (e) {
    var meta       = TYPE_META[e.type] || DEFAULT_META;
    var dimmed     = e.hydrated ? 'opacity:0.82;' : '';

    // Extract rich fields from the feed event
    var staffName  = e.staffName  || e.operatorName || '';
    var staffRole  = e.staffRole  || e.operatorRole || '';
    var tableId    = e.tableId    || '';
    var amount     = e.amount != null ? e.amount : (e.discount && e.discount.value != null ? e.discount.value : '');
    var discType   = e.discountType || (e.discount && e.discount.type) || '';
    var approvalStatus = e.type === 'blocked'
      ? '<span style="font-size:10px;font-weight:700;color:var(--crimson)">✗ Blocked</span>'
      : (e.type === 'override_approved' || e.type === 'override_used')
        ? '<span style="font-size:10px;font-weight:700;color:var(--emerald)">✓ Approved</span>'
        : '<span style="font-size:10px;font-weight:700;color:var(--text-dim)">✓ Applied</span>';

    // Amount pill (only when meaningful)
    var amountPill = (amount !== '' && amount !== null && amount !== undefined)
      ? '<span style="font-size:10px;font-weight:800;color:' + meta.badgeColor + ';background:' + meta.badgeBg + ';padding:2px 8px;border-radius:8px;border:1px solid ' + meta.borderColor + ';white-space:nowrap">' +
          (discType === 'flat' ? '₹' : '') + amount + (discType === 'percent' ? '%' : '') +
        '</span>'
      : '';

    return '<div class="ops-feed-card" style="display:flex;align-items:flex-start;gap:10px;padding:10px 13px;background:var(--surface);border:1px solid var(--edge);border-left:3px solid ' + meta.color + ';border-radius:9px;' + dimmed + '">' +
      // Icon tile
      '<div style="width:30px;height:30px;border-radius:8px;background:' + meta.badgeBg + ';border:1px solid ' + meta.borderColor + ';display:flex;align-items:center;justify-content:center;font-size:14px;flex-shrink:0">' + (e.icon || '🏷️') + '</div>' +
      // Body
      '<div style="flex:1;min-width:0">' +
        // Row 1: label + amount
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px">' +
          '<span style="font-size:12px;font-weight:700;color:var(--text);line-height:1.3">' + _esc(e.label) + '</span>' +
          amountPill +
        '</div>' +
        // Row 2: operator · role · table · approval
        '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-bottom:4px">' +
          (staffName ? '<span style="font-size:10px;color:var(--text-dim);background:var(--surface3);padding:1px 7px;border-radius:8px;border:1px solid var(--edge)">' + _esc(staffName) + '</span>' : '') +
          (staffRole ? '<span style="font-size:9px;font-weight:700;color:' + meta.badgeColor + ';background:' + meta.badgeBg + ';padding:1px 6px;border-radius:6px;border:1px solid ' + meta.borderColor + ';text-transform:capitalize">' + _esc(staffRole) + '</span>' : '') +
          (tableId   ? '<span style="font-size:10px;color:var(--text-dim)">· Table ' + _esc(String(tableId)) + '</span>' : '') +
          approvalStatus +
        '</div>' +
        // Row 3: event type badge
        '<span style="font-size:9px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:' + meta.badgeColor + ';background:' + meta.badgeBg + ';padding:1px 7px;border-radius:5px;border:1px solid ' + meta.borderColor + '">' + meta.badge + '</span>' +
      '</div>' +
      // Timestamp
      '<div style="font-size:10px;color:var(--text-dim);font-weight:700;flex-shrink:0;white-space:nowrap;padding-top:2px">' + _esc(e.timeLabel || '') + '</div>' +
    '</div>';
  }).join('');
}

// ── Live append: single new event prepended without full re-render ─────────
// Called by the DISCOUNT_INTEL_UPDATE listener below.

function _prependOpsDiscountEvent(feedEvent) {
  var el = document.getElementById('ops-discount-feed');
  if (!el) return;

  // Skip if active filter doesn't match this event type
  if (_opsFeedFilter !== 'all') {
    var passFilter = (_opsFeedFilter === 'override_approved')
      ? (feedEvent.type === 'override_approved' || feedEvent.type === 'override_used')
      : (feedEvent.type === _opsFeedFilter);
    if (!passFilter) {
      // Still update the counter even if filtered out of view
      var ctrSkip = document.getElementById('ops-discount-count');
      if (ctrSkip) {
        var nSkip = parseInt(ctrSkip.textContent) || 0;
        nSkip++;
        ctrSkip.textContent = nSkip + ' event' + (nSkip > 1 ? 's' : '') + ' today';
      }
      return;
    }
  }

  // Remove empty-state placeholder if present
  var empty = el.querySelector('[data-empty]');
  if (empty) empty.remove();

  // Build card using same TYPE_META as _renderOpsDiscountFeed
  var TYPE_META = {
    discount_applied : { color: 'var(--violet)',  borderColor: 'rgba(124,58,237,0.4)',  badge: 'Discount Applied',  badgeBg: 'rgba(124,58,237,0.1)',  badgeColor: '#a78bfa' },
    override_used    : { color: '#f59e0b',         borderColor: 'rgba(245,158,11,0.4)',  badge: 'Override Used',     badgeBg: 'rgba(245,158,11,0.1)',  badgeColor: '#fcd34d' },
    override_approved: { color: 'var(--emerald)',  borderColor: 'rgba(16,185,129,0.4)',  badge: 'Override Approved', badgeBg: 'rgba(16,185,129,0.1)',  badgeColor: '#6ee7b7' },
    blocked          : { color: 'var(--crimson)',  borderColor: 'rgba(220,38,38,0.4)',   badge: 'Blocked',           badgeBg: 'rgba(220,38,38,0.1)',   badgeColor: '#fca5a5' },
  };
  var meta = TYPE_META[feedEvent.type] || { color: 'var(--text-dim)', borderColor: 'var(--edge)', badge: 'Event', badgeBg: 'rgba(255,255,255,0.04)', badgeColor: 'var(--text-dim)' };

  var staffName = feedEvent.staffName  || feedEvent.operatorName || '';
  var staffRole = feedEvent.staffRole  || feedEvent.operatorRole || '';
  var tableId   = feedEvent.tableId    || '';
  var amount    = feedEvent.amount != null ? feedEvent.amount : (feedEvent.discount && feedEvent.discount.value != null ? feedEvent.discount.value : '');
  var discType  = feedEvent.discountType || (feedEvent.discount && feedEvent.discount.type) || '';
  var approvalStatus = feedEvent.type === 'blocked'
    ? '<span style="font-size:10px;font-weight:700;color:var(--crimson)">✗ Blocked</span>'
    : (feedEvent.type === 'override_approved' || feedEvent.type === 'override_used')
      ? '<span style="font-size:10px;font-weight:700;color:var(--emerald)">✓ Approved</span>'
      : '<span style="font-size:10px;font-weight:700;color:var(--text-dim)">✓ Applied</span>';
  var amountPill = (amount !== '' && amount !== null && amount !== undefined)
    ? '<span style="font-size:10px;font-weight:800;color:' + meta.badgeColor + ';background:' + meta.badgeBg + ';padding:2px 8px;border-radius:8px;border:1px solid ' + meta.borderColor + ';white-space:nowrap">' +
        (discType === 'flat' ? '₹' : '') + amount + (discType === 'percent' ? '%' : '') + '</span>'
    : '';

  var div = document.createElement('div');
  div.className = 'ops-feed-card';
  div.style.cssText = 'display:flex;align-items:flex-start;gap:10px;padding:10px 13px;background:var(--surface);border:1px solid var(--edge);border-left:3px solid ' + meta.color + ';border-radius:9px;animation:pageReveal 0.25s ease';
  div.innerHTML =
    '<div style="width:30px;height:30px;border-radius:8px;background:' + meta.badgeBg + ';border:1px solid ' + meta.borderColor + ';display:flex;align-items:center;justify-content:center;font-size:14px;flex-shrink:0">' + (feedEvent.icon || '🏷️') + '</div>' +
    '<div style="flex:1;min-width:0">' +
      '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px">' +
        '<span style="font-size:12px;font-weight:700;color:var(--text);line-height:1.3">' + _esc(feedEvent.label) + '</span>' +
        amountPill +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-bottom:4px">' +
        (staffName ? '<span style="font-size:10px;color:var(--text-dim);background:var(--surface3);padding:1px 7px;border-radius:8px;border:1px solid var(--edge)">' + _esc(staffName) + '</span>' : '') +
        (staffRole ? '<span style="font-size:9px;font-weight:700;color:' + meta.badgeColor + ';background:' + meta.badgeBg + ';padding:1px 6px;border-radius:6px;border:1px solid ' + meta.borderColor + ';text-transform:capitalize">' + _esc(staffRole) + '</span>' : '') +
        (tableId   ? '<span style="font-size:10px;color:var(--text-dim)">· Table ' + _esc(String(tableId)) + '</span>' : '') +
        approvalStatus +
      '</div>' +
      '<span style="font-size:9px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:' + meta.badgeColor + ';background:' + meta.badgeBg + ';padding:1px 7px;border-radius:5px;border:1px solid ' + meta.borderColor + '">' + meta.badge + '</span>' +
    '</div>' +
    '<div style="font-size:10px;color:var(--text-dim);font-weight:700;flex-shrink:0;white-space:nowrap;padding-top:2px">' + _esc(feedEvent.timeLabel || '') + '</div>';

  el.insertBefore(div, el.firstChild);

  // Trim to 30 visible rows — prevents unbounded DOM growth
  var rows = el.children;
  while (rows.length > 30) el.removeChild(el.lastChild);

  // Update counter
  var ctr = document.getElementById('ops-discount-count');
  if (ctr) {
    var n = parseInt(ctr.textContent) || 0;
    n++;
    ctr.textContent = n + ' event' + (n > 1 ? 's' : '') + ' today';
  }
}

// ── Staff page: Discount Analytics ────────────────────────────────────────

function _renderStaffDiscountStats(stats) {
  if (!stats) return;

  // KPI mini-row
  var totals = stats.totals || {};
  _setText('sda-total-count',     totals.count     != null ? totals.count     : '0');
  _setText('sda-total-overrides', totals.overrides != null ? totals.overrides : '0');
  _setText('sda-total-blocked',   totals.blocked   != null ? totals.blocked   : '0');
  _setText('sda-total-amount',    totals.totalAmount != null && totals.totalAmount > 0
    ? '₹' + _fmtNum(totals.totalAmount)
    : '₹0');

  // Per-staff breakdown
  var el = document.getElementById('staff-discount-list');
  if (!el) return;

  var topStaff = stats.topDiscounters || [];

  if (!topStaff.length) {
    el.innerHTML = _emptyState('No discount activity recorded for this period');
    return;
  }

  el.innerHTML = topStaff.map(function (s, idx) {
    var overrideFlag = s.overrideRequests > 0
      ? ' <span style="background:rgba(245,158,11,0.15);color:#f59e0b;font-size:9px;font-weight:700;padding:1px 6px;border-radius:10px;border:1px solid rgba(245,158,11,0.3)">' + s.overrideRequests + ' override' + (s.overrideRequests > 1 ? 's' : '') + '</span>'
      : '';
    var blockedFlag = s.unauthorizedAttempts > 0
      ? ' <span style="background:rgba(220,38,38,0.12);color:var(--crimson);font-size:9px;font-weight:700;padding:1px 6px;border-radius:10px;border:1px solid rgba(220,38,38,0.25)">' + s.unauthorizedAttempts + ' blocked</span>'
      : '';
    var roleColor = s.role === 'manager' || s.role === 'admin' ? 'var(--emerald)' : 'var(--violet)';
    var amtStr = s.totalAmount > 0 ? '₹' + _fmtNum(s.totalAmount) + ' flat discounted' : '';

    return '<div style="display:flex;align-items:center;gap:12px;padding:10px 14px;background:var(--surface);border:1px solid var(--edge);border-radius:10px">' +
      '<div style="width:26px;text-align:center;font-size:12px;font-weight:800;color:var(--text-dim);flex-shrink:0">#' + (idx+1) + '</div>' +
      '<div style="width:34px;height:34px;border-radius:50%;background:linear-gradient(135deg,#A78BFA,#7C3AED);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:800;color:#fff;flex-shrink:0">' +
        _esc((s.name || '?')[0].toUpperCase()) +
      '</div>' +
      '<div style="flex:1;min-width:0">' +
        '<div style="font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
          _esc(s.name || 'Staff') +
          '<span style="font-size:10px;font-weight:600;color:' + roleColor + ';background:var(--surface3);padding:1px 7px;border-radius:10px;border:1px solid var(--edge)">' + _esc(s.role || '') + '</span>' +
          overrideFlag + blockedFlag +
        '</div>' +
        (amtStr ? '<div style="font-size:10px;color:var(--text-dim);margin-top:2px">' + _esc(amtStr) + '</div>' : '') +
      '</div>' +
      '<div style="text-align:right;flex-shrink:0">' +
        '<div style="font-size:16px;font-weight:800;color:var(--violet)">' + (s.count || 0) + '</div>' +
        '<div style="font-size:10px;color:var(--text-dim);font-weight:600">discounts</div>' +
      '</div>' +
    '</div>';
  }).join('');
}

// ── Realtime listener: append new events without reload ───────────────────

(function _attachDiscountIntelListeners() {
  'use strict';
  if (typeof eventBus === 'undefined') return;

  // Live event appended to Operations feed
  eventBus.on('DISCOUNT_INTEL_UPDATE', function (payload) {
    if (!payload || !payload.feedEvent) return;

    // Only update Operations feed if that page is currently active
    var opsPage = document.getElementById('page-operations');
    if (opsPage && opsPage.classList.contains('active')) {
      _prependOpsDiscountEvent(payload.feedEvent);
    }

    // Refresh Staff Discount stats on next staff page open (mark stale)
    _staffPageLoaded = false;
  });

  // After hydration: re-render Operations feed if page is open
  eventBus.on('DISCOUNT_INTEL_HYDRATED', function () {
    var opsPage = document.getElementById('page-operations');
    if (opsPage && opsPage.classList.contains('active')) {
      if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchDiscountFeed) {
        AnalyticsAPI.fetchDiscountFeed(30).then(function (feed) {
          _renderOpsDiscountFeed(feed);
        });
      }
    }
  });

  console.log('[Intelligence 7F.DISCOUNT.INTEL.1] ✅ Discount intel realtime listeners attached.');
}());

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7J.7 — STAFF PERFORMANCE ANALYTICS UI
//  Consumer only — all data from AnalyticsAPI.fetchStaff*()
//  Never calculates analytics directly.
//
//  Renders:
//    • Summary KPI cards
//    • Waiter leaderboard with rank, efficiency bar, revenue
//    • Cashier analytics (payment mix, settlement speed)
//    • Kitchen productivity (KOT completion, peak hour, channels)
//    • Activity intelligence timeline
// ═══════════════════════════════════════════════════════════════════════════

var _staffPageLoaded = false;
var _staffPageRange  = 'today';

// ── Entry point — called by showPage('staff') ────────────────────────────

function _loadStaffPage(range) {
  _staffPageRange = range || _staffPageRange;
  _staffSetLoading(true);

  if (typeof AnalyticsAPI === 'undefined' || !AnalyticsAPI.fetchStaffAll) {
    _staffShowError('AnalyticsAPI not available — check script load order.');
    return;
  }

  AnalyticsAPI.fetchStaffAll(_staffPageRange)
    .then(function (data) {
      _staffSetLoading(false);
      _staffPageLoaded = true;
      _renderStaffKPIs(data.analytics);
      _renderStaffWaiters(data.waiters);
      _renderStaffCashier(data.cashiers);
      _renderStaffKitchen(data.kitchen);
      _renderStaffActivity(data.activity);

      // Phase 7F.DISCOUNT.INTEL.1 — Load discount stats (in-memory, non-blocking)
      if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.fetchDiscountStats) {
        AnalyticsAPI.fetchDiscountStats(_staffPageRange).then(function (stats) {
          _renderStaffDiscountStats(stats);
        });
      }
    })
    .catch(function (err) {
      _staffSetLoading(false);
      _staffShowError('Failed to load staff analytics: ' + (err && err.message || 'Unknown error'));
    });
}

function _refreshStaffPage() {
  _staffPageLoaded = false;
  if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateStaff) {
    AnalyticsAPI.invalidateStaff();
  }
  _loadStaffPage(_staffPageRange);
}

function _onStaffRangeChange() {
  var el = document.getElementById('staff-range');
  if (el) _loadStaffPage(el.value);
}

// ── KPI Cards ─────────────────────────────────────────────────────────────

function _renderStaffKPIs(d) {
  if (!d || !d.summary) return;
  var s = d.summary;
  _setText('staff-kpi-orders',      s.totalOrders     != null ? s.totalOrders      : '—');
  _setText('staff-kpi-settle-rate', s.settlementRate  != null ? s.settlementRate + '%' : '—');
  _setText('staff-kpi-revenue',     s.totalRevenue    != null ? '₹' + _fmtNum(s.totalRevenue) : '—');
  _setText('staff-kpi-waiters',     s.activeWaiters   != null ? s.activeWaiters    : '—');
  _setText('staff-kpi-kitchen',     s.kitchenCompletion != null ? s.kitchenCompletion + '%' : '—');
  _setText('staff-kpi-bills',       d.cashierMetrics  ? (d.cashierMetrics.billsProcessed != null ? d.cashierMetrics.billsProcessed : '—') : '—');
}

// ── Waiter Leaderboard ────────────────────────────────────────────────────

function _renderStaffWaiters(d) {
  var el = document.getElementById('staff-waiter-list');
  if (!el) return;

  var waiters = (d && Array.isArray(d.waiters)) ? d.waiters : [];

  if (d && d.period) {
    var per = document.getElementById('staff-waiter-period');
    if (per) per.textContent = d.period;
  }

  if (!waiters.length) {
    el.innerHTML = _emptyState('No waiter activity recorded for this period');
    return;
  }

  var medalEmoji = ['🥇','🥈','🥉'];

  el.innerHTML = waiters.slice(0, 10).map(function (w, idx) {
    var eff = w.efficiencyScore != null ? w.efficiencyScore : 0;
    var effColor = eff >= 75 ? 'var(--emerald)' : eff >= 50 ? '#f59e0b' : 'var(--crimson)';
    var medal = idx < 3 ? medalEmoji[idx] : '<span style="font-size:12px;color:var(--text-dim);font-weight:700">#' + (idx+1) + '</span>';
    var revenueStr = w.totalRevenue ? '₹' + _fmtNum(w.totalRevenue) : '—';
    var settleStr  = w.avgSettlementMin ? w.avgSettlementMin + 'm' : '—';

    return '<div style="display:flex;align-items:center;gap:14px;padding:12px 16px;background:var(--surface);border:1px solid var(--edge);border-radius:12px;transition:box-shadow 0.15s" onmouseover="this.style.boxShadow=\'0 4px 20px rgba(124,58,237,0.12)\'" onmouseout="this.style.boxShadow=\'none\'">' +
      // Rank / medal
      '<div style="width:28px;text-align:center;font-size:18px;flex-shrink:0">' + medal + '</div>' +
      // Avatar + name
      '<div style="display:flex;align-items:center;gap:10px;flex:1;min-width:0">' +
        '<div style="width:38px;height:38px;border-radius:50%;background:linear-gradient(135deg,#A78BFA,#7C3AED);display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:800;color:#fff;flex-shrink:0">' +
          _esc((w.name || '?')[0].toUpperCase()) +
        '</div>' +
        '<div style="min-width:0">' +
          '<div style="font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + _esc(w.name || 'Staff') + '</div>' +
          // Efficiency bar
          '<div style="width:100%;max-width:120px;height:4px;background:var(--edge);border-radius:4px;margin-top:4px">' +
            '<div style="height:100%;width:' + Math.min(eff,100) + '%;background:' + effColor + ';border-radius:4px;transition:width 0.4s"></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      // Stats
      '<div style="display:flex;gap:16px;text-align:center;flex-shrink:0">' +
        '<div><div style="font-size:15px;font-weight:800;color:var(--violet)">' + (w.ordersHandled || 0) + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Orders</div></div>' +
        '<div><div style="font-size:15px;font-weight:800;color:var(--sapphire)">' + (w.tablesHandled || 0) + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Tables</div></div>' +
        '<div><div style="font-size:15px;font-weight:800;color:var(--emerald)">' + revenueStr + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Revenue</div></div>' +
        '<div><div style="font-size:14px;font-weight:800;color:' + effColor + '">' + eff + '%</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Efficiency</div></div>' +
        '<div><div style="font-size:13px;font-weight:700;color:var(--text-dim)">' + settleStr + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Avg Settle</div></div>' +
      '</div>' +
    '</div>';
  }).join('');
}

// ── Cashier Analytics ─────────────────────────────────────────────────────

function _renderStaffCashier(d) {
  var el = document.getElementById('staff-cashier-body');
  if (!el) return;
  if (!d) { el.innerHTML = _emptyState('Cashier data unavailable'); return; }

  var breakdown = (d.paymentBreakdown || []).slice(0, 5);
  var speed = d.settlementSpeed || {};

  el.innerHTML =
    _staffStatRow('Bills Processed', d.billsProcessed != null ? d.billsProcessed : '—', 'var(--violet)') +
    _staffStatRow('Pending Bills',   d.pendingBills   != null ? d.pendingBills   : '—', 'var(--amber)') +
    _staffStatRow('Settlement Rate', d.settlementRate != null ? d.settlementRate + '%' : '—',
      d.settlementRate >= 80 ? 'var(--emerald)' : d.settlementRate >= 50 ? '#f59e0b' : 'var(--crimson)') +
    _staffStatRow('Avg Bill Value',  d.avgBillValue  != null ? '₹' + _fmtNum(d.avgBillValue)  : '—', 'var(--emerald)') +
    // Payment method breakdown
    (breakdown.length ? '<div style="font-size:10px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:var(--text-dim);margin:14px 0 8px">Payment Mix</div>' +
      breakdown.map(function(m) {
        return '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:7px">' +
          '<div style="display:flex;align-items:center;gap:8px">' +
            '<div style="width:' + Math.max(3,(m.share||0)) + '%;height:6px;min-width:6px;max-width:60px;background:var(--violet);border-radius:6px;opacity:0.7"></div>' +
            '<span style="font-size:12px;color:var(--text-dim)">' + _esc(m.method) + '</span>' +
          '</div>' +
          '<span style="font-size:12px;font-weight:700">' + m.count + ' <span style="color:var(--text-dim);font-weight:400">(' + (m.share||0) + '%)</span></span>' +
        '</div>';
      }).join('') : '') +
    // Settlement speed
    (speed.fast != null ? '<div style="font-size:10px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:var(--text-dim);margin:14px 0 8px">Settlement Speed</div>' +
      '<div style="display:flex;gap:10px">' +
        _speedPill('⚡ Fast', speed.fast, 'var(--emerald)') +
        _speedPill('✅ Normal', speed.normal, '#f59e0b') +
        _speedPill('🐢 Slow', speed.slow, 'var(--crimson)') +
      '</div>' : '');
}

function _speedPill(label, val, color) {
  return '<div style="flex:1;text-align:center;padding:8px 6px;background:var(--surface3);border-radius:8px;border:1px solid var(--edge)">' +
    '<div style="font-size:16px;font-weight:800;color:' + color + '">' + (val || 0) + '</div>' +
    '<div style="font-size:10px;color:var(--text-dim);margin-top:2px">' + label + '</div>' +
  '</div>';
}

// ── Kitchen Productivity ──────────────────────────────────────────────────

function _renderStaffKitchen(d) {
  var el = document.getElementById('staff-kitchen-body');
  if (!el) return;
  if (!d) { el.innerHTML = _emptyState('Kitchen data unavailable'); return; }

  var channels = (d.workloadByChannel || []).slice(0, 4);
  var peak = d.peakHour;

  el.innerHTML =
    _staffStatRow('Total KOTs',      d.totalKOTs      != null ? d.totalKOTs      : '—', 'var(--text)') +
    _staffStatRow('Prepared',        d.preparedKOTs   != null ? d.preparedKOTs   : '—', 'var(--emerald)') +
    _staffStatRow('Completion Rate', d.completionRate != null ? d.completionRate + '%' : '—',
      d.completionRate >= 80 ? 'var(--emerald)' : d.completionRate >= 50 ? '#f59e0b' : 'var(--crimson)') +
    _staffStatRow('Avg Prep Time',   d.avgPrepTimeMin != null ? d.avgPrepTimeMin + ' min' : '—', 'var(--violet)') +
    _staffStatRow('Delayed KOTs',    d.delayedKOTs    != null ? d.delayedKOTs    : '—', 'var(--crimson)') +
    (peak ? _staffStatRow('Peak Hour', _fmtHour(peak.hour) + ' (' + peak.kots + ' KOTs)', 'var(--amber)') : '') +
    (channels.length ? '<div style="font-size:10px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:var(--text-dim);margin:14px 0 8px">Channel Load</div>' +
      channels.map(function(c) {
        return '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">' +
          '<span style="font-size:12px;color:var(--text-dim);text-transform:capitalize">' + _esc(c.source) + '</span>' +
          '<span style="font-size:12px;font-weight:700">' + c.total + ' <span style="color:var(--emerald)">(' + (c.completionRate||0) + '%)</span></span>' +
        '</div>';
      }).join('') : '');
}

// ── Activity Intelligence ─────────────────────────────────────────────────

function _renderStaffActivity(d) {
  var el = document.getElementById('staff-activity-list');
  if (!el) return;

  var events = (d && Array.isArray(d.activityTimeline)) ? d.activityTimeline : [];

  if (d && d.totalEvents != null) {
    var ctr = document.getElementById('staff-activity-count');
    if (ctr) ctr.textContent = d.totalEvents + ' events today';
  }

  if (!events.length) {
    el.innerHTML = _emptyState('No activity recorded for this period');
    return;
  }

  var actionIcons = {
    'Bill settled':         '💳',
    'Order prepared':       '✅',
    'Preparation started':  '🍳',
    'Order cancelled':      '❌',
    'Order placed':         '📋',
  };

  el.innerHTML = events.slice(0, 20).map(function (e) {
    var icon   = actionIcons[e.action] || '📌';
    var isBill = e.action === 'Bill settled';
    var actorColor = e.actor === 'System' ? 'var(--text-dim)' : 'var(--violet)';
    var timeAgo = e.elapsed != null ? e.elapsed + 'm ago' : '';

    return '<div style="display:flex;align-items:center;gap:12px;padding:9px 14px;background:var(--surface);border:1px solid var(--edge);border-radius:9px">' +
      '<span style="font-size:18px;flex-shrink:0">' + icon + '</span>' +
      '<div style="flex:1;min-width:0">' +
        '<div style="font-size:13px;font-weight:600">' +
          '<span style="color:' + actorColor + '">' + _esc(e.actor) + '</span>' +
          '<span style="color:var(--text-dim);font-weight:400"> · ' + _esc(e.action) + '</span>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--text-dim);margin-top:2px">' +
          (e.table && e.table !== '—' ? 'Table ' + _esc(e.table) : 'Takeaway') +
          (e.source ? ' · ' + _esc(e.source) : '') +
        '</div>' +
      '</div>' +
      '<div style="text-align:right;flex-shrink:0">' +
        (isBill && e.amount ? '<div style="font-size:13px;font-weight:800;color:var(--emerald)">₹' + _fmtNum(e.amount) + '</div>' : '') +
        '<div style="font-size:11px;color:var(--text-dim)">' + timeAgo + '</div>' +
      '</div>' +
    '</div>';
  }).join('');
}

// ── Shared render helpers ─────────────────────────────────────────────────

function _staffStatRow(label, val, color) {
  return '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--edge)">' +
    '<span style="font-size:13px;color:var(--text-dim)">' + label + '</span>' +
    '<span style="font-weight:700;color:' + (color || 'var(--text)') + '">' + val + '</span>' +
  '</div>';
}

function _fmtNum(n) {
  if (n == null || isNaN(n)) return '—';
  if (n >= 100000) return (n/100000).toFixed(1) + 'L';
  if (n >= 1000)   return (n/1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

function _fmtHour(h) {
  if (h == null) return '—';
  var ampm = h >= 12 ? 'PM' : 'AM';
  var h12  = h % 12 || 12;
  return h12 + ':00 ' + ampm;
}

// ── Loading / error helpers ───────────────────────────────────────────────

function _staffSetLoading(loading) {
  if (!loading) return;
  ['staff-waiter-list','staff-cashier-body','staff-kitchen-body','staff-activity-list'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = '<div style="height:80px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
  });
  ['staff-kpi-orders','staff-kpi-settle-rate','staff-kpi-revenue','staff-kpi-waiters','staff-kpi-kitchen','staff-kpi-bills'].forEach(function(id) {
    _setText(id, '…');
  });
}

function _staffShowError(msg) {
  ['staff-waiter-list','staff-cashier-body','staff-kitchen-body','staff-activity-list'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = _emptyState('⚠️ ' + msg);
  });
}

// ── Wire into showPage() ──────────────────────────────────────────────────
(function () {
  var _origShowPageStaff = typeof window.showPage === 'function' ? window.showPage : null;
  window.showPage = function (name) {
    if (_origShowPageStaff) _origShowPageStaff(name);
    if (name === 'staff' && !_staffPageLoaded) {
      setTimeout(_loadStaffPage, 100);
    }
  };
})();

console.log('[Intelligence] ✅ Staff Performance Analytics UI loaded (Phase 7J.7).');
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7J.10 — Forecasting Foundation UI Layer
//  intelligence/intelligence.js — Forecast page module
//
//  This module is a CONSUMER only.
//  All forecast computation happens on the backend (/api/forecast/*).
//  This file: fetches via AnalyticsAPI.fetchForecast*, renders UI cards.
//
//  Design rules:
//    • Zero arithmetic — values come pre-computed from the API
//    • Lazy-loaded on first showPage('forecast') call
//    • Auto-invalidates on ORDER_CREATED / PAYMENT_SUCCESS via AnalyticsAPI
//    • Isolated from dashboard runtime; no shared mutable state
// ═══════════════════════════════════════════════════════════════════════════

var _forecastPageLoaded = false;
var _forecastCurrentRange = 'week';

// ── Entry point ───────────────────────────────────────────────────────────

function _loadForecastPage(range) {
  _forecastCurrentRange = range || document.getElementById('forecast-range')?.value || 'week';
  _forecastSetLoading();

  if (typeof AnalyticsAPI === 'undefined' || typeof AnalyticsAPI.fetchForecastAll !== 'function') {
    _forecastShowError('Forecast API not available. Ensure analytics-api.js is loaded.');
    return;
  }

  AnalyticsAPI.fetchForecastAll(_forecastCurrentRange)
    .then(function (data) {
      _forecastPageLoaded = true;
      _renderForecastPage(data);
    })
    .catch(function (err) {
      _forecastShowError('Could not load forecast data. ' + (err.message || ''));
      console.warn('[Intelligence][Forecast] Load error:', err);
    });
}

function _refreshForecastPage() {
  _forecastPageLoaded = false;
  if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateForecast) {
    AnalyticsAPI.invalidateForecast();
  }
  _loadForecastPage(_forecastCurrentRange);
}

function _onForecastRangeChange() {
  var sel = document.getElementById('forecast-range');
  _forecastPageLoaded = false;
  _loadForecastPage(sel ? sel.value : 'week');
}

// ── Render all forecast sections ──────────────────────────────────────────

function _renderForecastPage(data) {
  var sales    = data.sales    || {};
  var peak     = data.peakHours || {};
  var items    = data.items    || {};
  var staffing = data.staffing || {};

  _renderForecastKPIs(sales, peak, items, staffing);
  _renderForecastSalesChart(sales);
  _renderForecastPeakChart(peak);
  _renderForecastItems(items);
  _renderForecastStaffing(staffing);
  _renderForecastCategories(items);
}

// ── KPI Banner ────────────────────────────────────────────────────────────

function _renderForecastKPIs(sales, peak, items, staffing) {
  var _s = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };

  // Projected Revenue
  var projRev = sales.projectedRevenue || 0;
  _s('fc-kpi-revenue', '₹' + (projRev >= 1000 ? (projRev/1000).toFixed(1) + 'K' : projRev));
  _s('fc-kpi-revenue-label', (sales.forecastLabel || 'Next Period') + ' estimate');

  // Projected Orders
  _s('fc-kpi-orders', sales.projectedOrders || '—');
  _s('fc-kpi-orders-label', (sales.forecastLabel || 'Next Period') + ' estimate');

  // Peak Rush Hour
  _s('fc-kpi-peak', peak.rushHourSummary || peak.peakHour || '—');
  _s('fc-kpi-peak-sub', peak.peakHourOrders ? peak.peakHourOrders + ' avg orders' : 'Expected rush window');

  // Top Demand Item
  _s('fc-kpi-item', items.topItem || '—');
  _s('fc-kpi-item-sub', items.topItemCount ? items.topItemCount + ' orders this period' : 'Most demanded');
}

// ── Sales Trend mini-chart (SVG bar chart) ────────────────────────────────

function _renderForecastSalesChart(sales) {
  var el = document.getElementById('fc-sales-chart');
  if (!el) return;

  var series = (sales.revenueSeries || []).slice(-14); // max 14 bars
  var labels = (sales.days || []).slice(-14).map(function (d) { return d.slice(5); }); // MM-DD
  var max = Math.max.apply(null, series.concat([1]));

  var projRev = sales.projectedRevenue || 0;
  var _s = function (id, v) { var e = document.getElementById(id); if (e) e.textContent = v; };

  // Growth rate badge
  var gr = sales.growthRate || 0;
  var grEl = document.getElementById('fc-sales-growth');
  if (grEl) {
    grEl.textContent = (gr >= 0 ? '▲ +' : '▼ ') + gr + '% trend';
    grEl.style.color = gr >= 0 ? 'var(--emerald,#34d399)' : '#f87171';
  }

  _s('fc-sales-sub', 'Revenue trend (' + (series.length) + ' data points)');
  _s('fc-sales-projection', '₹' + (projRev >= 1000 ? (projRev/1000).toFixed(1) + 'K' : projRev));
  _s('fc-sales-projection-label', (sales.forecastLabel || 'Next period') + ' · Linear trend projection');

  if (!series.length) { el.innerHTML = '<div style="color:var(--text-dim);font-size:13px;text-align:center;padding-top:40px">No data for this period</div>'; return; }

  var W = 420, H = 130, PAD = 8, barW = Math.max(4, Math.floor((W - PAD * 2) / series.length) - 3);
  var svgBars = series.map(function (v, i) {
    var h = max > 0 ? Math.round((v / max) * (H - 30)) : 0;
    var x = PAD + i * ((W - PAD * 2) / series.length);
    var y = H - 20 - h;
    var pct = max > 0 ? Math.round((v/max)*100) : 0;
    return '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + h + '" rx="3"' +
      ' fill="url(#fcBarGrad)" opacity="' + (0.5 + pct * 0.005) + '" />';
  }).join('');

  // Projection bar (slightly different color)
  var lastX = PAD + series.length * ((W - PAD * 2) / series.length);
  var projH = max > 0 ? Math.round((projRev / max) * (H - 30)) : 0;
  var projBar = '<rect x="' + lastX + '" y="' + (H - 20 - projH) + '" width="' + barW + '" height="' + projH + '" rx="3" fill="#c4b5fd" opacity="0.9"/>' +
    '<text x="' + (lastX + barW/2) + '" y="' + (H - 20 - projH - 4) + '" text-anchor="middle" font-size="9" fill="#c4b5fd" font-family="inherit">►</text>';

  el.innerHTML = '<svg viewBox="0 0 ' + (W+60) + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%">' +
    '<defs><linearGradient id="fcBarGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#a78bfa"/><stop offset="100%" stop-color="#7c3aed" stop-opacity="0.6"/></linearGradient></defs>' +
    svgBars + projBar +
    '<text x="' + (lastX + barW/2) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="9" fill="#c4b5fd" font-family="inherit">Proj</text>' +
    '</svg>';
}

// ── Peak Hours bar chart ──────────────────────────────────────────────────

function _renderForecastPeakChart(peak) {
  var el = document.getElementById('fc-peak-chart');
  if (!el) return;

  var series = (peak.hourSeries || []).slice(8, 24); // 8AM–midnight relevant
  if (!series.length) { el.innerHTML = '<div style="color:var(--text-dim);font-size:13px;text-align:center;padding-top:40px">No hourly data</div>'; return; }

  var max = Math.max.apply(null, series.map(function (h) { return h.orders; }).concat([1]));
  var W = 380, H = 130, PAD = 4;
  var barW = Math.max(3, Math.floor((W - PAD * 2) / series.length) - 2);

  var svgBars = series.map(function (h, i) {
    var heightPx = max > 0 ? Math.round((h.orders / max) * (H - 28)) : 0;
    var x = PAD + i * ((W - PAD * 2) / series.length);
    var y = H - 18 - heightPx;
    var isPeak = h.orders >= max * 0.6;
    return '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + heightPx + '" rx="2" fill="' + (isPeak ? '#f59e0b' : '#6d28d9') + '" opacity="' + (isPeak ? '0.9' : '0.5') + '"/>' +
      (i % 3 === 0 ? '<text x="' + (x + barW/2) + '" y="' + (H - 4) + '" text-anchor="middle" font-size="8" fill="var(--text-dim,#888)" font-family="inherit">' + h.label + '</text>' : '');
  }).join('');

  el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%">' + svgBars + '</svg>';

  // Rush windows chips
  var listEl = document.getElementById('fc-peak-windows-list');
  if (listEl) {
    var windows = peak.peakWindows || [];
    if (!windows.length) {
      listEl.innerHTML = '<span style="color:var(--text-dim);font-size:13px">No clear rush window detected</span>';
    } else {
      listEl.innerHTML = windows.map(function (w) {
        return '<span style="background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.25);color:#fbbf24;padding:4px 12px;border-radius:20px;font-size:12px;font-weight:700">⚡ ' + w.label + '</span>';
      }).join('');
    }
  }
}

// ── Item Demand List ──────────────────────────────────────────────────────

function _renderForecastItems(items) {
  var el = document.getElementById('fc-items-list');
  if (!el) return;

  var top = (items.topItems || []).slice(0, 8);
  if (!top.length) { el.innerHTML = '<div style="color:var(--text-dim);font-size:13px">No item data available</div>'; return; }

  var maxCount = top[0].count || 1;
  el.innerHTML = top.map(function (item) {
    var pct = Math.round((item.count / maxCount) * 100);
    var rankColors = ['#a78bfa','#818cf8','#60a5fa','#34d399','#fbbf24'];
    var color = rankColors[Math.min(item.rank - 1, rankColors.length - 1)];
    return '<div style="display:flex;align-items:center;gap:10px">' +
      '<span style="font-size:11px;font-weight:700;color:' + color + ';width:18px;text-align:center">#' + item.rank + '</span>' +
      '<div style="flex:1;min-width:0">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:3px">' +
          '<span style="font-size:13px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px">' + _escHtml(item.name) + '</span>' +
          '<span style="font-size:12px;color:var(--text-dim);font-weight:600;flex-shrink:0">' + item.count + ' orders</span>' +
        '</div>' +
        '<div style="height:4px;background:rgba(255,255,255,0.07);border-radius:3px;overflow:hidden">' +
          '<div style="height:100%;width:' + pct + '%;background:' + color + ';border-radius:3px;transition:width 0.4s"></div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('');
}

// ── Staffing Outlook ──────────────────────────────────────────────────────

function _renderForecastStaffing(staffing) {
  var _s = function (id, v) { var e = document.getElementById(id); if (e) e.textContent = v; };

  _s('fc-staff-waiters', staffing.totalWaiters || '—');
  _s('fc-staff-peak-need', staffing.peakRecommendedStaff ? staffing.peakRecommendedStaff + ' staff' : '—');
  _s('fc-staff-kitchen', staffing.kitchenPressureLabel || '—');
  _s('fc-staff-peak-hour', staffing.peakStaffHour || '—');

  // Waiter pressure bars
  var listEl = document.getElementById('fc-waiter-pressure');
  if (!listEl) return;

  var waiters = (staffing.waiterLoad || []).slice(0, 5);
  if (!waiters.length) { listEl.innerHTML = '<div style="color:var(--text-dim);font-size:13px">No waiter data available</div>'; return; }

  var maxOrders = waiters[0].orders || 1;
  var pressureColors = { High: '#f87171', Medium: '#fbbf24', Low: '#34d399' };

  listEl.innerHTML = waiters.map(function (w) {
    var pct = Math.round((w.orders / maxOrders) * 100);
    var color = pressureColors[w.pressureLevel] || '#a78bfa';
    return '<div style="display:flex;align-items:center;gap:10px">' +
      '<span style="font-size:12px;color:var(--text);font-weight:600;width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + _escHtml(w.name) + '</span>' +
      '<div style="flex:1;height:6px;background:rgba(255,255,255,0.06);border-radius:4px;overflow:hidden">' +
        '<div style="height:100%;width:' + pct + '%;background:' + color + ';border-radius:4px"></div>' +
      '</div>' +
      '<span style="font-size:11px;color:' + color + ';font-weight:700;width:50px;text-align:right">' + w.pressureLevel + '</span>' +
    '</div>';
  }).join('');
}

// ── Category Demand Trends ────────────────────────────────────────────────

function _renderForecastCategories(items) {
  var el = document.getElementById('fc-category-list');
  if (!el) return;

  var cats = (items.categoryTrends || []).slice(0, 8);
  var totalEl = document.getElementById('fc-cat-total');

  if (!cats.length) {
    el.innerHTML = '<div style="color:var(--text-dim);font-size:13px">No category data available for this period</div>';
    if (totalEl) totalEl.textContent = '';
    return;
  }

  if (totalEl) totalEl.textContent = cats.length + ' categories tracked';

  var maxCount = cats[0].orderCount || 1;
  var catColors = ['#a78bfa','#818cf8','#60a5fa','#34d399','#fbbf24','#fb923c','#f472b6','#94a3b8'];

  el.innerHTML = '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px">' +
    cats.map(function (c, i) {
      var pct = Math.round((c.orderCount / maxCount) * 100);
      var color = catColors[i % catColors.length];
      return '<div style="background:rgba(167,139,250,0.05);border:1px solid rgba(167,139,250,0.1);border-radius:10px;padding:10px 14px">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">' +
          '<span style="font-size:13px;font-weight:600;color:var(--text)">' + _escHtml(c.category || 'Uncategorised') + '</span>' +
          '<span style="font-size:11px;font-weight:700;color:' + color + '">#' + c.rank + '</span>' +
        '</div>' +
        '<div style="height:5px;background:rgba(255,255,255,0.06);border-radius:3px;overflow:hidden;margin-bottom:5px">' +
          '<div style="height:100%;width:' + pct + '%;background:' + color + ';border-radius:3px"></div>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--text-dim)">' + c.orderCount + ' orders</div>' +
      '</div>';
    }).join('') + '</div>';
}

// ── Utility: escape HTML ──────────────────────────────────────────────────

function _escHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Loading / Error states ────────────────────────────────────────────────

function _forecastSetLoading() {
  var loadHtml = '<div style="height:80px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
  ['fc-sales-chart','fc-peak-chart','fc-items-list','fc-waiter-pressure','fc-category-list'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = loadHtml;
  });
  ['fc-kpi-revenue','fc-kpi-orders','fc-kpi-peak','fc-kpi-item',
   'fc-staff-waiters','fc-staff-peak-need','fc-staff-kitchen','fc-staff-peak-hour',
   'fc-sales-projection'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.textContent = '…';
  });
}

function _forecastShowError(msg) {
  ['fc-sales-chart','fc-peak-chart','fc-items-list','fc-waiter-pressure','fc-category-list'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = '<div style="color:#f87171;font-size:13px;padding:10px">⚠️ ' + msg + '</div>';
  });
}

// ── Wire into showPage() ──────────────────────────────────────────────────

(function () {
  var _origShowPage = typeof window.showPage === 'function' ? window.showPage : null;
  window.showPage = function (name) {
    if (_origShowPage) _origShowPage(name);
    if (name === 'forecast' && !_forecastPageLoaded) {
      setTimeout(_loadForecastPage, 100);
    }
  };
})();

// Expose public hooks
window._loadForecastPage    = _loadForecastPage;
window._refreshForecastPage = _refreshForecastPage;
window._onForecastRangeChange = _onForecastRangeChange;

console.log('[Intelligence] ✅ Phase 7J.10 — Forecasting Foundation UI loaded.');
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.INTEL.3 — STAFF DISCOUNT INTELLIGENCE
//  intelligence/intelligence.js — Discount Intelligence Module
//
//  Adds to Intelligence → Staff Analytics:
//    7F.DISCOUNT.INTEL.3.1 — Staff Discount Metrics (enhanced KPIs)
//    7F.DISCOUNT.INTEL.3.2 — Top Discount Staff cards
//    7F.DISCOUNT.INTEL.3.3 — Override Analytics (manager approval tracking)
//    7F.DISCOUNT.INTEL.3.4 — Security & Fraud Signals
//    7F.DISCOUNT.INTEL.3.5 — Lightweight async runtime (cached, debounced)
//
//  Architecture:
//    DiscountAuditPipeline (in-memory) → AnalyticsAPI.fetchDiscountStats()
//    → _renderDiscountIntelligence() → DOM injection (non-blocking)
//
//  Design rules:
//    • Async aggregation — never blocks staff page render
//    • Cached — reuses AnalyticsAPI cache; no duplicate fetches
//    • Lightweight — zero heavy calculations in this file
//    • Additive — does NOT replace existing _renderStaffDiscountStats()
//    • Non-duplicating — checks for existing elements before rendering
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function _discountIntelModule() {

  // ── State ──────────────────────────────────────────────────────────────
  var _diLoaded      = false;
  var _diLoading     = false;
  var _diRange       = 'today';
  var _diRefreshTimer = null;

  // ── Helpers ────────────────────────────────────────────────────────────

  function _fmt(n, prefix) {
    if (n == null || isNaN(n)) return '—';
    prefix = prefix || '';
    if (n >= 100000) return prefix + (n/100000).toFixed(1) + 'L';
    if (n >= 1000)   return prefix + (n/1000).toFixed(1) + 'K';
    return prefix + String(Math.round(n));
  }

  function _esc2(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function _setText2(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function _spinner() {
    return '<div style="height:60px;display:flex;align-items:center;justify-content:center"><div class="spinner"></div></div>';
  }

  function _empty(msg) {
    return '<div style="height:48px;display:flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:12px">' + _esc2(msg || 'No data') + '</div>';
  }

  // ── Fraud signal severity ──────────────────────────────────────────────
  // Returns { level, color, label } based on staff behaviour patterns

  function _fraudLevel(s) {
    // Heuristic thresholds — foundation for future AI scoring
    var score = 0;
    if ((s.unauthorizedAttempts || 0) >= 5)                            score += 3;
    else if ((s.unauthorizedAttempts || 0) >= 2)                       score += 1;
    if ((s.overrideRequests || 0) >= 8)                                score += 2;
    else if ((s.overrideRequests || 0) >= 4)                           score += 1;
    if ((s.count || 0) >= 20)                                          score += 2;
    else if ((s.count || 0) >= 10)                                     score += 1;
    // High amount discounted relative to count
    if (s.count > 0 && (s.totalAmount / s.count) > 200)               score += 1;

    if (score >= 5) return { level: 'high',   color: 'var(--crimson)', label: '🔴 High Risk',   bg: 'rgba(220,38,38,0.08)',   border: 'rgba(220,38,38,0.3)' };
    if (score >= 2) return { level: 'medium', color: '#f59e0b',        label: '🟡 Watch',        bg: 'rgba(245,158,11,0.08)',  border: 'rgba(245,158,11,0.3)' };
    return              { level: 'low',    color: 'var(--emerald)', label: '🟢 Normal',       bg: 'rgba(16,185,129,0.07)', border: 'rgba(16,185,129,0.2)' };
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  7F.DISCOUNT.INTEL.3.2 — Top Discount Staff Cards
  // ═══════════════════════════════════════════════════════════════════════

  function _renderTopDiscountStaff(topStaff) {
    var el = document.getElementById('di-top-staff-cards');
    if (!el) return;

    if (!topStaff || !topStaff.length) {
      el.innerHTML = _empty('No discount activity recorded for this period');
      return;
    }

    var medalEmoji = ['🥇','🥈','🥉'];
    var podiumColors = ['#f59e0b','#94a3b8','#cd7c3f'];

    el.innerHTML = topStaff.slice(0, 5).map(function (s, idx) {
      var fraud = _fraudLevel(s);
      var medal = idx < 3
        ? '<span style="font-size:18px">' + medalEmoji[idx] + '</span>'
        : '<span style="font-size:12px;font-weight:800;color:var(--text-dim)">#' + (idx+1) + '</span>';

      var avgDisc = s.count > 0
        ? _fmt(Math.round(s.totalAmount / s.count), '₹')
        : '₹0';

      var overridePill = (s.overrideRequests || 0) > 0
        ? '<span style="font-size:9px;font-weight:700;color:#fcd34d;background:rgba(245,158,11,0.12);padding:1px 7px;border-radius:8px;border:1px solid rgba(245,158,11,0.3)">' + s.overrideRequests + ' override' + (s.overrideRequests > 1 ? 's' : '') + '</span>'
        : '';
      var blockedPill = (s.unauthorizedAttempts || 0) > 0
        ? '<span style="font-size:9px;font-weight:700;color:#fca5a5;background:rgba(220,38,38,0.1);padding:1px 7px;border-radius:8px;border:1px solid rgba(220,38,38,0.25)">' + s.unauthorizedAttempts + ' blocked</span>'
        : '';

      return '<div style="background:var(--surface);border:1px solid var(--edge);border-radius:12px;padding:14px 16px;display:flex;align-items:center;gap:14px;border-left:3px solid ' + fraud.color + '">' +
        // Rank
        '<div style="width:28px;text-align:center;flex-shrink:0">' + medal + '</div>' +
        // Avatar
        '<div style="width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg,#A78BFA,#7C3AED);display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:800;color:#fff;flex-shrink:0">' +
          _esc2((s.name || '?')[0].toUpperCase()) +
        '</div>' +
        // Info
        '<div style="flex:1;min-width:0">' +
          '<div style="font-size:13px;font-weight:700;margin-bottom:3px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
            _esc2(s.name || 'Staff') +
            '<span style="font-size:9px;font-weight:600;color:var(--text-dim);background:var(--surface3);padding:1px 6px;border-radius:8px;text-transform:capitalize">' + _esc2(s.role || '') + '</span>' +
            overridePill + blockedPill +
          '</div>' +
          '<div style="font-size:11px;color:var(--text-dim)">Avg discount: ' + avgDisc + ' per transaction</div>' +
        '</div>' +
        // Stats block
        '<div style="display:flex;gap:14px;text-align:center;flex-shrink:0">' +
          '<div><div style="font-size:18px;font-weight:800;color:var(--violet)">' + (s.count || 0) + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Discounts</div></div>' +
          '<div><div style="font-size:16px;font-weight:800;color:var(--emerald)">' + _fmt(s.totalAmount, '₹') + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600">Total</div></div>' +
          '<div><div style="font-size:13px;font-weight:800;padding:2px 8px;background:' + fraud.bg + ';border:1px solid ' + fraud.border + ';border-radius:8px;color:' + fraud.color + '">' + fraud.label + '</div><div style="font-size:10px;color:var(--text-dim);font-weight:600;margin-top:2px">Risk</div></div>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  7F.DISCOUNT.INTEL.3.3 — Override Analytics
  // ═══════════════════════════════════════════════════════════════════════

  function _renderOverrideAnalytics(stats) {
    var el = document.getElementById('di-override-list');
    if (!el) return;

    var totals = stats.totals || {};

    // Update summary KPIs
    _setText2('di-override-total',    totals.overrides || 0);
    _setText2('di-override-rejected', totals.rejected  || 0);
    _setText2('di-override-rate',     totals.overrides != null && totals.count != null && totals.count > 0
      ? Math.round((totals.overrides / totals.count) * 100) + '%'
      : '0%');

    // Override approvers breakdown — derived from topDiscounters who have overrideRequests > 0
    // or from a dedicated overrideApprovers list if available
    var approvers = (stats.overrideApprovers || []);

    // Fallback: find approver patterns from topDiscounters if dedicated list absent
    if (!approvers.length && stats.topDiscounters) {
      approvers = stats.topDiscounters
        .filter(function (s) { return (s.overrideRequests || 0) > 0; })
        .map(function (s) { return { name: s.name, role: s.role, approved: s.overrideRequests, count: s.count }; });
    }

    if (!approvers.length) {
      el.innerHTML = _empty('No override requests recorded for this period');
      return;
    }

    var maxApproved = Math.max.apply(null, approvers.map(function (a) { return a.approved || 0; }));

    el.innerHTML = approvers.slice(0, 8).map(function (a) {
      var pct = maxApproved > 0 ? Math.round(((a.approved || 0) / maxApproved) * 100) : 0;
      var roleColor = (a.role === 'manager' || a.role === 'admin' || a.role === 'owner') ? 'var(--emerald)' : 'var(--violet)';

      return '<div style="display:flex;align-items:center;gap:12px;padding:10px 14px;background:var(--surface);border:1px solid var(--edge);border-radius:10px">' +
        '<div style="width:36px;height:36px;border-radius:50%;background:linear-gradient(135deg,#34d399,#059669);display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:800;color:#fff;flex-shrink:0">' +
          _esc2((a.name || '?')[0].toUpperCase()) +
        '</div>' +
        '<div style="flex:1;min-width:0">' +
          '<div style="font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px">' +
            _esc2(a.name || 'Staff') +
            '<span style="font-size:9px;font-weight:600;color:' + roleColor + ';background:var(--surface3);padding:1px 6px;border-radius:8px;text-transform:capitalize">' + _esc2(a.role || '') + '</span>' +
          '</div>' +
          '<div style="width:100%;height:4px;background:var(--edge);border-radius:4px;margin-top:6px">' +
            '<div style="height:100%;width:' + pct + '%;background:var(--emerald);border-radius:4px;transition:width 0.4s"></div>' +
          '</div>' +
        '</div>' +
        '<div style="text-align:right;flex-shrink:0">' +
          '<div style="font-size:16px;font-weight:800;color:var(--emerald)">' + (a.approved || 0) + '</div>' +
          '<div style="font-size:10px;color:var(--text-dim);font-weight:600">overrides</div>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  7F.DISCOUNT.INTEL.3.4 — Security & Fraud Signals
  // ═══════════════════════════════════════════════════════════════════════

  function _renderFraudSignals(stats) {
    var el = document.getElementById('di-fraud-signals');
    if (!el) return;

    var topStaff = stats.topDiscounters || [];
    var totals   = stats.totals || {};

    // Build fraud signals list
    var signals = [];

    // Signal 1: excessive discount count
    topStaff.forEach(function (s) {
      if ((s.count || 0) >= 15) {
        signals.push({
          icon: '⚠️',
          color: 'var(--amber)',
          borderColor: 'rgba(245,158,11,0.35)',
          badgeBg: 'rgba(245,158,11,0.1)',
          title: _esc2(s.name) + ' — Excessive discounts',
          detail: (s.count) + ' discounts in period · ₹' + _fmt(s.totalAmount) + ' total',
          severity: 'warn',
        });
      }
    });

    // Signal 2: repeated failed overrides
    topStaff.forEach(function (s) {
      if ((s.unauthorizedAttempts || 0) >= 3) {
        signals.push({
          icon: '🚫',
          color: 'var(--crimson)',
          borderColor: 'rgba(220,38,38,0.35)',
          badgeBg: 'rgba(220,38,38,0.08)',
          title: _esc2(s.name) + ' — Repeated blocked attempts',
          detail: (s.unauthorizedAttempts) + ' unauthorized discount attempts',
          severity: 'critical',
        });
      }
    });

    // Signal 3: unusual override frequency
    topStaff.forEach(function (s) {
      if ((s.overrideRequests || 0) >= 6) {
        signals.push({
          icon: '🔑',
          color: '#f59e0b',
          borderColor: 'rgba(245,158,11,0.4)',
          badgeBg: 'rgba(245,158,11,0.08)',
          title: _esc2(s.name) + ' — High override frequency',
          detail: (s.overrideRequests) + ' manager overrides requested',
          severity: 'warn',
        });
      }
    });

    // Signal 4: aggregate blocked rate > 20%
    if (totals.count > 5 && totals.blocked != null) {
      var blockRate = Math.round((totals.blocked / totals.count) * 100);
      if (blockRate >= 20) {
        signals.push({
          icon: '📊',
          color: 'var(--crimson)',
          borderColor: 'rgba(220,38,38,0.3)',
          badgeBg: 'rgba(220,38,38,0.07)',
          title: 'High block rate detected — ' + blockRate + '% of discount requests blocked',
          detail: totals.blocked + ' of ' + totals.count + ' total discount attempts blocked',
          severity: 'critical',
        });
      }
    }

    // Update signal count badge
    _setText2('di-fraud-count', signals.length ? signals.length + ' signal' + (signals.length > 1 ? 's' : '') : 'Clean');

    if (!signals.length) {
      el.innerHTML = '<div style="display:flex;align-items:center;gap:12px;padding:14px 16px;background:rgba(16,185,129,0.06);border:1px solid rgba(16,185,129,0.2);border-radius:10px">' +
        '<span style="font-size:20px">✅</span>' +
        '<div><div style="font-size:13px;font-weight:700;color:var(--emerald)">No suspicious patterns detected</div>' +
        '<div style="font-size:11px;color:var(--text-dim);margin-top:2px">All staff discount behaviour appears normal for this period</div></div>' +
      '</div>';
      return;
    }

    // Sort: critical first
    signals.sort(function (a, b) { return a.severity === 'critical' ? -1 : 1; });

    el.innerHTML = signals.map(function (sig) {
      return '<div style="display:flex;align-items:flex-start;gap:12px;padding:12px 14px;background:' + sig.badgeBg + ';border:1px solid ' + sig.borderColor + ';border-left:3px solid ' + sig.color + ';border-radius:10px">' +
        '<span style="font-size:18px;flex-shrink:0">' + sig.icon + '</span>' +
        '<div style="flex:1;min-width:0">' +
          '<div style="font-size:12px;font-weight:700;color:var(--text);margin-bottom:3px">' + sig.title + '</div>' +
          '<div style="font-size:11px;color:var(--text-dim)">' + _esc2(sig.detail) + '</div>' +
        '</div>' +
        '<span style="font-size:9px;font-weight:700;text-transform:uppercase;color:' + sig.color + ';background:' + sig.badgeBg + ';padding:2px 8px;border-radius:6px;border:1px solid ' + sig.borderColor + ';flex-shrink:0;white-space:nowrap">' + (sig.severity === 'critical' ? '⚡ Critical' : '⚠ Warning') + '</span>' +
      '</div>';
    }).join('');
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  7F.DISCOUNT.INTEL.3.1 — Enhanced Discount Metrics KPIs
  // ═══════════════════════════════════════════════════════════════════════

  function _renderDiscountIntelKPIs(stats) {
    var totals = stats.totals || {};

    _setText2('di-kpi-total',       totals.count          != null ? totals.count          : '0');
    _setText2('di-kpi-amount',      totals.totalAmount     != null ? _fmt(totals.totalAmount, '₹') : '₹0');
    _setText2('di-kpi-avg',         totals.count > 0 && totals.totalAmount != null
      ? _fmt(Math.round(totals.totalAmount / totals.count), '₹')
      : '₹0');
    _setText2('di-kpi-overrides',   totals.overrides      != null ? totals.overrides      : '0');
    _setText2('di-kpi-blocked',     totals.blocked        != null ? totals.blocked        : '0');
    _setText2('di-kpi-staff-count', (stats.topDiscounters || []).length);
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  7F.DISCOUNT.INTEL.3.5 — Lightweight async loader
  // ═══════════════════════════════════════════════════════════════════════

  function _loadDiscountIntelligence(range) {
    if (_diLoading) return;
    _diRange = range || _diRange;
    _diLoading = true;

    // Show spinners in new sections
    ['di-top-staff-cards', 'di-override-list', 'di-fraud-signals'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.innerHTML = _spinner();
    });

    if (typeof AnalyticsAPI === 'undefined' || !AnalyticsAPI.fetchDiscountStats) {
      _diLoading = false;
      _setText2('di-error', 'AnalyticsAPI not available');
      return;
    }

    // Async — non-blocking fetch
    AnalyticsAPI.fetchDiscountStats(_diRange)
      .then(function (stats) {
        _diLoading = false;
        _diLoaded  = true;

        if (!stats) return;

        _renderDiscountIntelKPIs(stats);
        _renderTopDiscountStaff(stats.topDiscounters || []);
        _renderOverrideAnalytics(stats);
        _renderFraudSignals(stats);

        console.log('[Intelligence 7F.DISCOUNT.INTEL.3] ✅ Discount intelligence rendered. Staff tracked:', (stats.topDiscounters || []).length);
      })
      .catch(function (err) {
        _diLoading = false;
        console.warn('[Intelligence 7F.DISCOUNT.INTEL.3] Discount stats fetch failed:', err);
        ['di-top-staff-cards', 'di-override-list', 'di-fraud-signals'].forEach(function (id) {
          var el = document.getElementById(id);
          if (el) el.innerHTML = _empty('⚠️ Could not load discount data');
        });
      });
  }

  // ── Public: refresh on demand ──────────────────────────────────────────

  function _refreshDiscountIntelligence() {
    _diLoaded = false;
    if (typeof AnalyticsAPI !== 'undefined' && AnalyticsAPI.invalidateDiscountStats) {
      AnalyticsAPI.invalidateDiscountStats();
    }
    _loadDiscountIntelligence(_diRange);
  }

  // Expose for HTML onchange/onclick
  window._refreshDiscountIntelligence = _refreshDiscountIntelligence;

  window._onDiscountIntelRangeChange = function () {
    var sel = document.getElementById('di-range');
    if (sel) {
      _diLoaded = false;
      _loadDiscountIntelligence(sel.value);
    }
  };

  // ── Debounced reload when discount events fire ─────────────────────────

  function _scheduleDiscountIntelRefresh() {
    if (_diRefreshTimer) return;
    _diRefreshTimer = setTimeout(function () {
      _diRefreshTimer = null;
      // Only reload if the staff page is currently active (performance guard)
      var pg = document.getElementById('page-staff');
      if (pg && pg.classList.contains('active')) {
        _diLoaded = false;
        _loadDiscountIntelligence(_diRange);
      }
    }, 600);
  }

  // ── EventBus listeners ─────────────────────────────────────────────────

  if (typeof eventBus !== 'undefined') {
    eventBus.on('DISCOUNT_APPROVED',      _scheduleDiscountIntelRefresh);
    eventBus.on('DISCOUNT_OVERRIDE_USED', _scheduleDiscountIntelRefresh);
    eventBus.on('DISCOUNT_BLOCKED',       _scheduleDiscountIntelRefresh);
    eventBus.on('DISCOUNT_INTEL_UPDATE',  _scheduleDiscountIntelRefresh);
    eventBus.on('DISCOUNT_INTEL_HYDRATED', function () {
      _diLoaded = false;
      _scheduleDiscountIntelRefresh();
    });
  }

  // ── Wire into showPage('staff') ────────────────────────────────────────
  // Patches the existing showPage chain to also trigger discount intel load

  (function _attachToShowPage() {
    var _prev = typeof window.showPage === 'function' ? window.showPage : null;
    window.showPage = function (name) {
      if (_prev) _prev(name);
      if (name === 'staff' && !_diLoaded) {
        // Small delay to let existing staff load fire first
        setTimeout(function () {
          _loadDiscountIntelligence(_diRange);
        }, 200);
      }
    };
  }());

  // ── Also trigger when staff page is already active on first script load ─
  (function _autoLoadIfStaffActive() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        var pg = document.getElementById('page-staff');
        if (pg && pg.classList.contains('active')) {
          _loadDiscountIntelligence(_diRange);
        }
      });
    }
  }());

  console.log('[Intelligence 7F.DISCOUNT.INTEL.3] ✅ Discount Intelligence module loaded. Sections: TopStaff · OverrideAnalytics · FraudSignals · EnhancedKPIs.');

}());