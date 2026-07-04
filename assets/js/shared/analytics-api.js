// ═══════════════════════════════════════════════════════════════════════════
//  shared/analytics-api.js — TableFlow Phase 7J.1
//  Shared Analytics & CRM Data Layer
//
//  This is the SINGLE source of truth for all analytics data.
//  Both Dashboard (summary tiles only) and Intelligence (full analytics)
//  must go through this layer — never directly to the backend.
//
//  Architecture:
//    MongoDB/API
//         ↓
//    analytics-api.js  (this file)
//         ↓
//    Dashboard  ←→  Intelligence  ←→  Counter  ←→  Kitchen
//
//  Design rules:
//    • Zero UI — pure data layer
//    • Caching with configurable TTL per data type
//    • Cache invalidation via EventBus events
//    • All functions return Promises
//    • Never throws synchronously
//    • All errors surface via rejected Promises + optional fallback data
//
//  Exports (window.AnalyticsAPI):
//    fetchReports(range)          → analytics report for given range
//    fetchCustomers()             → full CRM customer list + stats
//    fetchCustomerOrders(phone)   → order history for one customer
//    invalidateReports(range?)    → bust cache (range or all)
//    invalidateCRM()              → bust CRM cache
//    onDataReady(cb)              → register a ready callback
//    status()                     → diagnostic info
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Config ───────────────────────────────────────────────────────────────
  var CACHE_TTL = {
    reports:   60 * 1000,   // 60 s — revenue data is moderately time-sensitive
    customers: 90 * 1000,   // 90 s — CRM data changes less frequently
    orders:    30 * 1000,   // 30 s — order history for drawer
  };

  // ── Internal state ────────────────────────────────────────────────────────
  var _cache = {
    reports:   {},   // keyed by range string
    customers: null, // single object { data, ts }
    orders:    {},   // keyed by phone number
  };

  var _inflight = {
    reports:   {},
    customers: null,
    orders:    {},
  };

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _apiBase() {
    if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    ) ? 'http://localhost:3000' : window.location.origin;
  }

  function _token() {
    if (typeof getToken === 'function') return getToken();
    return (
      localStorage.getItem('tf_token') ||
      localStorage.getItem('authToken') ||
      localStorage.getItem('token') ||
      ''
    );
  }

  function _headers() {
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token() };
  }

  function _log(msg, data) {
    if (data !== undefined) console.log('[AnalyticsAPI] ' + msg, data);
    else console.log('[AnalyticsAPI] ' + msg);
  }

  function _warn(msg, err) {
    if (err !== undefined) console.warn('[AnalyticsAPI] ' + msg, err);
    else console.warn('[AnalyticsAPI] ' + msg);
  }

  function _isFresh(entry, ttl) {
    return entry && entry.ts && (Date.now() - entry.ts < ttl);
  }

  // ── Public: fetchReports ──────────────────────────────────────────────────

  /**
   * Fetch analytics report for a given date range.
   * Returns cached data if fresh; deduplicates concurrent requests.
   *
   * @param {string} range  'today' | 'week' | 'month' | 'custom'
   * @param {string} [date] ISO date string for custom range
   * @returns {Promise<object>}
   */
  function fetchReports(range, date) {
    var cacheKey = range === 'custom' && date ? ('custom:' + date) : range;
    var cached = _cache.reports[cacheKey];

    if (_isFresh(cached, CACHE_TTL.reports)) {
      _log('Reports cache HIT for range=' + cacheKey);
      return Promise.resolve(cached.data);
    }

    // Deduplicate concurrent fetches
    if (_inflight.reports[cacheKey]) {
      _log('Reports fetch already in-flight for range=' + cacheKey);
      return _inflight.reports[cacheKey];
    }

    var qs = range === 'custom' && date
      ? ('range=custom&date=' + encodeURIComponent(date))
      : ('range=' + range);

    _log('Reports fetch START range=' + cacheKey);

    var promise = fetch(_apiBase() + '/api/reports?' + qs, {
      method: 'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      _cache.reports[cacheKey] = { data: data, ts: Date.now() };
      _log('Reports fetch OK range=' + cacheKey, data);
      return data;
    })
    .catch(function (err) {
      _warn('Reports fetch FAIL range=' + cacheKey, err);
      throw err;
    })
    .finally(function () {
      delete _inflight.reports[cacheKey];
    });

    _inflight.reports[cacheKey] = promise;
    return promise;
  }

  // ── Public: fetchCustomers ────────────────────────────────────────────────

  /**
   * Fetch full CRM customer list and stats.
   * @returns {Promise<{ customers: Array, stats: object }>}
   */
  function fetchCustomers() {
    if (_isFresh(_cache.customers, CACHE_TTL.customers)) {
      _log('Customers cache HIT');
      return Promise.resolve(_cache.customers.data);
    }

    if (_inflight.customers) {
      _log('Customers fetch already in-flight');
      return _inflight.customers;
    }

    _log('Customers fetch START');

    var promise = fetch(_apiBase() + '/api/customers', {
      method: 'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      _cache.customers = { data: data, ts: Date.now() };
      _log('Customers fetch OK', { count: (data.customers || []).length });
      return data;
    })
    .catch(function (err) {
      _warn('Customers fetch FAIL', err);
      throw err;
    })
    .finally(function () {
      _inflight.customers = null;
    });

    _inflight.customers = promise;
    return promise;
  }

  // ── Public: fetchCustomerOrders ───────────────────────────────────────────

  /**
   * Fetch recent orders for a specific customer by phone number.
   * @param {string} phone
   * @returns {Promise<Array>}
   */
  function fetchCustomerOrders(phone) {
    var cacheKey = phone || '_nophone';
    var cached = _cache.orders[cacheKey];

    if (_isFresh(cached, CACHE_TTL.orders)) {
      _log('Customer orders cache HIT phone=' + phone);
      return Promise.resolve(cached.data);
    }

    if (_inflight.orders[cacheKey]) {
      return _inflight.orders[cacheKey];
    }

    var promise = fetch(_apiBase() + '/api/orders', {
      method: 'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      var all = data.orders || [];
      var filtered = phone
        ? all.filter(function (o) { return o.phone === phone; })
            .sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); })
            .slice(0, 5)
        : [];
      _cache.orders[cacheKey] = { data: filtered, ts: Date.now() };
      return filtered;
    })
    .catch(function (err) {
      _warn('Customer orders fetch FAIL phone=' + phone, err);
      throw err;
    })
    .finally(function () {
      delete _inflight.orders[cacheKey];
    });

    _inflight.orders[cacheKey] = promise;
    return promise;
  }

  // ── Public: cache invalidation ────────────────────────────────────────────

  /**
   * Invalidate reports cache.
   * @param {string} [range] — if omitted, busts all ranges
   */
  function invalidateReports(range) {
    if (range) {
      delete _cache.reports[range];
      _log('Invalidated reports cache for range=' + range);
    } else {
      _cache.reports = {};
      _log('Invalidated ALL reports cache');
    }
  }

  /**
   * Invalidate CRM customer cache (and order sub-caches).
   */
  function invalidateCRM() {
    _cache.customers = null;
    _cache.orders = {};
    _log('Invalidated CRM + order cache');
  }

  // ── EventBus integration ──────────────────────────────────────────────────
  // Automatically invalidate caches when relevant events fire.
  // This runs once when the module loads.

  function _attachEventListeners() {
    if (typeof eventBus === 'undefined') {
      _warn('eventBus not available — cache auto-invalidation disabled.');
      return;
    }

    var REPORT_EVENTS = ['PAYMENT_SUCCESS', 'ORDER_PREPARED', 'ORDER_CANCELLED', 'CONFIG_UPDATED'];
    var CRM_EVENTS    = ['ORDER_CREATED', 'ORDER_UPDATED', 'PAYMENT_SUCCESS'];

    REPORT_EVENTS.forEach(function (evt) {
      eventBus.on(evt, function (payload) {
        _log('Auto-invalidating reports cache due to event: ' + evt, payload);
        invalidateReports();
      });
    });

    CRM_EVENTS.forEach(function (evt) {
      eventBus.on(evt, function (payload) {
        _log('Auto-invalidating CRM cache due to event: ' + evt, payload);
        invalidateCRM();
      });
    });

    _log('✅ EventBus listeners attached for auto cache invalidation.');

    // Phase 7J.2 — also bust the granular analytics caches on order/payment events
    var ANALYTICS_EVENTS = ['PAYMENT_SUCCESS', 'ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_CANCELLED', 'ORDER_PREPARED'];
    ANALYTICS_EVENTS.forEach(function (evt) {
      eventBus.on(evt, function () {
        invalidateAnalytics();
      });
    });
    _log('✅ Phase 7J.2: analytics granular cache invalidation listeners attached.');
  }

  // ── status() diagnostic ───────────────────────────────────────────────────

  function status() {
    var reportKeys = Object.keys(_cache.reports);
    return {
      cacheEntries: {
        reports:   reportKeys.map(function (k) {
          return { range: k, ageMs: Date.now() - (_cache.reports[k].ts || 0) };
        }),
        customers: _cache.customers ? { ageMs: Date.now() - _cache.customers.ts } : null,
        orders:    Object.keys(_cache.orders).length + ' entries',
      },
      inflight: {
        reports:   Object.keys(_inflight.reports),
        customers: !!_inflight.customers,
        orders:    Object.keys(_inflight.orders),
      },
      apiBase: _apiBase(),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  Phase 7J.2 — Shared Analytics API Layer
  //  Granular endpoints: /api/analytics/{revenue,orders,customers,items,payments}
  //
  //  These replace duplicated fetch logic across Intelligence, Reports, CRM,
  //  Dashboard, and any future consumers.  All modules call these functions —
  //  never fetch /api/analytics/* directly.
  //
  //  New exports:
  //    fetchRevenue(range, date)   → /api/analytics/revenue
  //    fetchOrders(range, date)    → /api/analytics/orders
  //    fetchCustomerStats(range)   → /api/analytics/customers (analytics layer)
  //    fetchItems(range, date)     → /api/analytics/items
  //    fetchPayments(range, date)  → /api/analytics/payments
  //    fetchAll(range, date)       → parallel fetch of all 5 endpoints
  //    invalidateAnalytics(key?)   → bust granular cache entries
  //    AnalyticsStore              → reactive shared state store
  // ═══════════════════════════════════════════════════════════════════════════

  // ── Extended cache & inflight slots ─────────────────────────────────────

  // Extend TTL config for granular endpoints
  CACHE_TTL.revenue   = 60 * 1000;
  CACHE_TTL.orders    = 60 * 1000;
  CACHE_TTL.custStats = 90 * 1000;
  CACHE_TTL.items     = 90 * 1000;
  CACHE_TTL.payments  = 60 * 1000;

  _cache.revenue   = {};   // keyed by range:date
  _cache.orders    = _cache.orders || {};   // already used for customer orders — keep separate
  _cache.ordersAna = {};   // analytics orders endpoint cache (separate from customer order history)
  _cache.custStats = {};
  _cache.items     = {};
  _cache.payments  = {};

  // Phase 7J.4 — Customer Intelligence caches
  _cache.intelligence = null;
  _cache.vip          = null;
  _cache.repeat       = null;
  _cache.behavior     = null;
  _inflight.intelligence = null;
  _inflight.vip          = null;
  _inflight.repeat       = null;
  _inflight.behavior     = null;

  _inflight.revenue   = {};
  _inflight.ordersAna = {};
  _inflight.custStats = {};
  _inflight.items     = {};
  _inflight.payments  = {};

  // ── Internal analytics fetch factory ────────────────────────────────────

  /**
   * Generic fetch-with-cache-and-dedup helper for /api/analytics/* endpoints.
   * @param {string}  endpoint    e.g. 'revenue'
   * @param {object}  cacheStore  reference to the relevant _cache sub-object
   * @param {object}  inflightStore
   * @param {number}  ttl
   * @param {string}  range
   * @param {string}  [date]
   */
  function _fetchAnalytics(endpoint, cacheStore, inflightStore, ttl, range, date) {
    var cacheKey = date ? (range + ':' + date) : range;

    if (_isFresh(cacheStore[cacheKey], ttl)) {
      _log('analytics/' + endpoint + ' cache HIT range=' + cacheKey);
      return Promise.resolve(cacheStore[cacheKey].data);
    }

    if (inflightStore[cacheKey]) {
      _log('analytics/' + endpoint + ' fetch in-flight range=' + cacheKey);
      return inflightStore[cacheKey];
    }

    var qs = 'range=' + encodeURIComponent(range);
    if (date) qs += '&date=' + encodeURIComponent(date);

    _log('analytics/' + endpoint + ' fetch START range=' + cacheKey);

    var promise = fetch(_apiBase() + '/api/analytics/' + endpoint + '?' + qs, {
      method:  'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      cacheStore[cacheKey] = { data: data, ts: Date.now() };
      _log('analytics/' + endpoint + ' fetch OK range=' + cacheKey, data);
      return data;
    })
    .catch(function (err) {
      _warn('analytics/' + endpoint + ' fetch FAIL range=' + cacheKey, err);
      throw err;
    })
    .finally(function () {
      delete inflightStore[cacheKey];
    });

    inflightStore[cacheKey] = promise;
    return promise;
  }

  // ── Phase 7J.2 Public: granular analytics fetchers ───────────────────────

  /**
   * Fetch revenue analytics (totalRevenue, aov, trend, etc.)
   * @param {string} range  'today' | 'week' | 'month' | 'custom'
   * @param {string} [date] ISO date string (only for custom range)
   * @returns {Promise<object>}
   */
  function fetchRevenue(range, date) {
    return _fetchAnalytics('revenue', _cache.revenue, _inflight.revenue, CACHE_TTL.revenue, range || 'today', date);
  }

  /**
   * Fetch order volume analytics (totalOrders, statusDist, ordersTrend, etc.)
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchOrders(range, date) {
    return _fetchAnalytics('orders', _cache.ordersAna, _inflight.ordersAna, CACHE_TTL.orders, range || 'today', date);
  }

  /**
   * Fetch customer segment analytics (total, repeat, vip, topSpenders, etc.)
   * This hits /api/analytics/customers — a richer endpoint than /api/customers.
   * For the full CRM list, continue using fetchCustomers().
   * @param {string} [range]  not used for customer stats (all-time); reserved for future
   * @returns {Promise<object>}
   */
  function fetchCustomerStats(range) {
    return _fetchAnalytics('customers', _cache.custStats, _inflight.custStats, CACHE_TTL.custStats, range || 'all', null);
  }

  // ── Phase 7J.4 — Customer Intelligence API functions ────────────────────────

  /**
   * Fetch full enriched customer intelligence list + summary stats.
   * Hits GET /api/customers/intelligence.
   * @returns {Promise<{ customers: Array, stats: object }>}
   */
  function fetchCustomerIntelligence() {
    var TTL = 90 * 1000;
    if (_isFresh(_cache.intelligence, TTL)) {
      _log('intelligence cache HIT');
      return Promise.resolve(_cache.intelligence.data);
    }
    if (_inflight.intelligence) {
      _log('intelligence fetch in-flight');
      return _inflight.intelligence;
    }
    _log('intelligence fetch START');
    var promise = fetch(_apiBase() + '/api/customers/intelligence', {
      method: 'GET', headers: _headers(),
    })
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) {
      _cache.intelligence = { data: data, ts: Date.now() };
      _log('intelligence fetch OK', { count: (data.customers || []).length });
      return data;
    })
    .catch(function (err) { _warn('intelligence fetch FAIL', err); throw err; })
    .finally(function () { _inflight.intelligence = null; });
    _inflight.intelligence = promise;
    return promise;
  }

  /**
   * Fetch VIP / high-value customer list + stats.
   * Hits GET /api/customers/vip.
   * @returns {Promise<{ customers: Array, stats: object }>}
   */
  function fetchVipCustomers() {
    var TTL = 90 * 1000;
    if (_isFresh(_cache.vip, TTL)) {
      _log('vip cache HIT');
      return Promise.resolve(_cache.vip.data);
    }
    if (_inflight.vip) return _inflight.vip;
    var promise = fetch(_apiBase() + '/api/customers/vip', {
      method: 'GET', headers: _headers(),
    })
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) {
      _cache.vip = { data: data, ts: Date.now() };
      _log('vip fetch OK', { count: (data.customers || []).length });
      return data;
    })
    .catch(function (err) { _warn('vip fetch FAIL', err); throw err; })
    .finally(function () { _inflight.vip = null; });
    _inflight.vip = promise;
    return promise;
  }

  /**
   * Fetch repeat-customer analytics and trends.
   * Hits GET /api/customers/repeat.
   * @returns {Promise<{ customers: Array, stats: object, trends: object }>}
   */
  function fetchRepeatCustomers() {
    var TTL = 90 * 1000;
    if (_isFresh(_cache.repeat, TTL)) {
      _log('repeat cache HIT');
      return Promise.resolve(_cache.repeat.data);
    }
    if (_inflight.repeat) return _inflight.repeat;
    var promise = fetch(_apiBase() + '/api/customers/repeat', {
      method: 'GET', headers: _headers(),
    })
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) {
      _cache.repeat = { data: data, ts: Date.now() };
      _log('repeat fetch OK');
      return data;
    })
    .catch(function (err) { _warn('repeat fetch FAIL', err); throw err; })
    .finally(function () { _inflight.repeat = null; });
    _inflight.repeat = promise;
    return promise;
  }

  /**
   * Fetch behavioral intelligence: top items, categories, payment methods, peak times.
   * Hits GET /api/customers/behavior.
   * @returns {Promise<{ topItems: Array, topCategories: Array, paymentBreakdown: object, peakTimes: Array, aovBuckets: object }>}
   */
  function fetchCustomerBehavior() {
    var TTL = 120 * 1000;
    if (_isFresh(_cache.behavior, TTL)) {
      _log('behavior cache HIT');
      return Promise.resolve(_cache.behavior.data);
    }
    if (_inflight.behavior) return _inflight.behavior;
    var promise = fetch(_apiBase() + '/api/customers/behavior', {
      method: 'GET', headers: _headers(),
    })
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) {
      _cache.behavior = { data: data, ts: Date.now() };
      _log('behavior fetch OK');
      return data;
    })
    .catch(function (err) { _warn('behavior fetch FAIL', err); throw err; })
    .finally(function () { _inflight.behavior = null; });
    _inflight.behavior = promise;
    return promise;
  }

  /**
   * Invalidate all Phase 7J.4 Customer Intelligence caches.
   */
  function invalidateCustomerIntelligence() {
    _cache.intelligence = null;
    _cache.vip          = null;
    _cache.repeat       = null;
    _cache.behavior     = null;
    invalidateCRM(); // also bust the legacy /api/customers cache
    _log('Customer Intelligence caches invalidated.');
  }

  /**
   * Fetch item intelligence analytics (topItems, categoryPerformance, etc.)
 (topItems, categoryPerformance, etc.)
   * @param {string} range
   * @param {string} [date]
   * @param {number} [limit]  max top items (default 10)
   * @returns {Promise<object>}
   */
  function fetchItems(range, date, limit) {
    var qs = 'range=' + encodeURIComponent(range || 'today');
    if (date) qs += '&date=' + encodeURIComponent(date);
    if (limit) qs += '&limit=' + encodeURIComponent(limit);
    var cacheKey = qs;
    if (_isFresh(_cache.items[cacheKey], CACHE_TTL.items)) {
      _log('analytics/items cache HIT ' + cacheKey);
      return Promise.resolve(_cache.items[cacheKey].data);
    }
    if (_inflight.items[cacheKey]) return _inflight.items[cacheKey];
    var promise = fetch(_apiBase() + '/api/analytics/items?' + qs, { method: 'GET', headers: _headers() })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (data) { _cache.items[cacheKey] = { data: data, ts: Date.now() }; return data; })
      .catch(function (err) { _warn('analytics/items FAIL', err); throw err; })
      .finally(function () { delete _inflight.items[cacheKey]; });
    _inflight.items[cacheKey] = promise;
    return promise;
  }

  /**
   * Fetch payment analytics (cashRev, onlineRev, unpaid, methodBreakdown, etc.)
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchPayments(range, date) {
    return _fetchAnalytics('payments', _cache.payments, _inflight.payments, CACHE_TTL.payments, range || 'today', date);
  }

  /**
   * Fetch all five analytics endpoints in parallel for a given range.
   * Returns a single object: { revenue, orders, customers, items, payments }
   * Individual failures degrade gracefully (null for that key).
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchAll(range, date) {
    var r = range || 'today';
    return Promise.all([
      fetchRevenue(r, date).catch(function (e) { _warn('fetchAll: revenue failed', e); return null; }),
      fetchOrders(r, date).catch(function (e) { _warn('fetchAll: orders failed', e); return null; }),
      fetchCustomerStats(r).catch(function (e) { _warn('fetchAll: customers failed', e); return null; }),
      fetchItems(r, date).catch(function (e) { _warn('fetchAll: items failed', e); return null; }),
      fetchPayments(r, date).catch(function (e) { _warn('fetchAll: payments failed', e); return null; }),
    ]).then(function (results) {
      return {
        revenue:   results[0],
        orders:    results[1],
        customers: results[2],
        items:     results[3],
        payments:  results[4],
      };
    });
  }

  // ── Cache invalidation (extended) ────────────────────────────────────────

  /**
   * Invalidate one or all granular analytics caches.
   * @param {string} [key]  'revenue'|'orders'|'customers'|'items'|'payments'|undefined (all)
   */
  function invalidateAnalytics(key) {
    var keys = key ? [key] : ['revenue', 'orders', 'customers', 'items', 'payments'];
    keys.forEach(function (k) {
      if (k === 'revenue')   { Object.keys(_cache.revenue).forEach(function (r) { delete _cache.revenue[r]; }); }
      if (k === 'orders')    { Object.keys(_cache.ordersAna).forEach(function (r) { delete _cache.ordersAna[r]; }); }
      if (k === 'customers') { Object.keys(_cache.custStats).forEach(function (r) { delete _cache.custStats[r]; }); }
      if (k === 'items')     { Object.keys(_cache.items).forEach(function (r) { delete _cache.items[r]; }); }
      if (k === 'payments')  { Object.keys(_cache.payments).forEach(function (r) { delete _cache.payments[r]; }); }
    });
    _log('Invalidated analytics cache(s): ' + keys.join(', '));
  }

  // Phase 7J.2 analytics cache invalidation is handled inside _attachEventListeners below.

  // ═══════════════════════════════════════════════════════════════════════════
  //  AnalyticsStore — Shared Reactive State Store (Phase 7J.2.6)
  //
  //  Provides a single in-memory state object that UI modules can subscribe to.
  //  Modules call AnalyticsStore.load(range) once; they observe via .subscribe().
  //  This eliminates duplicate fetch+render logic across Intelligence/Dashboard.
  //
  //  Usage:
  //    AnalyticsStore.subscribe(function(state) { renderDashboard(state); });
  //    AnalyticsStore.load('today');
  // ═══════════════════════════════════════════════════════════════════════════

  var AnalyticsStore = (function () {
    var _state = {
      loading:   false,
      error:     null,
      range:     null,
      revenue:   null,
      orders:    null,
      customers: null,
      items:     null,
      payments:  null,
      loadedAt:  null,
    };

    var _subscribers = [];

    function _notify() {
      var snapshot = Object.assign({}, _state);
      _subscribers.forEach(function (cb) {
        try { cb(snapshot); } catch (e) { console.warn('[AnalyticsStore] subscriber error', e); }
      });
    }

    /**
     * Subscribe to store updates.
     * @param {function} cb  Called with current state snapshot on every change.
     * @returns {function} Unsubscribe function.
     */
    function subscribe(cb) {
      _subscribers.push(cb);
      // Immediately call with current state if already loaded
      if (_state.loadedAt) {
        try { cb(Object.assign({}, _state)); } catch (e) { /* noop */ }
      }
      return function unsubscribe() {
        _subscribers = _subscribers.filter(function (s) { return s !== cb; });
      };
    }

    /**
     * Load analytics for the given range.
     * Fetches all five endpoints in parallel; notifies subscribers on each state change.
     * @param {string} range  'today' | 'week' | 'month'
     * @param {string} [date] ISO date for custom range
     * @returns {Promise<object>} Resolved with the loaded state snapshot.
     */
    function load(range, date) {
      _state.loading = true;
      _state.error   = null;
      _state.range   = range;
      _notify();

      return fetchAll(range, date)
        .then(function (results) {
          _state.revenue   = results.revenue;
          _state.orders    = results.orders;
          _state.customers = results.customers;
          _state.items     = results.items;
          _state.payments  = results.payments;
          _state.loading   = false;
          _state.loadedAt  = Date.now();
          _notify();
          return Object.assign({}, _state);
        })
        .catch(function (err) {
          _state.loading = false;
          _state.error   = err.message || 'Analytics load failed';
          _notify();
          throw err;
        });
    }

    /**
     * Return a snapshot of the current store state (read-only copy).
     */
    function getState() {
      return Object.assign({}, _state);
    }

    /**
     * Force a full reload by busting all caches then calling load().
     * @param {string} range
     * @param {string} [date]
     */
    function reload(range, date) {
      invalidateAnalytics();
      invalidateReports(range);
      return load(range, date);
    }

    return { subscribe: subscribe, load: load, reload: reload, getState: getState };
  }());

  // ═══════════════════════════════════════════════════════════════════════════
  //  Phase 7J.3 — Revenue Analytics Engine Client Layer
  //
  //  Four Revenue Engine endpoints (mirrors backend Phase 7J.3 routes):
  //    fetchRevenueSummary(range, date)   → /api/analytics/revenue/summary
  //    fetchRevenueTrends(range, date)    → /api/analytics/revenue/trends
  //    fetchRevenueAov(range, date)       → /api/analytics/revenue/aov
  //    fetchRevenuePayments(range, date)  → /api/analytics/revenue/payments
  //    fetchRevenueAll(range, date)       → parallel fetch of all four
  //
  //  All callers (Intelligence, Reports, future) must use these functions.
  //  Never fetch /api/analytics/revenue/* directly from UI code.
  // ═══════════════════════════════════════════════════════════════════════════

  // Extend cache slots for Revenue Engine endpoints
  CACHE_TTL.revSummary  = 60 * 1000;
  CACHE_TTL.revTrends   = 60 * 1000;
  CACHE_TTL.revAov      = 90 * 1000;
  CACHE_TTL.revPayments = 60 * 1000;

  _cache.revSummary  = {};
  _cache.revTrends   = {};
  _cache.revAov      = {};
  _cache.revPayments = {};

  _inflight.revSummary  = {};
  _inflight.revTrends   = {};
  _inflight.revAov      = {};
  _inflight.revPayments = {};

  /**
   * Fetch full revenue summary (completed, pending, cancelled, refunded).
   * @param {string} range  'today' | 'week' | 'month' | 'custom'
   * @param {string} [date] ISO date string
   * @returns {Promise<object>}
   */
  function fetchRevenueSummary(range, date) {
    return _fetchAnalytics('revenue/summary', _cache.revSummary, _inflight.revSummary, CACHE_TTL.revSummary, range || 'today', date);
  }

  /**
   * Fetch revenue trends with peak/low periods and growth rate.
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchRevenueTrends(range, date) {
    return _fetchAnalytics('revenue/trends', _cache.revTrends, _inflight.revTrends, CACHE_TTL.revTrends, range || 'today', date);
  }

  /**
   * Fetch AOV engine data (aov, avgBillSize, revenuePerTable, aovTrend).
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchRevenueAov(range, date) {
    return _fetchAnalytics('revenue/aov', _cache.revAov, _inflight.revAov, CACHE_TTL.revAov, range || 'today', date);
  }

  /**
   * Fetch payment mix analytics (cash/UPI/card/split/online vs offline).
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchRevenuePayments(range, date) {
    return _fetchAnalytics('revenue/payments', _cache.revPayments, _inflight.revPayments, CACHE_TTL.revPayments, range || 'today', date);
  }

  /**
   * Fetch all four Revenue Engine endpoints in parallel.
   * Returns { summary, trends, aov, payments }. Individual failures → null.
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function fetchRevenueAll(range, date) {
    var r = range || 'today';
    return Promise.all([
      fetchRevenueSummary(r, date).catch(function (e) { _warn('fetchRevenueAll: summary failed', e); return null; }),
      fetchRevenueTrends(r, date).catch(function (e) { _warn('fetchRevenueAll: trends failed', e); return null; }),
      fetchRevenueAov(r, date).catch(function (e) { _warn('fetchRevenueAll: aov failed', e); return null; }),
      fetchRevenuePayments(r, date).catch(function (e) { _warn('fetchRevenueAll: payments failed', e); return null; }),
    ]).then(function (results) {
      return { summary: results[0], trends: results[1], aov: results[2], payments: results[3] };
    });
  }

  /**
   * Invalidate Revenue Engine caches.
   * @param {string} [key] 'summary'|'trends'|'aov'|'payments'|undefined (all)
   */
  function invalidateRevenueEngine(key) {
    var buckets = {
      summary:  _cache.revSummary,
      trends:   _cache.revTrends,
      aov:      _cache.revAov,
      payments: _cache.revPayments,
    };
    var keys = key ? [key] : Object.keys(buckets);
    keys.forEach(function (k) {
      if (buckets[k]) {
        Object.keys(buckets[k]).forEach(function (r) { delete buckets[k][r]; });
      }
    });
    _log('Revenue Engine cache invalidated: ' + keys.join(', '));
  }

  // Wire Revenue Engine cache invalidation to order/payment events
  function _attachRevenueEngineListeners() {
    if (typeof eventBus === 'undefined') return;
    var REVENUE_EVENTS = ['PAYMENT_SUCCESS', 'ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_CANCELLED', 'ORDER_PREPARED'];
    REVENUE_EVENTS.forEach(function (evt) {
      eventBus.on(evt, function () { invalidateRevenueEngine(); });
    });
    _log('✅ Phase 7J.3: Revenue Engine cache invalidation listeners attached.');
  }

  // ── Expose globally ───────────────────────────────────────────────────────

  global.AnalyticsAPI = {
    // Phase 7J.1 — original shared API (preserved)
    fetchReports:         fetchReports,
    fetchCustomers:       fetchCustomers,
    fetchCustomerOrders:  fetchCustomerOrders,
    invalidateReports:    invalidateReports,
    invalidateCRM:        invalidateCRM,
    status:               status,

    // Phase 7J.2 — granular analytics endpoints
    fetchRevenue:         fetchRevenue,
    fetchOrders:          fetchOrders,
    fetchCustomerStats:   fetchCustomerStats,
    fetchItems:           fetchItems,
    fetchPayments:        fetchPayments,
    fetchAll:             fetchAll,
    invalidateAnalytics:  invalidateAnalytics,

    // Phase 7J.3 — Revenue Engine
    fetchRevenueSummary:    fetchRevenueSummary,
    fetchRevenueTrends:     fetchRevenueTrends,
    fetchRevenueAov:        fetchRevenueAov,
    fetchRevenuePayments:   fetchRevenuePayments,
    fetchRevenueAll:        fetchRevenueAll,
    invalidateRevenueEngine: invalidateRevenueEngine,

    // Phase 7J.4 — Customer Intelligence System
    fetchCustomerIntelligence:  fetchCustomerIntelligence,
    fetchVipCustomers:          fetchVipCustomers,
    fetchRepeatCustomers:       fetchRepeatCustomers,
    fetchCustomerBehavior:      fetchCustomerBehavior,
    invalidateCustomerIntelligence: invalidateCustomerIntelligence,
  };

  global.AnalyticsStore = AnalyticsStore;

  // Auto-attach event listeners after DOM loads
  function _attachAllListeners() {
    _attachEventListeners();
    _attachRevenueEngineListeners();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _attachAllListeners);
  } else {
    setTimeout(_attachAllListeners, 0);
  }

  _log('✅ Analytics API layer initialized (Phase 7J.1 + 7J.2 + 7J.3 + 7J.4). Revenue Engine + Customer Intelligence ready.');


  // ══════════════════════════════════════════════════════════════════════════
  //  Phase 7J.5 — ITEM INTELLIGENCE ENGINE
  //  Centralized fetch + cache layer for all item analytics APIs.
  //
  //  The UI is a consumer only — it never calculates analytics.
  //  All item intelligence flows through these functions.
  //
  //  Cache TTLs:
  //    intelligence : 90s  (full snapshot — heaviest call, cache longer)
  //    bestsellers  : 60s
  //    categories   : 60s
  //    modifiers    : 120s (modifier data changes rarely within a session)
  //    combos       : 120s
  // ══════════════════════════════════════════════════════════════════════════

  var ITEM_CACHE_TTL = {
    intelligence: 90  * 1000,
    bestsellers:  60  * 1000,
    categories:   60  * 1000,
    modifiers:    120 * 1000,
    combos:       120 * 1000,
  };

  var _itemCache    = { intelligence: {}, bestsellers: {}, categories: {}, modifiers: {}, combos: {} };
  var _itemInflight = { intelligence: {}, bestsellers: {}, categories: {}, modifiers: {}, combos: {} };

  function _itemCacheKey(range, date, extra) {
    return (range || 'today') + (date ? '_' + date : '') + (extra ? '_' + extra : '');
  }

  function _fetchItemEndpoint(endpoint, range, date, extra) {
    var cacheKey = _itemCacheKey(range, date, extra);
    if (_isFresh(_itemCache[endpoint][cacheKey], ITEM_CACHE_TTL[endpoint])) {
      _log('items/' + endpoint + ' cache HIT ' + cacheKey);
      return Promise.resolve(_itemCache[endpoint][cacheKey].data);
    }
    if (_itemInflight[endpoint][cacheKey]) return _itemInflight[endpoint][cacheKey];

    var qs = 'range=' + encodeURIComponent(range || 'today');
    if (date) qs += '&date=' + encodeURIComponent(date);
    if (extra) qs += '&' + extra;

    var promise = fetch(_apiBase() + '/api/items/' + endpoint + '?' + qs, { method: 'GET', headers: _headers() })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (data) {
        _itemCache[endpoint][cacheKey] = { data: data, ts: Date.now() };
        _log('items/' + endpoint + ' fetched OK');
        return data;
      })
      .catch(function (err) { _warn('items/' + endpoint + ' FAIL', err); throw err; })
      .finally(function () { delete _itemInflight[endpoint][cacheKey]; });

    _itemInflight[endpoint][cacheKey] = promise;
    return promise;
  }

  /**
   * Fetch the full item intelligence snapshot.
   * @param {string} range   today|week|month
   * @param {string} [date]  ISO date for custom range
   * @param {number} [limit] max top items (default 10)
   */
  function fetchItemIntelligence(range, date, limit) {
    return _fetchItemEndpoint('intelligence', range, date, limit ? 'limit=' + limit : null);
  }

  /**
   * Fetch bestseller analytics: topSelling, lowSelling, fastestMoving, frequentlyReordered.
   * @param {string} range
   * @param {string} [date]
   */
  function fetchBestsellers(range, date) {
    return _fetchItemEndpoint('bestsellers', range, date, null);
  }

  /**
   * Fetch category performance analytics.
   * @param {string} range
   * @param {string} [date]
   */
  function fetchItemCategories(range, date) {
    return _fetchItemEndpoint('categories', range, date, null);
  }

  /**
   * Fetch modifier / addon intelligence.
   * @param {string} range
   * @param {string} [date]
   * @param {number} [limit]
   */
  function fetchModifierIntelligence(range, date, limit) {
    return _fetchItemEndpoint('modifiers', range, date, limit ? 'limit=' + limit : null);
  }

  /**
   * Fetch combo intelligence (frequently co-ordered items).
   * @param {string} range
   * @param {string} [date]
   */
  function fetchComboIntelligence(range, date) {
    return _fetchItemEndpoint('combos', range, date, null);
  }

  /**
   * Invalidate all item intelligence caches (or a specific endpoint).
   * @param {string} [endpoint]  'intelligence'|'bestsellers'|'categories'|'modifiers'|'combos'|undefined (all)
   */
  function invalidateItemIntelligence(endpoint) {
    var keys = endpoint ? [endpoint] : Object.keys(_itemCache);
    keys.forEach(function (k) {
      if (_itemCache[k]) _itemCache[k] = {};
    });
    _log('Item Intelligence caches invalidated: ' + keys.join(', '));
  }

  // Auto-invalidate item caches on payment/order events (same triggers as reports)
  function _attachItemIntelligenceListeners() {
    if (typeof eventBus === 'undefined') return;
    ['PAYMENT_SUCCESS', 'ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_CANCELLED', 'CONFIG_UPDATED'].forEach(function (evt) {
      eventBus.on(evt, function () { invalidateItemIntelligence(); });
    });
    _log('Item Intelligence cache listeners attached.');
  }

  // Append listener attachment to the shared init
  var _origAttach = typeof _attachAllListeners === 'function' ? _attachAllListeners : null;
  // Patch _attachAllListeners to also attach item listeners (safe append)
  var _itemListenersAttached = false;
  function _ensureItemListeners() {
    if (_itemListenersAttached) return;
    _itemListenersAttached = true;
    _attachItemIntelligenceListeners();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _ensureItemListeners);
  } else {
    setTimeout(_ensureItemListeners, 0);
  }

  // ── Expose on AnalyticsAPI ────────────────────────────────────────────────
  global.AnalyticsAPI.fetchItemIntelligence      = fetchItemIntelligence;
  global.AnalyticsAPI.fetchBestsellers           = fetchBestsellers;
  global.AnalyticsAPI.fetchItemCategories        = fetchItemCategories;
  global.AnalyticsAPI.fetchModifierIntelligence  = fetchModifierIntelligence;
  global.AnalyticsAPI.fetchComboIntelligence     = fetchComboIntelligence;
  global.AnalyticsAPI.invalidateItemIntelligence = invalidateItemIntelligence;

  _log('✅ Item Intelligence Engine initialized (Phase 7J.5). Endpoints: intelligence | bestsellers | categories | modifiers | combos');

}(window));

