// ═══════════════════════════════════════════════════════════════════════════
//  shared/revenue-engine.js — TableFlow Phase 7J.3
//  Revenue Analytics Engine — Frontend Client Module
//
//  This is the SINGLE SOURCE OF TRUTH for all revenue-related analytics
//  in the frontend layer. It is the only module that:
//    • Calls Revenue Engine API endpoints
//    • Caches revenue state in memory
//    • Exposes reactive subscription for UI consumers
//
//  Architecture:
//    Orders/Payments (MongoDB)
//          ↓
//    Backend Revenue Engine routes (/api/analytics/revenue/*)
//          ↓
//    AnalyticsAPI.fetchRevenue* (analytics-api.js)  ← HTTP + cache layer
//          ↓
//    RevenueEngine (this file)                      ← reactive state store
//          ↓
//    Intelligence / Reports / CRM UI                ← consumers only
//
//  Design rules:
//    • Zero UI, zero DOM manipulation — pure data and state layer
//    • All calculations are done server-side; no arithmetic in this module
//    • Async everywhere; never blocks rendering
//    • Cached via AnalyticsAPI; this module holds only the assembled state
//    • Consumers subscribe via RevenueEngine.subscribe(cb)
//    • Date filtering is driven by range + optional date params
//
//  Public API (window.RevenueEngine):
//    load(range, date?)         → fetch all revenue data, notify subscribers
//    reload(range, date?)       → bust caches, re-fetch, notify
//    subscribe(cb)              → register a state listener; returns unsubscribe()
//    getState()                 → synchronous snapshot of current state
//    formatCurrency(n)          → ₹-format helper for consumers
//    formatDelta(delta)         → delta string formatter
//    paymentMixSummary()        → convenience: derives cashPct/onlinePct from state
//
//  State shape:
//    {
//      loading:   boolean,
//      error:     string|null,
//      range:     string|null,
//      loadedAt:  number|null,
//      summary:   { totalRevenue, completedRevenue, pendingRevenue, cancelledRevenue, refundedRevenue, aov, paidCount, revDelta, prevRevenue } | null,
//      trends:    { trend[], trendLabels[], peakPeriod, peakRevenue, lowPeriod, lowRevenue, growthRate, breakdown[] } | null,
//      aov:       { aov, prevAov, aovDelta, avgBillSize, revenuePerOrder, revenuePerTable, aovTrend[], perTable[] } | null,
//      payments:  { totalPaid, cashRevenue, upiRevenue, cardRevenue, splitTotal, onlineRevenue, offlineRevenue, onlinePct, cashPct, methodBreakdown[], unpaidTotal, unpaidCount } | null,
//    }
//
//  Load order in intelligence.html (add before intelligence.js):
//    <script src="../shared/analytics-api.js"></script>
//    <script src="../shared/revenue-engine.js"></script>
//    <script src="intelligence.js"></script>
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Internal state ────────────────────────────────────────────────────────

  var _state = {
    loading:  false,
    error:    null,
    range:    null,
    loadedAt: null,
    summary:  null,
    trends:   null,
    aov:      null,
    payments: null,
  };

  var _subscribers = [];
  var _loadPromise = null;  // in-flight load guard (prevents duplicate concurrent loads)

  // ── Logging ───────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[RevenueEngine] ' + msg, data);
    else console.log('[RevenueEngine] ' + msg);
  }

  function _warn(msg, err) {
    if (err !== undefined) console.warn('[RevenueEngine] ' + msg, err);
    else console.warn('[RevenueEngine] ' + msg);
  }

  // ── Subscriber notification ────────────────────────────────────────────────

  function _notify() {
    var snapshot = _snapshot();
    _subscribers.forEach(function (cb) {
      try { cb(snapshot); } catch (e) { _warn('subscriber error', e); }
    });
  }

  function _snapshot() {
    return {
      loading:  _state.loading,
      error:    _state.error,
      range:    _state.range,
      loadedAt: _state.loadedAt,
      summary:  _state.summary,
      trends:   _state.trends,
      aov:      _state.aov,
      payments: _state.payments,
    };
  }

  // ── Dependency guard ──────────────────────────────────────────────────────

  function _api() {
    if (typeof AnalyticsAPI === 'undefined') {
      throw new Error('[RevenueEngine] AnalyticsAPI not loaded. Ensure analytics-api.js is loaded first.');
    }
    return AnalyticsAPI;
  }

  // ── Public: subscribe ─────────────────────────────────────────────────────

  /**
   * Register a callback that fires whenever state changes.
   * Immediately calls cb with current state if already loaded.
   *
   * @param {function} cb  Called with a state snapshot on every change.
   * @returns {function} Unsubscribe function.
   */
  function subscribe(cb) {
    if (typeof cb !== 'function') {
      _warn('subscribe(): cb must be a function');
      return function () {};
    }
    _subscribers.push(cb);
    // If already loaded, immediately deliver current state
    if (_state.loadedAt) {
      try { cb(_snapshot()); } catch (e) { /* noop */ }
    }
    return function unsubscribe() {
      _subscribers = _subscribers.filter(function (s) { return s !== cb; });
    };
  }

  // ── Public: load ──────────────────────────────────────────────────────────

  /**
   * Load all Revenue Engine data for a given range.
   * Uses AnalyticsAPI cache; de-duplicates concurrent calls for the same range.
   *
   * @param {string} range  'today' | 'week' | 'month' | 'custom'
   * @param {string} [date] ISO date string (required for custom range)
   * @returns {Promise<object>} Resolves with the loaded state snapshot.
   */
  function load(range, date) {
    var r = range || 'today';

    // Guard: don't stack concurrent loads for the same range
    if (_loadPromise && _state.range === r && _state.loading) {
      _log('Load already in progress for range=' + r + ' — returning existing promise.');
      return _loadPromise;
    }

    _state.loading = true;
    _state.error   = null;
    _state.range   = r;
    _notify();

    _log('Loading revenue engine data for range=' + r);

    _loadPromise = _api().fetchRevenueAll(r, date)
      .then(function (results) {
        _state.summary  = results.summary;
        _state.trends   = results.trends;
        _state.aov      = results.aov;
        _state.payments = results.payments;
        _state.loading  = false;
        _state.error    = null;
        _state.loadedAt = Date.now();
        _notify();
        _log('Revenue Engine load complete for range=' + r, { summary: !!_state.summary, trends: !!_state.trends, aov: !!_state.aov, payments: !!_state.payments });
        return _snapshot();
      })
      .catch(function (err) {
        _state.loading = false;
        _state.error   = err.message || 'Revenue Engine load failed';
        _notify();
        _warn('Load failed for range=' + r, err);
        throw err;
      })
      .finally(function () {
        _loadPromise = null;
      });

    return _loadPromise;
  }

  // ── Public: reload ────────────────────────────────────────────────────────

  /**
   * Force a full reload by busting Revenue Engine caches first.
   * @param {string} range
   * @param {string} [date]
   * @returns {Promise<object>}
   */
  function reload(range, date) {
    _api().invalidateRevenueEngine();
    _log('Cache busted — reloading for range=' + (range || 'today'));
    return load(range, date);
  }

  // ── Public: getState ──────────────────────────────────────────────────────

  /**
   * Return a synchronous snapshot of the current state.
   * @returns {object}
   */
  function getState() {
    return _snapshot();
  }

  // ── Public: formatCurrency ────────────────────────────────────────────────

  /**
   * Format a number as Indian Rupee string.
   * @param {number} n
   * @param {boolean} [compact=false]  Use 'K' / 'L' / 'Cr' suffixes
   * @returns {string}
   */
  function formatCurrency(n, compact) {
    var num = Number(n) || 0;
    if (compact) {
      if (num >= 1e7) return '₹' + (num / 1e7).toFixed(1) + ' Cr';
      if (num >= 1e5) return '₹' + (num / 1e5).toFixed(1) + ' L';
      if (num >= 1e3) return '₹' + (num / 1e3).toFixed(1) + 'K';
    }
    return '₹' + num.toLocaleString('en-IN');
  }

  // ── Public: formatDelta ───────────────────────────────────────────────────

  /**
   * Format a delta string for display. Adds ▲/▼ indicator.
   * @param {string|null} delta  e.g. "12.5% vs yesterday"
   * @returns {{ text: string, positive: boolean|null }}
   */
  function formatDelta(delta) {
    if (!delta || typeof delta !== 'string') return { text: '—', positive: null };
    var match = delta.match(/^([+-]?\d+\.?\d*)/);
    if (!match) return { text: delta, positive: null };
    var val = parseFloat(match[1]);
    var positive = val >= 0;
    var arrow = positive ? '▲ ' : '▼ ';
    return { text: arrow + delta, positive: positive };
  }

  // ── Public: paymentMixSummary ─────────────────────────────────────────────

  /**
   * Convenience method: derive payment mix percentages from current state.
   * Returns null if payments data not yet loaded.
   * @returns {{ cashPct: number, onlinePct: number, splitPct: number, methods: object[] }|null}
   */
  function paymentMixSummary() {
    var p = _state.payments;
    if (!p) return null;
    return {
      cashPct:    p.cashPct    || 0,
      onlinePct:  p.onlinePct  || 0,
      cashRev:    p.cashRevenue  || 0,
      upiRev:     p.upiRevenue   || 0,
      cardRev:    p.cardRevenue  || 0,
      splitTotal: p.splitTotal   || 0,
      onlineRev:  p.onlineRevenue || 0,
      offlineRev: p.offlineRevenue || 0,
      methods:    p.methodBreakdown || [],
    };
  }

  // ── EventBus integration ──────────────────────────────────────────────────
  // Listen for order/payment events → auto-reload if subscribers are present.

  function _attachEventListeners() {
    if (typeof eventBus === 'undefined') {
      _warn('eventBus not available — auto-reload on order events disabled.');
      return;
    }

    var RELOAD_EVENTS = ['PAYMENT_SUCCESS', 'ORDER_CREATED', 'ORDER_UPDATED', 'ORDER_CANCELLED', 'ORDER_PREPARED'];
    RELOAD_EVENTS.forEach(function (evt) {
      eventBus.on(evt, function () {
        // Only auto-reload if there are active subscribers and we have a loaded range
        if (_subscribers.length > 0 && _state.range && _state.loadedAt) {
          _log('Auto-reload triggered by event: ' + evt);
          // Debounce: wait 800ms to batch rapid events
          if (_autoReloadTimer) return;
          _autoReloadTimer = setTimeout(function () {
            _autoReloadTimer = null;
            reload(_state.range);
          }, 800);
        }
      });
    });

    _log('✅ EventBus auto-reload listeners attached.');
  }

  var _autoReloadTimer = null;

  // ── Auto-init ──────────────────────────────────────────────────────────────

  function _init() {
    _attachEventListeners();
    _log('✅ Revenue Engine initialized (Phase 7J.3). Ready to serve revenue data.');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    setTimeout(_init, 0);
  }

  // ── Expose globally ────────────────────────────────────────────────────────

  global.RevenueEngine = {
    load:             load,
    reload:           reload,
    subscribe:        subscribe,
    getState:         getState,
    formatCurrency:   formatCurrency,
    formatDelta:      formatDelta,
    paymentMixSummary: paymentMixSummary,
  };

}(window));
