// ═══════════════════════════════════════════════════════════════════════════
//  shared/discount-audit-pipeline.js — TableFlow
//  Phase 7F.DISCOUNT.INTEL.1 — Centralized Discount Audit + Intelligence Pipeline
//
//  WHAT THIS FILE IS:
//    Single centralized pipeline that bridges discount runtime events into:
//      • Intelligence → Operations  (live event feed)
//      • Intelligence → Staff Analytics  (per-staff discount stats)
//      • Future AI Insights + Reports
//
//  WHAT THIS FILE IS NOT:
//    ✗ Does NOT duplicate DiscountPermissions.audit() — that already handles
//      localStorage tf_discount_audit and server push.
//    ✗ Does NOT duplicate eventBus, BroadcastSync, or AnalyticsAPI.
//    ✗ Does NOT touch settlement, ordering, or kitchen pipelines.
//
//  ARCHITECTURE:
//    DiscountPermissions.audit() → eventBus.emit(DISCOUNT_APPROVED / DISCOUNT_OVERRIDE_USED)
//         ↓  (already happens in discount-permissions.js)
//    DiscountAuditPipeline (this file) — subscribes to those events
//         ↓
//    In-memory live feed  (ring-buffer, max 100 events)
//         ↓
//    Per-staff stats map  (aggregated counters)
//         ↓
//    AnalyticsAPI.fetchDiscountFeed()   → consumed by Intelligence → Operations
//    AnalyticsAPI.fetchDiscountStats()  → consumed by Intelligence → Staff Analytics
//
//  LOAD ORDER (add to intelligence.html BEFORE intelligence.js):
//    1. shared/eventbus.js
//    2. shared/discount-permissions.js     (already loaded — emits the events)
//    3. shared/discount-audit-pipeline.js  ← this file
//    4. shared/analytics-api.js            (we extend it here)
//    5. intelligence.js
//
//  PERFORMANCE RULES:
//    • All writes are async (setTimeout / requestIdleCallback)
//    • In-memory ring-buffer — no synchronous localStorage reads in the hot path
//    • Non-blocking: event listeners never throw or stall the UI
//    • Electron-safe: no BroadcastChannel usage (handled upstream)
//
//  PUBLIC API (window.DiscountAuditPipeline):
//    DiscountAuditPipeline.getLiveFeed(limit)      → recent events array
//    DiscountAuditPipeline.getStaffStats()         → per-staff stats map
//    DiscountAuditPipeline.getStaffStat(name)      → stats for one staff member
//    DiscountAuditPipeline.reset()                 → clear in-memory state (testing)
//    DiscountAuditPipeline.status()                → diagnostic snapshot
//
//  AnalyticsAPI extensions (patched onto window.AnalyticsAPI):
//    AnalyticsAPI.fetchDiscountFeed(limit)         → Promise<DiscountFeedEvent[]>
//    AnalyticsAPI.fetchDiscountStats(range)        → Promise<DiscountStatsResult>
//    AnalyticsAPI.invalidateDiscount()             → bust discount caches
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Constants ─────────────────────────────────────────────────────────────

  var LIVE_FEED_MAX   = 100;   // in-memory ring-buffer cap
  var AUDIT_KEY       = 'tf_discount_audit';   // written by DiscountPermissions — read-only here

  // ── Internal state ────────────────────────────────────────────────────────

  /** @type {DiscountFeedEvent[]} */
  var _liveFeed = [];       // most recent first

  /**
   * Per-staff stats map.
   * Key: staff name (string)
   * Value: {
   *   name, role, count, totalAmount, overrideApprovals, overrideRequests,
   *   unauthorizedAttempts, lastAt
   * }
   */
  var _staffStats = {};

  var _totalEvents = 0;

  // ── Logging ───────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[DiscountAuditPipeline] ' + msg, data);
    else                    console.log('[DiscountAuditPipeline] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[DiscountAuditPipeline] ' + msg, data);
    else                    console.warn('[DiscountAuditPipeline] ' + msg);
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _now() { return new Date().toISOString(); }

  /** Format a time string for live feed display (e.g. "2:40 PM") */
  function _fmtTime(isoStr) {
    try {
      var d = new Date(isoStr || Date.now());
      var h = d.getHours();
      var m = d.getMinutes();
      var ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      return h + ':' + (m < 10 ? '0' + m : m) + ' ' + ampm;
    } catch (_) { return '—'; }
  }

  /** Format rupee amount */
  function _fmtAmt(amt) {
    if (amt == null || isNaN(amt)) return '—';
    return '₹' + Number(amt).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  }

  /** Safe string escape for HTML */
  function _esc(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  // ── Async schedule helper ─────────────────────────────────────────────────

  function _async(fn) {
    if (typeof requestIdleCallback !== 'undefined') {
      requestIdleCallback(function () { try { fn(); } catch (e) { _warn('async error', e); } }, { timeout: 800 });
    } else {
      setTimeout(function () { try { fn(); } catch (e) { _warn('async error', e); } }, 0);
    }
  }

  // ── Core: ingest a DISCOUNT_APPROVED event ────────────────────────────────

  function _ingestApproved(payload) {
    if (!payload) return;

    var appliedBy    = payload.appliedBy    || {};
    var override     = payload.override     || null;
    var staffName    = appliedBy.name        || appliedBy.id || 'Unknown';
    var staffRole    = appliedBy.role        || 'cashier';
    var discountType = payload.discountType  || 'percent';
    var discountVal  = Number(payload.discountValue) || 0;
    var tableId      = payload.tableId       || null;
    var at           = payload.at            || _now();

    // ── Build feed event ────────────────────────────────────────────────────
    var feedEvent = {
      id          : payload.auditId || ('dp_' + Date.now() + '_' + Math.random().toString(36).slice(2,5)),
      type        : override ? 'override_approved' : 'discount_applied',
      at          : at,
      timeLabel   : _fmtTime(at),
      staffName   : staffName,
      staffRole   : staffRole,
      discountType: discountType,
      discountValue: discountVal,
      tableId     : tableId,
      overrideBy  : override ? (override.approvedBy && override.approvedBy.name) || 'Manager' : null,
      // Human-readable label for Operations live feed
      label       : override
        ? staffName + ' received manager override (' + discountVal + (discountType === 'percent' ? '%' : ' flat') + ')'
        : staffName + ' applied ' + discountVal + (discountType === 'percent' ? '%' : ' (' + _fmtAmt(discountVal) + ')') + ' discount',
      icon        : override ? '🔑' : '🏷️',
    };

    _pushToFeed(feedEvent);
    _async(function () { _updateStaffStats(staffName, staffRole, feedEvent, false, override ? 1 : 0); });
    _async(function () { _notifyIntelligence('approved', feedEvent); });
    _totalEvents++;
  }

  // ── Core: ingest a DISCOUNT_OVERRIDE_USED event ───────────────────────────

  function _ingestOverrideUsed(payload) {
    if (!payload) return;

    var requestedBy = payload.requestedBy || {};
    var approvedBy  = payload.approvedBy  || {};
    var at          = payload.at          || _now();
    var staffName   = requestedBy.name    || requestedBy.id || 'Unknown';
    var staffRole   = requestedBy.role    || 'cashier';
    var managerName = approvedBy.name     || 'Manager';
    var discountType= (payload.discount && payload.discount.type) || 'percent';
    var discountVal = Number(payload.discount && payload.discount.value) || 0;
    var tableId     = payload.tableId     || null;

    // ── Build feed event ────────────────────────────────────────────────────
    var feedEvent = {
      id          : 'do_' + Date.now() + '_' + Math.random().toString(36).slice(2,5),
      type        : 'override_used',
      at          : at,
      timeLabel   : _fmtTime(at),
      staffName   : staffName,
      staffRole   : staffRole,
      discountType: discountType,
      discountValue: discountVal,
      tableId     : tableId,
      overrideBy  : managerName,
      label       : managerName + ' approved override for ' + staffName + ' (' + discountVal + (discountType === 'percent' ? '%' : ' flat') + ')',
      icon        : '✅',
    };

    _pushToFeed(feedEvent);
    // Credit override approval to the manager's staff stats
    _async(function () { _updateStaffStats(managerName, approvedBy.role || 'manager', feedEvent, true, 0); });
    _async(function () { _notifyIntelligence('override', feedEvent); });
    _totalEvents++;
  }

  // ── Core: handle unauthorized/blocked attempt ─────────────────────────────
  // Fired by discount-override-ui.js when a discount is rejected with no override.
  // This event is optional — pipeline degrades gracefully if not present.

  function _ingestBlocked(payload) {
    if (!payload) return;

    var staffName = (payload.actor && (payload.actor.name || payload.actor.id)) || 'Unknown';
    var staffRole = (payload.actor && payload.actor.role) || 'cashier';
    var at        = _now();

    var feedEvent = {
      id          : 'db_' + Date.now() + '_' + Math.random().toString(36).slice(2,5),
      type        : 'blocked',
      at          : at,
      timeLabel   : _fmtTime(at),
      staffName   : staffName,
      staffRole   : staffRole,
      discountType: payload.type || 'percent',
      discountValue: Number(payload.value) || 0,
      tableId     : payload.tableId || null,
      overrideBy  : null,
      label       : 'Unauthorized discount attempt blocked — ' + staffName,
      icon        : '🚫',
    };

    _pushToFeed(feedEvent);
    _async(function () { _updateStaffStats(staffName, staffRole, feedEvent, false, 0, true); });
    _async(function () { _notifyIntelligence('blocked', feedEvent); });
    _totalEvents++;
  }

  // ── Push to in-memory ring-buffer ─────────────────────────────────────────

  function _pushToFeed(event) {
    _liveFeed.unshift(event);   // most recent first
    if (_liveFeed.length > LIVE_FEED_MAX) {
      _liveFeed = _liveFeed.slice(0, LIVE_FEED_MAX);
    }
  }

  // ── Update per-staff stats ─────────────────────────────────────────────────

  function _updateStaffStats(name, role, event, isOverrideApproval, overrideRequestCount, isBlocked) {
    if (!name) return;
    var key = name;
    if (!_staffStats[key]) {
      _staffStats[key] = {
        name                : name,
        role                : role,
        count               : 0,
        totalAmount         : 0,
        overrideApprovals   : 0,  // times this person approved someone else's override
        overrideRequests    : 0,  // times this person needed an override
        unauthorizedAttempts: 0,
        lastAt              : null,
      };
    }
    var s = _staffStats[key];
    s.role   = role || s.role;
    s.lastAt = event.at;

    if (isBlocked) {
      s.unauthorizedAttempts++;
    } else if (isOverrideApproval) {
      s.overrideApprovals++;
    } else {
      s.count++;
      // Accumulate discount amounts only for applied discounts, not overrides
      if (event.discountType === 'flat' && event.discountValue > 0) {
        s.totalAmount += event.discountValue;
      }
      if (overrideRequestCount) s.overrideRequests += overrideRequestCount;
    }
  }

  // ── Notify intelligence UI in real-time ───────────────────────────────────
  // Emit a lightweight eventBus event so the Operations live feed in
  // intelligence.js can append the event without a full page reload.

  function _notifyIntelligence(eventType, feedEvent) {
    if (typeof eventBus === 'undefined') return;
    try {
      eventBus.emit('DISCOUNT_INTEL_UPDATE', {
        eventType : eventType,   // 'approved' | 'override' | 'blocked'
        feedEvent : feedEvent,
      });
    } catch (e) {
      _warn('Failed to notify intelligence UI:', e);
    }
  }

  // ── On init: hydrate from existing tf_discount_audit log ─────────────────
  // If the page loads mid-shift, populate _liveFeed from persisted audit log
  // so the Operations feed isn't empty on first open.

  function _hydrateFromLocalStorage() {
    _async(function () {
      try {
        var raw = localStorage.getItem(AUDIT_KEY);
        if (!raw) return;
        var log = JSON.parse(raw);
        if (!Array.isArray(log) || !log.length) return;

        // Take last 50 entries (most recent), oldest first so we unshift correctly
        var recent = log.slice(-50).reverse();
        recent.forEach(function (entry) {
          if (!entry || !entry.at) return;
          var appliedBy = entry.appliedBy || {};
          var override  = entry.override  || null;
          var staffName = appliedBy.name || appliedBy.id || 'Unknown';
          var staffRole = appliedBy.role || 'cashier';

          var feedEvent = {
            id          : entry.id || ('h_' + Date.now()),
            type        : override ? 'override_approved' : 'discount_applied',
            at          : entry.at,
            timeLabel   : _fmtTime(entry.at),
            staffName   : staffName,
            staffRole   : staffRole,
            discountType: entry.type || 'percent',
            discountValue: Number(entry.value) || 0,
            tableId     : entry.tableId || null,
            overrideBy  : override ? (override.approvedBy && override.approvedBy.name) || 'Manager' : null,
            label       : override
              ? (staffName + ' received manager override')
              : (staffName + ' applied ' + (entry.value || 0) + (entry.type === 'flat' ? ' flat' : '%') + ' discount'),
            icon        : override ? '🔑' : '🏷️',
            hydrated    : true,  // flag so intelligence.js can style differently
          };

          // Only push if not already in feed (avoid duplicates on re-hydrate)
          var exists = _liveFeed.some(function (e) { return e.id === feedEvent.id; });
          if (!exists) {
            _liveFeed.push(feedEvent);   // push to end (oldest = end when hydrating)
            _updateStaffStats(staffName, staffRole, feedEvent, false, override ? 1 : 0);
          }
        });

        // Re-sort: most recent first
        _liveFeed.sort(function (a, b) { return new Date(b.at) - new Date(a.at); });
        if (_liveFeed.length > LIVE_FEED_MAX) {
          _liveFeed = _liveFeed.slice(0, LIVE_FEED_MAX);
        }

        _log('Hydrated ' + recent.length + ' events from tf_discount_audit.');

        // Tell intelligence.js to re-render now that we have data
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('DISCOUNT_INTEL_HYDRATED', { count: _liveFeed.length });
        }
      } catch (err) {
        _warn('Hydration failed (non-critical):', err);
      }
    });
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * getLiveFeed(limit)
   * Returns recent discount events, most recent first.
   * @param {number} [limit=50]
   * @returns {DiscountFeedEvent[]}
   */
  function getLiveFeed(limit) {
    limit = Math.min(Number(limit) || 50, LIVE_FEED_MAX);
    return _liveFeed.slice(0, limit);
  }

  /**
   * getStaffStats()
   * Returns per-staff discount stats map (all staff).
   * @returns {Object}
   */
  function getStaffStats() {
    return _staffStats;
  }

  /**
   * getStaffStat(name)
   * Returns stats for a single staff member, or null.
   * @param {string} name
   * @returns {Object|null}
   */
  function getStaffStat(name) {
    return _staffStats[name] || null;
  }

  /**
   * reset()
   * Clear in-memory state. Used for testing / after shift close.
   */
  function reset() {
    _liveFeed   = [];
    _staffStats = {};
    _totalEvents = 0;
    _log('In-memory state cleared.');
  }

  /**
   * status()
   * Diagnostic snapshot.
   */
  function status() {
    return {
      totalEvents    : _totalEvents,
      liveFeedCount  : _liveFeed.length,
      staffCount     : Object.keys(_staffStats).length,
      initialized    : _initialized,
    };
  }

  // ── EventBus subscriptions ────────────────────────────────────────────────

  var _initialized   = false;
  var _unsubscribers = [];   // 7F.DISCOUNT.8.6 — track all subscriptions for cleanup

  function _init() {
    if (_initialized) return;
    _initialized = true;

    if (typeof eventBus === 'undefined') {
      _warn('eventBus not found — discount audit pipeline disabled. Ensure eventbus.js loads first.');
      return;
    }

    // ── 1. Discount applied (within limits — normal flow) ─────────────────
    _unsubscribers.push(
      eventBus.on('DISCOUNT_APPROVED', function (payload) {
        try { _ingestApproved(payload); } catch (e) { _warn('DISCOUNT_APPROVED handler error', e); }
      })
    );

    // ── 2. Manager override was exercised ────────────────────────────────
    _unsubscribers.push(
      eventBus.on('DISCOUNT_OVERRIDE_USED', function (payload) {
        try { _ingestOverrideUsed(payload); } catch (e) { _warn('DISCOUNT_OVERRIDE_USED handler error', e); }
      })
    );

    // ── 3. Blocked / unauthorized attempt ────────────────────────────────
    // This event is emitted by discount-override-ui.js when discount is denied
    // with no override path. It is optional — pipeline works without it.
    _unsubscribers.push(
      eventBus.on('DISCOUNT_BLOCKED', function (payload) {
        try { _ingestBlocked(payload); } catch (e) { _warn('DISCOUNT_BLOCKED handler error', e); }
      })
    );

    // ── 4. Hydrate from persisted log at startup ─────────────────────────
    _hydrateFromLocalStorage();

    _log('✅ Initialized. Subscribed to DISCOUNT_APPROVED, DISCOUNT_OVERRIDE_USED, DISCOUNT_BLOCKED.');
  }

  // ── 7F.DISCOUNT.8.6 — Cleanup on page unload (Electron / tab close) ──────
  // Prevents dangling eventBus listeners across soft Electron restarts.
  window.addEventListener('beforeunload', function () {
    _unsubscribers.forEach(function (unsub) {
      try { if (typeof unsub === 'function') unsub(); } catch (_) {}
    });
    _unsubscribers = [];
    _initialized   = false;  // Allow re-init on Electron page reload
    _log('Cleanup: eventBus listeners removed on page unload.');
  });

  // Auto-init after DOM ready (ensures eventBus is available)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    setTimeout(_init, 0);
  }

  // ── Expose globally ───────────────────────────────────────────────────────

  global.DiscountAuditPipeline = {
    getLiveFeed   : getLiveFeed,
    getStaffStats : getStaffStats,
    getStaffStat  : getStaffStat,
    reset         : reset,
    status        : status,
    // Internal — callable by tests
    _ingestApproved   : _ingestApproved,
    _ingestOverrideUsed: _ingestOverrideUsed,
    _ingestBlocked    : _ingestBlocked,
  };

  _log('Module loaded — Phase 7F.DISCOUNT.INTEL.1.');

}(window));


// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.INTEL.1 — AnalyticsAPI Extension
//  Adds DiscountAuditPipeline data into the shared AnalyticsAPI layer so
//  intelligence.js can fetch it the same way as all other analytics data.
//
//  Patched onto window.AnalyticsAPI after it initializes.
//  Safe: checks for AnalyticsAPI existence, falls back gracefully.
//
//  New endpoints:
//    AnalyticsAPI.fetchDiscountFeed(limit)   → Promise<DiscountFeedEvent[]>
//    AnalyticsAPI.fetchDiscountStats(range)  → Promise<DiscountStatsResult>
//    AnalyticsAPI.invalidateDiscount()       → (no-op: in-memory always fresh)
// ═══════════════════════════════════════════════════════════════════════════

(function _patchAnalyticsAPIWithDiscount(global) {
  'use strict';

  function _attach() {
    var api = global.AnalyticsAPI;
    if (!api) {
      // AnalyticsAPI not loaded yet — retry once after a tick
      setTimeout(function () {
        if (global.AnalyticsAPI) _doAttach(global.AnalyticsAPI);
        else console.warn('[DiscountAuditPipeline] AnalyticsAPI not found — discount API extensions skipped.');
      }, 50);
      return;
    }
    _doAttach(api);
  }

  function _doAttach(api) {
    if (api._discountPipelineAttached) return;  // idempotent
    api._discountPipelineAttached = true;

    /**
     * fetchDiscountFeed(limit)
     * Returns the live in-memory discount event feed.
     * Always resolves instantly (no network, no cache TTL).
     *
     * @param {number} [limit=50]
     * @returns {Promise<DiscountFeedEvent[]>}
     */
    api.fetchDiscountFeed = function (limit) {
      var pipeline = global.DiscountAuditPipeline;
      if (!pipeline) {
        return Promise.resolve([]);
      }
      return Promise.resolve(pipeline.getLiveFeed(limit || 50));
    };

    /**
     * fetchDiscountStats(range)
     * Returns aggregated per-staff discount stats.
     * In-memory — no network round-trip.
     *
     * Returns:
     *   {
     *     staffStats   : { [name]: { count, totalAmount, overrideRequests, ... } },
     *     totals       : { count, totalAmount, overrides, blocked },
     *     topDiscounters: [ { name, role, count, totalAmount } ]  (sorted by count desc)
     *   }
     *
     * @param {string} [range='today']  — reserved for future server-side filtering
     * @returns {Promise<DiscountStatsResult>}
     */
    api.fetchDiscountStats = function (range) {
      var pipeline = global.DiscountAuditPipeline;
      if (!pipeline) {
        return Promise.resolve({ staffStats: {}, totals: {}, topDiscounters: [] });
      }

      var staffMap = pipeline.getStaffStats();
      var feed     = pipeline.getLiveFeed(500);

      // Compute totals from feed
      var totals = { count: 0, totalAmount: 0, overrides: 0, blocked: 0 };
      feed.forEach(function (e) {
        if      (e.type === 'discount_applied')  { totals.count++;     if (e.discountType === 'flat') totals.totalAmount += (e.discountValue || 0); }
        else if (e.type === 'override_used')     { totals.overrides++; }
        else if (e.type === 'override_approved') { totals.overrides++; }
        else if (e.type === 'blocked')           { totals.blocked++;   }
      });

      // Sort staff by discount count descending
      var topDiscounters = Object.values(staffMap)
        .filter(function (s) { return s.count > 0; })
        .sort(function (a, b) { return b.count - a.count })
        .slice(0, 10);

      return Promise.resolve({
        staffStats    : staffMap,
        totals        : totals,
        topDiscounters: topDiscounters,
        range         : range || 'today',
        generatedAt   : new Date().toISOString(),
      });
    };

    /**
     * invalidateDiscount()
     * No-op: data is always in-memory and fresh.
     * Provided for API consistency with other AnalyticsAPI.invalidate*() methods.
     */
    api.invalidateDiscount = function () {
      // Nothing to invalidate — pipeline data is live memory
    };

    console.log('[DiscountAuditPipeline] ✅ AnalyticsAPI extended with fetchDiscountFeed, fetchDiscountStats, invalidateDiscount.');
  }

  // Attach after DOM ready so AnalyticsAPI has definitely initialized
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _attach);
  } else {
    setTimeout(_attach, 0);
  }

  // Also listen for DISCOUNT_INTEL_HYDRATED — tell AnalyticsAPI to bust staff cache
  // so the staff page picks up the newly hydrated discount stats alongside server data.
  if (typeof eventBus !== 'undefined') {
    eventBus.on('DISCOUNT_INTEL_HYDRATED', function () {
      if (global.AnalyticsAPI && typeof global.AnalyticsAPI.invalidateStaff === 'function') {
        global.AnalyticsAPI.invalidateStaff();
      }
    });
  }

}(window));