// ══════════════════════════════════════════════════════════════════════════
//  Phase 7J.6 — OPERATIONAL INTELLIGENCE ENGINE — Client Layer
//
//  Provides cached fetch functions for the 5 backend operations endpoints.
//  UI modules (intelligence.js) are consumers only — they never calculate.
//
//  Cache TTLs (shorter than analytics — ops data is live):
//    overview : 20s   (live KPI snapshot)
//    kitchen  : 20s   (live kitchen load)
//    tables   : 30s   (table state changes slightly slower)
//    staff    : 45s   (waiter stats aggregate over session)
//    delays   : 15s   (SLA violations need freshest data)
//
//  New exports on AnalyticsAPI (appended after IIFE closes):
//    AnalyticsAPI.fetchOpsOverview()   → /api/operations/overview
//    AnalyticsAPI.fetchOpsKitchen()    → /api/operations/kitchen
//    AnalyticsAPI.fetchOpsTables()     → /api/operations/tables
//    AnalyticsAPI.fetchOpsStaff()      → /api/operations/staff
//    AnalyticsAPI.fetchOpsDelays()     → /api/operations/delays
//    AnalyticsAPI.fetchOpsAll()        → parallel fetch of all five
//    AnalyticsAPI.invalidateOps(key?)  → bust one or all ops caches
// ══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  var OPS_CACHE_TTL = {
    overview: 20  * 1000,
    kitchen:  20  * 1000,
    tables:   30  * 1000,
    staff:    45  * 1000,
    delays:   15  * 1000,
  };

  var _opsCache    = { overview: null, kitchen: null, tables: null, staff: null, delays: null };
  var _opsInflight = { overview: null, kitchen: null, tables: null, staff: null, delays: null };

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

  function _isFresh(entry, ttl) {
    return entry && entry.ts && (Date.now() - entry.ts < ttl);
  }

  function _log(msg) { console.log('[AnalyticsAPI/Ops] ' + msg); }
  function _warn(msg, err) { console.warn('[AnalyticsAPI/Ops] ' + msg, err); }

  function _fetchOpsEndpoint(key) {
    if (_isFresh(_opsCache[key], OPS_CACHE_TTL[key])) {
      _log('ops/' + key + ' cache HIT');
      return Promise.resolve(_opsCache[key].data);
    }
    if (_opsInflight[key]) {
      _log('ops/' + key + ' fetch in-flight');
      return _opsInflight[key];
    }
    _log('ops/' + key + ' fetch START');
    var promise = fetch(_apiBase() + '/api/operations/' + key, {
      method: 'GET',
      headers: _headers(),
    })
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) {
      _opsCache[key] = { data: data, ts: Date.now() };
      _log('ops/' + key + ' fetch OK');
      return data;
    })
    .catch(function (err) { _warn('ops/' + key + ' FAIL', err); throw err; })
    .finally(function () { _opsInflight[key] = null; });
    _opsInflight[key] = promise;
    return promise;
  }

  function fetchOpsOverview() { return _fetchOpsEndpoint('overview'); }
  function fetchOpsKitchen()  { return _fetchOpsEndpoint('kitchen');  }
  function fetchOpsTables()   { return _fetchOpsEndpoint('tables');   }
  function fetchOpsStaff()    { return _fetchOpsEndpoint('staff');    }
  function fetchOpsDelays()   { return _fetchOpsEndpoint('delays');   }

  function fetchOpsAll() {
    return Promise.all([
      fetchOpsOverview().catch(function (e) { _warn('overview failed', e); return null; }),
      fetchOpsKitchen().catch(function (e)  { _warn('kitchen failed', e);  return null; }),
      fetchOpsTables().catch(function (e)   { _warn('tables failed', e);   return null; }),
      fetchOpsStaff().catch(function (e)    { _warn('staff failed', e);    return null; }),
      fetchOpsDelays().catch(function (e)   { _warn('delays failed', e);   return null; }),
    ]).then(function (r) {
      return { overview: r[0], kitchen: r[1], tables: r[2], staff: r[3], delays: r[4] };
    });
  }

  function invalidateOps(key) {
    var keys = key ? [key] : Object.keys(_opsCache);
    keys.forEach(function (k) { _opsCache[k] = null; });
    _log('Ops caches invalidated: ' + keys.join(', '));
  }

  // Auto-invalidate on operational events
  function _attachOpsListeners() {
    if (typeof eventBus === 'undefined') return;
    ['ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_PREPARED', 'ORDER_CANCELLED', 'PAYMENT_SUCCESS'].forEach(function (evt) {
      eventBus.on(evt, function () { invalidateOps(); });
    });
    _log('✅ Phase 7J.6: Ops cache invalidation listeners attached.');
  }

  var _opsListenersAttached = false;
  function _ensureOpsListeners() {
    if (_opsListenersAttached) return;
    _opsListenersAttached = true;
    _attachOpsListeners();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _ensureOpsListeners);
  } else {
    setTimeout(_ensureOpsListeners, 0);
  }

  // Expose on the already-created AnalyticsAPI object
  if (global.AnalyticsAPI) {
    global.AnalyticsAPI.fetchOpsOverview = fetchOpsOverview;
    global.AnalyticsAPI.fetchOpsKitchen  = fetchOpsKitchen;
    global.AnalyticsAPI.fetchOpsTables   = fetchOpsTables;
    global.AnalyticsAPI.fetchOpsStaff    = fetchOpsStaff;
    global.AnalyticsAPI.fetchOpsDelays   = fetchOpsDelays;
    global.AnalyticsAPI.fetchOpsAll      = fetchOpsAll;
    global.AnalyticsAPI.invalidateOps    = invalidateOps;
  }

  _log('✅ Operational Intelligence Engine client layer initialized (Phase 7J.6).');

}(window));

