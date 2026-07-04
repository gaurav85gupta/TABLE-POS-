// ═══════════════════════════════════════════════════════════════════════════
//  shared/realtime-analytics-engine.js — TableFlow Phase 7J.8
//  Realtime Analytics Sync Engine
//
//  ARCHITECTURE:
//    Backend SSE endpoint (/api/analytics/events)
//         ↓
//    RealtimeAnalyticsEngine (this file) — SSE client
//         ↓
//    eventBus (shared/eventbus.js) — pub/sub bridge
//         ↓
//    AnalyticsAPI (cache invalidation) + Intelligence/Dashboard UI
//
//  DESIGN RULES:
//    • Lightweight — zero heavy calculations
//    • Non-blocking — all handlers async / debounced
//    • Self-healing — auto-reconnects on disconnect
//    • Scoped — only subscribes to the restaurant's own events
//    • Decoupled — UI modules remain pure subscribers; no tight coupling
//
//  EVENTS BRIDGED TO eventBus:
//    ORDER_PLACED          → CRM + Reports refresh
//    ORDER_UPDATED         → CRM + Reports refresh
//    PAYMENT_COMPLETED     → Revenue + Reports refresh
//    CUSTOMER_UPDATED      → CRM refresh
//    KITCHEN_STATUS_CHANGED→ Operational metrics refresh
//    SETTLEMENT_COMPLETED  → Revenue + Settlement refresh
//    OPERATIONAL_UPDATED   → Operational metrics refresh
//
//  LOAD ORDER (in HTML files):
//    1. shared/eventbus.js
//    2. shared/auth.js
//    3. shared/analytics-api.js
//    4. shared/realtime-analytics-engine.js   ← this file
//    5. page-specific script (intelligence.js / dashboard.js)
//
//  USAGE:
//    RealtimeAnalyticsEngine.start();    // auto-called on load
//    RealtimeAnalyticsEngine.stop();     // clean disconnect
//    RealtimeAnalyticsEngine.status();   // diagnostic info
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Config ────────────────────────────────────────────────────────────────

  var SSE_PATH            = '/api/analytics/events';
  var RECONNECT_BASE_MS   = 2000;   // initial reconnect delay
  var RECONNECT_MAX_MS    = 30000;  // cap at 30 s
  var RECONNECT_JITTER_MS = 1000;   // random jitter to avoid thundering herd
  var HEARTBEAT_TIMEOUT   = 45000;  // declare connection dead after 45 s silence
  var DEBOUNCE_MS         = 400;    // coalesce rapid bursts into one refresh

  // ── Internal state ────────────────────────────────────────────────────────

  var _es             = null;    // EventSource instance
  var _running        = false;
  var _reconnectTimer = null;
  var _reconnectDelay = RECONNECT_BASE_MS;
  var _heartbeatTimer = null;
  var _connected      = false;
  var _eventCount     = 0;
  var _startedAt      = null;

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

  function _log(msg) {
    console.log('[RealtimeAnalytics] ' + msg);
  }

  function _warn(msg) {
    console.warn('[RealtimeAnalytics] ' + msg);
  }

  // ── Debounce map — one timer per event type ───────────────────────────────
  //    Prevents UI thrash when multiple events fire within DEBOUNCE_MS.

  var _debounceTimers = {};

  function _debounced(key, fn, delay) {
    delay = delay || DEBOUNCE_MS;
    if (_debounceTimers[key]) return; // already scheduled
    _debounceTimers[key] = setTimeout(function () {
      delete _debounceTimers[key];
      try { fn(); } catch (e) { _warn('debounced handler error: ' + e.message); }
    }, delay);
  }

  // ── eventBus bridge ───────────────────────────────────────────────────────
  //    Emit an event on the shared eventBus so all existing subscribers
  //    (AnalyticsAPI cache invalidation, intelligence.js, dashboard.js)
  //    pick it up without any changes on their side.

  function _emit(type, payload) {
    if (typeof eventBus === 'undefined' || typeof eventBus.emit !== 'function') {
      _warn('eventBus not available — event dropped: ' + type);
      return;
    }
    try {
      eventBus.emit(type, payload || {});
      _log('→ emitted [' + type + '] to eventBus');
    } catch (e) {
      _warn('emit error for [' + type + ']: ' + e.message);
    }
  }

  // ── Heartbeat watchdog ────────────────────────────────────────────────────
  //    Restarts SSE if no message (including heartbeat) received within timeout.

  function _resetHeartbeat() {
    if (_heartbeatTimer) clearTimeout(_heartbeatTimer);
    _heartbeatTimer = setTimeout(function () {
      _warn('Heartbeat timeout — reconnecting SSE.');
      _reconnect();
    }, HEARTBEAT_TIMEOUT);
  }

  function _clearHeartbeat() {
    if (_heartbeatTimer) { clearTimeout(_heartbeatTimer); _heartbeatTimer = null; }
  }

  // ── SSE event handler map ─────────────────────────────────────────────────
  //    Maps SSE event types → eventBus events.
  //    Only triggers the debounced re-fetch; UI remains in subscriber role.

  var EVENT_MAP = {
    ORDER_PLACED: function (payload) {
      _debounced('crm',  function () { _emit('ORDER_CREATED',   payload); });
      _debounced('ops',  function () { _emit('OPERATIONAL_UPDATED', payload); });
    },
    ORDER_UPDATED: function (payload) {
      _debounced('crm',  function () { _emit('ORDER_UPDATED',   payload); });
      _debounced('ops',  function () { _emit('OPERATIONAL_UPDATED', payload); });
    },
    PAYMENT_COMPLETED: function (payload) {
      _debounced('rev',  function () { _emit('PAYMENT_SUCCESS',  payload); });
      _debounced('ops',  function () { _emit('OPERATIONAL_UPDATED', payload); });
    },
    CUSTOMER_UPDATED: function (payload) {
      _debounced('crm',  function () { _emit('ORDER_UPDATED',   payload); });
    },
    KITCHEN_STATUS_CHANGED: function (payload) {
      var status = payload && payload.status;
      if (status === 'Prepared') {
        _debounced('prep', function () { _emit('ORDER_PREPARED', payload); });
      } else if (status === 'Cancelled') {
        _debounced('cncl', function () { _emit('ORDER_CANCELLED', payload); });
      }
      _debounced('ops', function () { _emit('OPERATIONAL_UPDATED', payload); });
    },
    SETTLEMENT_COMPLETED: function (payload) {
      _debounced('rev',   function () { _emit('PAYMENT_SUCCESS',   payload); });
    },
    OPERATIONAL_UPDATED: function (payload) {
      _debounced('ops',   function () { _emit('OPERATIONAL_UPDATED', payload); });
    },
  };

  // ── SSE connect ───────────────────────────────────────────────────────────

  function _connect() {
    if (_es) {
      try { _es.close(); } catch (_) {}
      _es = null;
    }

    var token = _token();
    if (!token) {
      _warn('No auth token — SSE connection skipped.');
      return;
    }

    // EventSource doesn't support custom headers natively.
    // Pass token as query param; server validates it the same way as authMiddleware.
    var url = _apiBase() + SSE_PATH + '?token=' + encodeURIComponent(token);

    try {
      _es = new EventSource(url);
    } catch (e) {
      _warn('EventSource not supported or failed: ' + e.message);
      return;
    }

    _es.addEventListener('open', function () {
      _connected      = true;
      _reconnectDelay = RECONNECT_BASE_MS; // reset backoff on success
      _resetHeartbeat();
      _log('✅ SSE connected to ' + SSE_PATH);
      // Emit to UI so any "live indicator" badges can turn green
      _emit('REALTIME_CONNECTED', { ts: Date.now() });
    });

    // ── Heartbeat (ping) keeps connection alive + watchdog alive
    _es.addEventListener('ping', function () {
      _resetHeartbeat();
    });

    // ── Named analytics events
    Object.keys(EVENT_MAP).forEach(function (type) {
      _es.addEventListener(type, function (evt) {
        _eventCount++;
        _resetHeartbeat();
        var payload = {};
        try { payload = JSON.parse(evt.data || '{}'); } catch (_) {}
        _log('← [' + type + '] received', payload);
        EVENT_MAP[type](payload);
      });
    });

    // ── Generic 'message' fallback (unnamed events)
    _es.addEventListener('message', function (evt) {
      _resetHeartbeat();
      var parsed = {};
      try { parsed = JSON.parse(evt.data || '{}'); } catch (_) {}
      var type = parsed.type;
      if (type && EVENT_MAP[type]) {
        _eventCount++;
        _log('← [message/' + type + '] received');
        EVENT_MAP[type](parsed);
      }
    });

    _es.addEventListener('error', function () {
      _connected = false;
      _clearHeartbeat();
      _warn('SSE error / disconnected. Scheduling reconnect in ' + (_reconnectDelay / 1000) + 's…');
      _emit('REALTIME_DISCONNECTED', { ts: Date.now() });
      if (_running) _scheduleReconnect();
    });

    _startedAt = _startedAt || Date.now();
  }

  // ── Reconnect with exponential backoff ────────────────────────────────────

  function _scheduleReconnect() {
    if (_reconnectTimer) return;
    var jitter = Math.random() * RECONNECT_JITTER_MS;
    var delay  = Math.min(_reconnectDelay + jitter, RECONNECT_MAX_MS);
    _reconnectDelay = Math.min(_reconnectDelay * 2, RECONNECT_MAX_MS);

    _reconnectTimer = setTimeout(function () {
      _reconnectTimer = null;
      if (_running) {
        _log('Reconnecting…');
        _connect();
      }
    }, delay);
  }

  function _reconnect() {
    _clearHeartbeat();
    if (_es) {
      try { _es.close(); } catch (_) {}
      _es = null;
    }
    _connected = false;
    if (_running) _scheduleReconnect();
  }

  // ── Public API ────────────────────────────────────────────────────────────

  var RealtimeAnalyticsEngine = {

    /**
     * start()
     * Begin SSE connection and eventBus bridging.
     * Safe to call multiple times — idempotent.
     */
    start: function () {
      if (_running) return;
      _running = true;
      _connect();
      _log('Engine started.');
    },

    /**
     * stop()
     * Disconnect SSE and cancel all timers.
     * Analytics data already fetched remains in AnalyticsAPI cache.
     */
    stop: function () {
      _running = false;
      _clearHeartbeat();
      if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
      if (_es) { try { _es.close(); } catch (_) {} _es = null; }
      _connected = false;
      _log('Engine stopped.');
    },

    /**
     * status()
     * Returns diagnostic snapshot.
     */
    status: function () {
      return {
        running:     _running,
        connected:   _connected,
        eventCount:  _eventCount,
        uptimeMs:    _startedAt ? Date.now() - _startedAt : 0,
        reconnectDelay: _reconnectDelay,
      };
    },

    /**
     * emit(type, payload)
     * Manually push an analytics event (e.g. from the same tab after a local action).
     * Useful so POS counter/kitchen can signal analytics without going through SSE.
     */
    emit: function (type, payload) {
      if (EVENT_MAP[type]) {
        EVENT_MAP[type](payload || {});
      } else {
        _emit(type, payload);
      }
    },
  };

  // ── Auto-start when DOM is ready ──────────────────────────────────────────
  //    Deferred so auth.js and eventbus.js are definitely executed.

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      RealtimeAnalyticsEngine.start();
    });
  } else {
    // DOMContentLoaded already fired
    setTimeout(function () { RealtimeAnalyticsEngine.start(); }, 0);
  }

  // ── Pause SSE when tab hidden, resume when visible ────────────────────────
  //    Reduces server-side open connections from background tabs.
  //    On resume, a fresh connect ensures we haven't missed events.

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      _clearHeartbeat();
      // Don't full-stop — just let the SSE sit; server will close after timeout
    } else {
      // Tab became visible — reconnect to get any missed events
      if (_running && !_connected) {
        _log('Tab visible — reconnecting SSE.');
        _connect();
      }
      if (_running && _connected) {
        // Force a cache bust so we're sure data is fresh
        if (typeof AnalyticsAPI !== 'undefined') {
          if (AnalyticsAPI.invalidateReports) AnalyticsAPI.invalidateReports();
          if (AnalyticsAPI.invalidateCRM)     AnalyticsAPI.invalidateCRM();
        }
      }
    }
  });

  // ── Expose globally ───────────────────────────────────────────────────────
  global.RealtimeAnalyticsEngine = RealtimeAnalyticsEngine;

  _log('Module loaded — Phase 7J.8.');

})(window);