// ═══════════════════════════════════════════════════════════════════════════
//  analytics-api.js — Phase 7J.7: Staff Performance Analytics Client Layer
//
//  Exposes staff analytics endpoints to UI consumers (Intelligence module).
//  All heavy calculations run on the server — this layer is fetch + cache only.
//
//  Architecture:
//    /api/staff/* (server.js)
//          ↓
//    AnalyticsAPI.fetchStaff*()  (this section)
//          ↓
//    Intelligence UI (consumer — never calculates directly)
//
//  Cache TTLs:
//    analytics : 60s  (combined report — moderate freshness)
//    waiters   : 45s  (leaderboard — session-level)
//    cashiers  : 30s  (billing — more time-sensitive)
//    kitchen   : 20s  (live kitchen load)
//    activity  : 15s  (activity timeline — near-realtime)
//
//  Exports added to window.AnalyticsAPI:
//    fetchStaffAnalytics(range, date)  → /api/staff/analytics
//    fetchStaffWaiters(range, date)    → /api/staff/waiters
//    fetchStaffCashiers(range, date)   → /api/staff/cashiers
//    fetchStaffKitchen(range, date)    → /api/staff/kitchen
//    fetchStaffActivity(range, date)   → /api/staff/activity
//    fetchStaffAll(range, date)        → parallel fetch of all five
//    invalidateStaff(key?)             → bust one or all staff caches
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Config ────────────────────────────────────────────────────────────────
  var STAFF_CACHE_TTL = {
    analytics : 60 * 1000,
    waiters   : 45 * 1000,
    cashiers  : 30 * 1000,
    kitchen   : 20 * 1000,
    activity  : 15 * 1000,
  };

  // ── Internal state ────────────────────────────────────────────────────────
  var _staffCache    = { analytics: {}, waiters: {}, cashiers: {}, kitchen: {}, activity: {} };
  var _staffInflight = { analytics: {}, waiters: {}, cashiers: {}, kitchen: {}, activity: {} };

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _staffApiBase() {
    if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000' : window.location.origin;
  }

  function _staffToken() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || '';
  }

  function _staffHeaders() {
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _staffToken() };
  }

  function _staffLog(msg) { console.log('[AnalyticsAPI:Staff] ' + msg); }
  function _staffWarn(msg, err) {
    if (err !== undefined) console.warn('[AnalyticsAPI:Staff] ' + msg, err);
    else console.warn('[AnalyticsAPI:Staff] ' + msg);
  }

  function _isCacheFresh(entry, ttl) {
    return entry && entry.ts && (Date.now() - entry.ts < ttl);
  }

  function _cacheKey(range, date) {
    return (range || 'today') + (date ? ':' + date : '');
  }

  // ── Core fetch factory ────────────────────────────────────────────────────

  /**
   * _fetchStaffEndpoint(key, range, date)
   * Generic cached fetch for any /api/staff/<key> endpoint.
   * Deduplicates concurrent requests for the same cache key.
   */
  function _fetchStaffEndpoint(key, range, date) {
    var ck  = _cacheKey(range, date);
    var ttl = STAFF_CACHE_TTL[key] || 30000;

    // Return fresh cache immediately
    if (_isCacheFresh(_staffCache[key][ck], ttl)) {
      return Promise.resolve(_staffCache[key][ck].data);
    }

    // Deduplicate inflight
    if (_staffInflight[key][ck]) return _staffInflight[key][ck];

    var qs  = '?range=' + (range || 'today') + (date ? '&date=' + date : '');
    var url = _staffApiBase() + '/api/staff/' + key + qs;

    var promise = fetch(url, { method: 'GET', headers: _staffHeaders() })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        _staffCache[key][ck] = { data: data, ts: Date.now() };
        delete _staffInflight[key][ck];
        _staffLog(key + ' fetched and cached [' + ck + ']');
        return data;
      })
      .catch(function (err) {
        delete _staffInflight[key][ck];
        _staffWarn(key + ' fetch failed [' + ck + ']', err);
        throw err;
      });

    _staffInflight[key][ck] = promise;
    return promise;
  }

  // ── Public fetch methods ──────────────────────────────────────────────────

  /**
   * fetchStaffAnalytics(range, date)
   * Full combined staff performance report.
   * → /api/staff/analytics?range=<range>&date=<date>
   */
  function fetchStaffAnalytics(range, date) { return _fetchStaffEndpoint('analytics', range, date); }

  /**
   * fetchStaffWaiters(range, date)
   * Waiter performance leaderboard.
   * → /api/staff/waiters
   */
  function fetchStaffWaiters(range, date) { return _fetchStaffEndpoint('waiters', range, date); }

  /**
   * fetchStaffCashiers(range, date)
   * Cashier / billing settlement analytics.
   * → /api/staff/cashiers
   */
  function fetchStaffCashiers(range, date) { return _fetchStaffEndpoint('cashiers', range, date); }

  /**
   * fetchStaffKitchen(range, date)
   * Kitchen productivity and KOT metrics.
   * → /api/staff/kitchen
   */
  function fetchStaffKitchen(range, date) { return _fetchStaffEndpoint('kitchen', range, date); }

  /**
   * fetchStaffActivity(range, date)
   * Staff activity intelligence timeline.
   * → /api/staff/activity
   */
  function fetchStaffActivity(range, date) { return _fetchStaffEndpoint('activity', range, date); }

  /**
   * fetchStaffAll(range, date)
   * Parallel fetch of all five staff analytics endpoints.
   * Returns: { analytics, waiters, cashiers, kitchen, activity }
   * Each key is null if its fetch failed.
   */
  function fetchStaffAll(range, date) {
    return Promise.all([
      fetchStaffAnalytics(range, date).catch(function (e) { _staffWarn('analytics failed', e); return null; }),
      fetchStaffWaiters(range, date).catch(function (e)   { _staffWarn('waiters failed',   e); return null; }),
      fetchStaffCashiers(range, date).catch(function (e)  { _staffWarn('cashiers failed',  e); return null; }),
      fetchStaffKitchen(range, date).catch(function (e)   { _staffWarn('kitchen failed',   e); return null; }),
      fetchStaffActivity(range, date).catch(function (e)  { _staffWarn('activity failed',  e); return null; }),
    ]).then(function (r) {
      return { analytics: r[0], waiters: r[1], cashiers: r[2], kitchen: r[3], activity: r[4] };
    });
  }

  /**
   * invalidateStaff(key?)
   * Bust staff cache.
   * Pass a specific key ('waiters', 'cashiers', etc.) to bust just that endpoint,
   * or call with no argument to bust all five.
   */
  function invalidateStaff(key) {
    var keys = key ? [key] : Object.keys(_staffCache);
    keys.forEach(function (k) {
      if (_staffCache[k]) _staffCache[k] = {};
    });
    _staffLog('Staff caches invalidated: ' + keys.join(', '));
  }

  // ── Auto-invalidate on operational events ─────────────────────────────────
  function _attachStaffListeners() {
    var bus = (typeof eventBus !== 'undefined') ? eventBus
            : (global.AnalyticsAPI && global.AnalyticsAPI._eventBus) ? global.AnalyticsAPI._eventBus
            : null;
    if (!bus) return;
    ['ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_PREPARED', 'ORDER_CANCELLED', 'PAYMENT_SUCCESS'].forEach(function (evt) {
      bus.on(evt, function () { invalidateStaff(); });
    });
    _staffLog('✅ Staff analytics cache invalidation listeners attached.');
  }

  var _staffListenersAttached = false;
  function _ensureStaffListeners() {
    if (_staffListenersAttached) return;
    _staffListenersAttached = true;
    _attachStaffListeners();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _ensureStaffListeners);
  } else {
    setTimeout(_ensureStaffListeners, 0);
  }

  // ── Expose on AnalyticsAPI ────────────────────────────────────────────────
  if (global.AnalyticsAPI) {
    global.AnalyticsAPI.fetchStaffAnalytics = fetchStaffAnalytics;
    global.AnalyticsAPI.fetchStaffWaiters   = fetchStaffWaiters;
    global.AnalyticsAPI.fetchStaffCashiers  = fetchStaffCashiers;
    global.AnalyticsAPI.fetchStaffKitchen   = fetchStaffKitchen;
    global.AnalyticsAPI.fetchStaffActivity  = fetchStaffActivity;
    global.AnalyticsAPI.fetchStaffAll       = fetchStaffAll;
    global.AnalyticsAPI.invalidateStaff     = invalidateStaff;
  }

  _staffLog('✅ Phase 7J.7: Staff Performance Analytics client layer initialized.');

}(window));

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7J.10 — Forecasting Foundation Client Layer
//  Extends window.AnalyticsAPI with forecast fetch methods + cache.
//
//  All four endpoints are cached independently (TTL: 2 min).
//  Cache is busted on ORDER_CREATED / PAYMENT_SUCCESS events.
//
//  Public API (appended to window.AnalyticsAPI):
//    fetchForecastSales(range, date)      → /api/forecast/sales
//    fetchForecastPeakHours(range, date)  → /api/forecast/peak-hours
//    fetchForecastItems(range, date)      → /api/forecast/items
//    fetchForecastStaffing(range, date)   → /api/forecast/staffing
//    fetchForecastAll(range, date)        → parallel all four
//    invalidateForecast(key?)             → bust forecast cache
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  var FORECAST_TTL = 2 * 60 * 1000; // 2 minutes

  var _fCache = { sales: {}, peakHours: {}, items: {}, staffing: {} };
  var _fInflight = {};

  function _fApiBase() {
    if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000' : window.location.origin;
  }

  function _fToken() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || '';
  }

  function _fHeaders() {
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _fToken() };
  }

  function _fLog(msg) { console.log('[ForecastAPI] ' + msg); }
  function _fWarn(msg, e) { if (e) console.warn('[ForecastAPI] ' + msg, e); else console.warn('[ForecastAPI] ' + msg); }

  function _fIsFresh(entry) { return entry && entry.ts && (Date.now() - entry.ts < FORECAST_TTL); }

  function _fFetch(key, path, range, date) {
    var cacheKey = (range || 'week') + (date ? ':' + date : '');
    var store    = _fCache[key] || (_fCache[key] = {});
    var inflightKey = key + ':' + cacheKey;

    if (_fIsFresh(store[cacheKey])) {
      _fLog(key + ' cache HIT range=' + cacheKey);
      return Promise.resolve(store[cacheKey].data);
    }
    if (_fInflight[inflightKey]) return _fInflight[inflightKey];

    var qs = 'range=' + (range || 'week') + (date ? '&date=' + encodeURIComponent(date) : '');
    _fLog(key + ' fetch START range=' + cacheKey);

    var p = fetch(_fApiBase() + path + '?' + qs, { method: 'GET', headers: _fHeaders() })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (data) {
        store[cacheKey] = { data: data, ts: Date.now() };
        _fLog(key + ' fetch OK range=' + cacheKey);
        return data;
      })
      .catch(function (err) { _fWarn(key + ' fetch FAIL', err); throw err; })
      .finally(function () { delete _fInflight[inflightKey]; });

    _fInflight[inflightKey] = p;
    return p;
  }

  function fetchForecastSales(range, date)     { return _fFetch('sales',     '/api/forecast/sales',      range, date); }
  function fetchForecastPeakHours(range, date) { return _fFetch('peakHours', '/api/forecast/peak-hours', range, date); }
  function fetchForecastItems(range, date)     { return _fFetch('items',     '/api/forecast/items',      range, date); }
  function fetchForecastStaffing(range, date)  { return _fFetch('staffing',  '/api/forecast/staffing',   range, date); }

  function fetchForecastAll(range, date) {
    return Promise.all([
      fetchForecastSales(range, date).catch(function (e)     { _fWarn('sales failed', e);     return null; }),
      fetchForecastPeakHours(range, date).catch(function (e) { _fWarn('peak-hours failed', e); return null; }),
      fetchForecastItems(range, date).catch(function (e)     { _fWarn('items failed', e);     return null; }),
      fetchForecastStaffing(range, date).catch(function (e)  { _fWarn('staffing failed', e);  return null; }),
    ]).then(function (r) {
      return { sales: r[0], peakHours: r[1], items: r[2], staffing: r[3] };
    });
  }

  function invalidateForecast(key) {
    var keys = key ? [key] : Object.keys(_fCache);
    keys.forEach(function (k) { if (_fCache[k]) _fCache[k] = {}; });
    _fLog('Forecast caches invalidated: ' + keys.join(', '));
  }

  // Auto-invalidate on order events
  function _attachForecastListeners() {
    if (typeof eventBus === 'undefined') return;
    ['ORDER_CREATED', 'PAYMENT_SUCCESS', 'ORDER_PREPARED'].forEach(function (evt) {
      eventBus.on(evt, function () { invalidateForecast(); });
    });
    _fLog('✅ Forecast cache invalidation listeners attached.');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _attachForecastListeners);
  } else {
    setTimeout(_attachForecastListeners, 0);
  }

  // Expose on AnalyticsAPI
  if (global.AnalyticsAPI) {
    global.AnalyticsAPI.fetchForecastSales     = fetchForecastSales;
    global.AnalyticsAPI.fetchForecastPeakHours = fetchForecastPeakHours;
    global.AnalyticsAPI.fetchForecastItems     = fetchForecastItems;
    global.AnalyticsAPI.fetchForecastStaffing  = fetchForecastStaffing;
    global.AnalyticsAPI.fetchForecastAll       = fetchForecastAll;
    global.AnalyticsAPI.invalidateForecast     = invalidateForecast;
  }

  _fLog('✅ Phase 7J.10: Forecasting Foundation client layer initialized.');

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7G.SAVEFIX.5 — Intelligence & Report Reflection Pipeline
//
//  PURPOSE:
//    Reconnect ALL intelligence/report/dashboard/customer/revenue pipelines
//    to the new Order Lifecycle Engine (Phase 7G.1).
//
//  ROOT CAUSE FIXED:
//    The old Place Order flow directly called updateReports() / updateIntelligence().
//    After migration, the new lifecycle emits order:saved and order:kot_sent —
//    but analytics-api.js only listened for legacy ORDER_CREATED / PAYMENT_SUCCESS.
//    Result: all caches stayed stale → reports/intelligence/dashboard never updated.
//
//  NEW TRIGGER CHAIN:
//    printAndSave() / kotAndPrint()
//      ↓ emits order:saved  (TF_EVENTS.ORDER_SAVED)
//      ↓ optionally emits order:kot_sent (TF_EVENTS.ORDER_KOT_SENT)
//      ↓
//    IntelligencePipeline._onOrderSaved()
//      ↓ invalidates ALL caches (revenue, reports, analytics, customers, items, payments, ops, staff, forecast)
//      ↓ emits reports:updated, dashboard:updated, analytics:updated, customer:updated, revenue:updated
//      ↓ if discount → emits discount:tracked
//      ↓
//    UI consumers (intelligence.js, dashboard.js, reports panels) pick up events → re-fetch → re-render
//
//  CRITICAL SAFETY RULES:
//    ✅ PRINT & SAVE  → triggers full pipeline  (order:saved)
//    ✅ KOT & PRINT   → triggers full pipeline  (order:saved)
//    ❌ PRINT ONLY    → NEVER triggers pipeline (order:printed_only — explicitly blocked)
//    ❌ Reprint       → NEVER triggers pipeline (bill:reprinted — no analytics, no state)
//
//  DUPLICATE PREVENTION:
//    _pipelineGuard debounces: same orderId within DEDUP_MS is suppressed.
//    Prevents double-fire if both order:saved and bill:saved arrive for the same order.
//
//  DEBUG LOGS:
//    [INTELLIGENCE UPDATE]   — pipeline triggered
//    [REPORT UPDATE]         — reports cache invalidated
//    [REVENUE UPDATE]        — revenue engine cache invalidated
//    [CUSTOMER ANALYTICS]    — customer/CRM cache invalidated
//    [DASHBOARD REFLECTION]  — dashboard event emitted
//    [DISCOUNT TRACKED]      — discount analytics registered
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Config ────────────────────────────────────────────────────────────────
  var DEDUP_MS = 500; // suppress duplicate pipeline triggers for the same orderId within 500 ms

  // ── Internal state ────────────────────────────────────────────────────────
  var _recentOrders = {}; // { [orderId]: timestampMs } — duplicate guard
  var _initialized  = false;

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _log(prefix, msg, data) {
    if (data !== undefined) {
      console.log('[' + prefix + '] ' + msg, data);
    } else {
      console.log('[' + prefix + '] ' + msg);
    }
  }

  function _warn(msg, err) {
    if (err !== undefined) console.warn('[IntelligencePipeline] ' + msg, err);
    else console.warn('[IntelligencePipeline] ' + msg);
  }

  // ── Duplicate guard ───────────────────────────────────────────────────────
  // Prevents double-invalidation when order:saved AND bill:saved both fire
  // for the same order within a short window (race condition at save commit).

  function _isRecentOrder(orderId) {
    if (!orderId) return false;
    var last = _recentOrders[orderId];
    return last && (Date.now() - last) < DEDUP_MS;
  }

  function _markOrder(orderId) {
    if (!orderId) return;
    _recentOrders[orderId] = Date.now();
    // Clean up stale keys after 2× DEDUP_MS to avoid memory growth
    setTimeout(function () { delete _recentOrders[orderId]; }, DEDUP_MS * 2);
  }

  // ── Core pipeline handler ─────────────────────────────────────────────────

  /**
   * _onOrderSaved(payload)
   *
   * Fired on order:saved (PRINT & SAVE) and order:kot_sent (KOT & PRINT).
   * NEVER fires on order:printed_only or bill:reprinted.
   *
   * @param {object} payload — { orderId, tableId, total, discount, discountType,
   *                             discountValue, waiter, items, flow }
   */
  function _onOrderSaved(payload) {
    var p = payload || {};
    var orderId = p.orderId || p.order_id || null;

    // ── Duplicate guard ──────────────────────────────────────────────────
    if (_isRecentOrder(orderId)) {
      _warn('Duplicate pipeline trigger suppressed for orderId=' + (orderId || 'unknown'));
      return;
    }
    _markOrder(orderId);

    _log('INTELLIGENCE UPDATE', 'Order lifecycle committed → running full reflection pipeline', {
      orderId: orderId,
      tableId: p.tableId || p.table_id,
      total  : p.total   || p.grandTotal,
      flow   : p.flow    || 'save',
    });

    // ── Step 1: Invalidate ALL analytics caches ──────────────────────────
    // Revenue Engine (Phase 7J.3)
    if (typeof global.AnalyticsAPI !== 'undefined') {
      try {
        // Reports + legacy cache
        if (typeof global.AnalyticsAPI.invalidateReports === 'function') {
          global.AnalyticsAPI.invalidateReports();
          _log('REPORT UPDATE', 'Reports cache invalidated for orderId=' + (orderId || '-'));
        }

        // Granular analytics: revenue, orders, customers, items, payments
        if (typeof global.AnalyticsAPI.invalidateAnalytics === 'function') {
          global.AnalyticsAPI.invalidateAnalytics();
          _log('REPORT UPDATE', 'Granular analytics cache fully invalidated');
        }

        // Revenue Engine sub-caches (summary, trends, aov, payments)
        if (typeof global.AnalyticsAPI.invalidateRevenueEngine === 'function') {
          global.AnalyticsAPI.invalidateRevenueEngine();
          _log('REVENUE UPDATE', 'Revenue Engine caches invalidated');
        }

        // CRM + customer intelligence
        if (typeof global.AnalyticsAPI.invalidateCRM === 'function') {
          global.AnalyticsAPI.invalidateCRM();
          _log('CUSTOMER ANALYTICS', 'CRM cache invalidated');
        }
        if (typeof global.AnalyticsAPI.invalidateCustomerIntelligence === 'function') {
          global.AnalyticsAPI.invalidateCustomerIntelligence();
          _log('CUSTOMER ANALYTICS', 'Customer Intelligence cache fully invalidated');
        }

        // Item Intelligence (Phase 7J.5)
        if (typeof global.AnalyticsAPI.invalidateItemIntelligence === 'function') {
          global.AnalyticsAPI.invalidateItemIntelligence();
          _log('INTELLIGENCE UPDATE', 'Item Intelligence cache invalidated');
        }

        // Operational Intelligence (Phase 7J.6)
        if (typeof global.AnalyticsAPI.invalidateOps === 'function') {
          global.AnalyticsAPI.invalidateOps();
          _log('INTELLIGENCE UPDATE', 'Operational Intelligence cache invalidated');
        }

        // Staff Performance (Phase 7J.7)
        if (typeof global.AnalyticsAPI.invalidateStaff === 'function') {
          global.AnalyticsAPI.invalidateStaff();
          _log('INTELLIGENCE UPDATE', 'Staff Performance cache invalidated');
        }

        // Forecast cache (Phase 7J.10)
        if (typeof global.AnalyticsAPI.invalidateForecast === 'function') {
          global.AnalyticsAPI.invalidateForecast();
          _log('INTELLIGENCE UPDATE', 'Forecast cache invalidated');
        }

      } catch (err) {
        _warn('Cache invalidation error (non-fatal):', err);
      }
    } else {
      _warn('AnalyticsAPI not found — cache invalidation skipped.');
    }

    // ── Step 2: Emit pipeline events over EventBus ───────────────────────
    // These events notify UI consumers (intelligence.js, dashboard.js, reports panels)
    // to re-fetch from AnalyticsAPI and re-render their widgets.

    if (typeof global.eventBus === 'undefined') {
      _warn('eventBus not found — pipeline events not emitted. UI consumers will not auto-refresh.');
      return;
    }

    var bus = global.eventBus;
    var pipelinePayload = {
      orderId   : orderId,
      tableId   : p.tableId   || p.table_id  || null,
      total     : p.total     || p.grandTotal || null,
      ts        : Date.now(),
      triggeredBy: p.flow     || 'order:saved',
    };

    // reports:updated — report consumers re-fetch sales/revenue/tax/order reports
    try {
      bus.emit('reports:updated', pipelinePayload);
      _log('REPORT UPDATE', 'reports:updated emitted');
    } catch (e) { _warn('reports:updated emit error:', e); }

    // revenue:updated — revenue engine consumers re-fetch summary/trends/aov
    try {
      bus.emit('revenue:updated', pipelinePayload);
      _log('REVENUE UPDATE', 'revenue:updated emitted');
    } catch (e) { _warn('revenue:updated emit error:', e); }

    // analytics:updated — item analytics, operational intelligence re-fetch
    try {
      bus.emit('analytics:updated', pipelinePayload);
      _log('INTELLIGENCE UPDATE', 'analytics:updated emitted');
    } catch (e) { _warn('analytics:updated emit error:', e); }

    // customer:updated — CRM/customer intelligence panel re-fetches
    try {
      bus.emit('customer:updated', pipelinePayload);
      _log('CUSTOMER ANALYTICS', 'customer:updated emitted');
    } catch (e) { _warn('customer:updated emit error:', e); }

    // dashboard:updated — dashboard cards/widgets re-fetch live metrics
    try {
      bus.emit('dashboard:updated', pipelinePayload);
      _log('DASHBOARD REFLECTION', 'dashboard:updated emitted');
    } catch (e) { _warn('dashboard:updated emit error:', e); }

    // ── Step 3: Discount tracking (if applicable) ────────────────────────
    var hasDiscount = (p.discount || p.discountValue || p.discountType || p.discountAmount);
    if (hasDiscount) {
      try {
        var discountPayload = Object.assign({}, pipelinePayload, {
          discountType    : p.discountType   || p.discount_type   || null,
          discountValue   : p.discountValue  || p.discount_value  || p.discountAmount || 0,
          isManagerOverride: !!(p.isManagerOverride || p.managerOverride),
          waiter          : p.waiter         || p.waiterName      || null,
          cashier         : p.cashier        || p.cashierName     || null,
        });
        bus.emit('discount:tracked', discountPayload);
        _log('DISCOUNT TRACKED', 'discount:tracked emitted', discountPayload);
      } catch (e) { _warn('discount:tracked emit error:', e); }
    }

    _log('INTELLIGENCE UPDATE', '✅ Full intelligence/report pipeline complete for orderId=' + (orderId || '-'));
  }

  // ── Block: PRINT ONLY handler ─────────────────────────────────────────────
  // Explicitly block any attempt to run the pipeline from PRINT ONLY events.
  // This is a safety net — printAndSave should never emit order:saved for
  // PRINT ONLY, but we guard here as defence-in-depth.

  function _onPrintOnly(payload) {
    _warn(
      '⚠️ PRINT ONLY event intercepted (order:printed_only / bill:printed) — ' +
      'pipeline BLOCKED. No analytics, no revenue update. orderId=' +
      ((payload && (payload.orderId || payload.order_id)) || 'unknown')
    );
    // Do nothing — intentional no-op.
  }

  // ── EventBus wiring ───────────────────────────────────────────────────────

  function _attachPipelineListeners() {
    if (typeof global.eventBus === 'undefined') {
      _warn('eventBus not available at pipeline init — listeners not attached. ' +
            'Ensure eventbus.js loads before analytics-api.js.');
      return;
    }

    var bus = global.eventBus;

    // ── TRIGGER: order:saved (PRINT & SAVE + KOT & PRINT commit) ─────────
    bus.on('order:saved', function (payload) {
      _log('INTELLIGENCE UPDATE', 'Trigger: order:saved received', { orderId: (payload || {}).orderId });
      _onOrderSaved(Object.assign({}, payload || {}, { flow: 'order:saved' }));
    });

    // ── TRIGGER: bill:saved (parallel event from ThermalPrintRuntime) ────
    // bill:saved and order:saved may both fire for the same save commit.
    // The _isRecentOrder() guard ensures only one pipeline run occurs.
    bus.on('bill:saved', function (payload) {
      _log('INTELLIGENCE UPDATE', 'Trigger: bill:saved received', { orderId: (payload || {}).orderId });
      _onOrderSaved(Object.assign({}, payload || {}, { flow: 'bill:saved' }));
    });

    // ── TRIGGER: order:kot_sent (KOT & PRINT — kitchen dispatch) ─────────
    bus.on('order:kot_sent', function (payload) {
      _log('INTELLIGENCE UPDATE', 'Trigger: order:kot_sent received', { orderId: (payload || {}).orderId });
      _onOrderSaved(Object.assign({}, payload || {}, { flow: 'order:kot_sent' }));
    });

    // ── BLOCK: order:printed_only — PRINT ONLY, never triggers pipeline ──
    bus.on('order:printed_only', _onPrintOnly);
    // Also block on the low-level bill:printed event (same flow)
    bus.on('bill:printed', _onPrintOnly);

    console.log(
      '[INTELLIGENCE UPDATE] ✅ Phase 7G.SAVEFIX.5 — IntelligencePipeline listeners attached.\n' +
      '  Triggers: order:saved | bill:saved | order:kot_sent\n' +
      '  Blocked:  order:printed_only | bill:printed (PRINT ONLY — no analytics)\n' +
      '  Dedup window: ' + DEDUP_MS + 'ms'
    );
  }

  // ── Init ──────────────────────────────────────────────────────────────────

  function init() {
    if (_initialized) {
      _warn('IntelligencePipeline already initialized — duplicate init() skipped.');
      return;
    }
    _attachPipelineListeners();
    _initialized = true;
    _log('INTELLIGENCE UPDATE', '✅ IntelligencePipeline initialized (Phase 7G.SAVEFIX.5).');
  }

  // Auto-init after DOM ready (mirrors pattern used by other analytics-api sections)
  function _autoInit() {
    if (typeof global.eventBus !== 'undefined') {
      init();
    } else {
      // Wait one tick — eventBus may not be registered yet if loaded in parallel
      setTimeout(function () {
        if (typeof global.eventBus !== 'undefined') {
          init();
        } else {
          _warn('eventBus still not found after DOMContentLoaded. ' +
                'Ensure eventbus.js loads before analytics-api.js.');
        }
      }, 0);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _autoInit);
  } else {
    _autoInit();
  }

  // ── Public API ────────────────────────────────────────────────────────────
  // Exposed for manual trigger (e.g. if a save flow needs to force a refresh)
  // and for testing/diagnostics from the console.

  global.IntelligencePipeline = {
    /**
     * Manually trigger the full intelligence/report reflection pipeline.
     * Use only if the EventBus trigger cannot be used (e.g. legacy code paths).
     * @param {object} payload — { orderId, tableId, total, flow, discount?, discountType?, discountValue? }
     */
    trigger: function (payload) {
      _log('INTELLIGENCE UPDATE', '⚡ Manual trigger called', payload);
      _onOrderSaved(payload || {});
    },

    /**
     * Diagnostics: returns pipeline state and recent order guard status.
     */
    status: function () {
      return {
        initialized  : _initialized,
        recentOrders : Object.keys(_recentOrders),
        dedupWindowMs: DEDUP_MS,
        eventBusReady: typeof global.eventBus !== 'undefined',
        analyticsApiReady: typeof global.AnalyticsAPI !== 'undefined',
      };
    },
  };

}(window));

// IntelligencePipeline initialized — see [INTELLIGENCE UPDATE] logs in console.