// ═══════════════════════════════════════════════════════════════════════════
//  analytics-hooks.js — NextGenAutomations POS
//  Phase 7G.12 — Item Analytics Hooks
//
//  PURPOSE:
//    Lightweight, event-driven analytics hook system.
//    Tracks item sales, modifiers, combos, kitchen timing, and customer
//    preferences — passively, without blocking UI or operational flows.
//
//  ARCHITECTURE:
//    AnalyticsEventBus   → raw event emission & subscription
//    AnalyticsTracker    → aggregates events into rolling stats
//    AnalyticsHooks      → public API (emit helpers called by counter/kitchen)
//
//  STORAGE:
//    tf_analytics_config     → admin settings (enable/disable, retention)
//    tf_analytics_events     → raw event log (capped by retention limit)
//    tf_analytics_stats      → aggregated counters (items, modifiers, combos)
//    tf_analytics_kitchen    → kitchen timing records
//    tf_analytics_prefs      → customer preference cache (future-ready)
//
//  PERFORMANCE RULES:
//    - All storage writes are async (via requestIdleCallback / setTimeout)
//    - No blocking computation in the critical ordering path
//    - No realtime heavy calculations
//    - Memory footprint: only config + stats kept in-memory; events on disk
//
//  LOADED AFTER:  counter.js / kitchen.js
//  DO NOT:        build dashboard, run AI predictions, segment customers
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

// ═══════════════════════════════════════════════════════════════════════════
//  7G.12.1 — ANALYTICS EVENT BUS
//  Central pub/sub for analytics events. Completely decoupled from UI.
// ═══════════════════════════════════════════════════════════════════════════

const AnalyticsEventBus = (() => {

  const _handlers = {};     // { eventType: [fn, fn, …] }
  const MAX_QUEUE = 500;    // safety cap — never grow unbounded in memory
  const _queue    = [];     // in-memory event queue (pre-drain)

  /** Subscribe to an event type. Returns unsubscribe fn. */
  function on(type, fn) {
    if (!_handlers[type]) _handlers[type] = [];
    _handlers[type].push(fn);
    return function off() {
      _handlers[type] = (_handlers[type] || []).filter(h => h !== fn);
    };
  }

  /** Emit an analytics event asynchronously. Never blocks caller. */
  function emit(type, payload) {
    const event = {
      type,
      timestamp: new Date().toISOString(),
      ...payload,
    };

    // Queue in memory first (instant, non-blocking)
    if (_queue.length < MAX_QUEUE) _queue.push(event);

    // Drain to subscribers and storage off the hot path
    _scheduleFlush();

    return event; // for logging / debugging
  }

  let _flushScheduled = false;

  function _scheduleFlush() {
    if (_flushScheduled) return;
    _flushScheduled = true;
    const run = () => {
      _flushScheduled = false;
      _drain();
    };
    if (typeof requestIdleCallback !== 'undefined') {
      requestIdleCallback(run, { timeout: 1000 });
    } else {
      setTimeout(run, 0);
    }
  }

  function _drain() {
    while (_queue.length > 0) {
      const evt = _queue.shift();
      const subs = _handlers[evt.type] || [];
      const allSubs = _handlers['*'] || [];
      [...subs, ...allSubs].forEach(fn => {
        try { fn(evt); } catch (e) { console.warn('[AnalyticsEventBus] handler error:', e); }
      });
    }
  }

  return { on, emit };

})();

window.AnalyticsEventBus = AnalyticsEventBus;


// ═══════════════════════════════════════════════════════════════════════════
//  7G.12.1 — ANALYTICS CONFIG
//  Reads admin preferences saved by Settings → Analytics section.
// ═══════════════════════════════════════════════════════════════════════════

const AnalyticsConfig = (() => {

  const KEY     = 'tf_analytics_config';
  let   _cache  = null;

  const DEFAULTS = {
    enabled          : true,
    retentionDays    : 30,    // how many days of raw events to keep
    trackItems       : true,
    trackModifiers   : true,
    trackCombos      : true,
    trackKitchen     : true,
    trackPreferences : true,
  };

  function _load() {
    if (_cache) return _cache;
    try {
      const raw = localStorage.getItem(KEY);
      _cache = raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
    } catch (e) {
      _cache = { ...DEFAULTS };
    }
    return _cache;
  }

  function save(data) {
    try {
      _cache = { ...DEFAULTS, ...data };
      localStorage.setItem(KEY, JSON.stringify(_cache));
      return true;
    } catch (e) {
      console.error('[AnalyticsConfig] save failed:', e);
      return false;
    }
  }

  function get(key) {
    return _load()[key];
  }

  function isEnabled() {
    return !!_load().enabled;
  }

  // Invalidate cache when Settings page changes config
  window.addEventListener('storage', e => {
    if (e.key === KEY) _cache = null;
  });

  return { get, isEnabled, save, getAll: _load };

})();

window.AnalyticsConfig = AnalyticsConfig;


// ═══════════════════════════════════════════════════════════════════════════
//  7G.12.2 / 7G.12.3 / 7G.12.4 / 7G.12.6 — ANALYTICS TRACKER
//  Aggregates events into counters & preference data. Written to localStorage
//  asynchronously to avoid blocking.
// ═══════════════════════════════════════════════════════════════════════════

const AnalyticsTracker = (() => {

  const STATS_KEY  = 'tf_analytics_stats';
  const EVENTS_KEY = 'tf_analytics_events';
  const PREFS_KEY  = 'tf_analytics_prefs';

  // ── In-memory stats (loaded once, flushed lazily) ──────────────────────
  let _stats   = null;
  let _dirty   = false;
  let _flushT  = null;

  function _loadStats() {
    if (_stats) return _stats;
    try {
      const raw = localStorage.getItem(STATS_KEY);
      _stats = raw ? JSON.parse(raw) : _freshStats();
    } catch (e) {
      _stats = _freshStats();
    }
    return _stats;
  }

  function _freshStats() {
    return {
      items      : {},  // { [itemName]: { sold, revenue, cancelled, repeatCount } }
      modifiers  : {},  // { [modName]: { selected, revenue } }
      addons     : {},  // { [addonName]: { selected, revenue } }
      combos     : {},  // { [comboName]: { sold, revenue } }
      categories : {},  // { [catName]:   { sold } }
      lastReset  : new Date().toISOString(),
    };
  }

  function _scheduleSave() {
    _dirty = true;
    if (_flushT) return;
    _flushT = setTimeout(() => {
      _flushT = null;
      if (!_dirty) return;
      _dirty = false;
      try {
        localStorage.setItem(STATS_KEY, JSON.stringify(_stats));
      } catch (e) {
        console.warn('[AnalyticsTracker] stats save failed:', e);
      }
    }, 2000); // batch writes — flush every 2 s of inactivity
  }

  // ── Raw event log ──────────────────────────────────────────────────────
  function _appendEvent(evt) {
    if (!AnalyticsConfig.get('retentionDays')) return;
    try {
      const raw = localStorage.getItem(EVENTS_KEY);
      let log = raw ? JSON.parse(raw) : [];
      log.push(evt);

      // Enforce retention cap (keep last N * 500 events, rough approximation)
      const MAX_EVENTS = (AnalyticsConfig.get('retentionDays') || 30) * 50;
      if (log.length > MAX_EVENTS) {
        log = log.slice(log.length - MAX_EVENTS);
      }

      localStorage.setItem(EVENTS_KEY, JSON.stringify(log));
    } catch (e) {
      // Storage full or JSON error — skip silently; analytics must not crash ops
    }
  }

  // ── Item ordered ───────────────────────────────────────────────────────
  function onItemOrdered(evt) {
    if (!AnalyticsConfig.get('trackItems')) return;
    const s   = _loadStats();
    const key = evt.itemId || evt.itemName || 'unknown';
    if (!s.items[key]) s.items[key] = { sold: 0, revenue: 0, cancelled: 0, repeatCount: 0 };
    s.items[key].sold    += (evt.qty || 1);
    s.items[key].revenue += (evt.price || 0) * (evt.qty || 1);
    _trackCategory(s, evt.category);
    _scheduleSave();
    _appendEvent(evt);
  }

  // ── Item cancelled ─────────────────────────────────────────────────────
  function onItemCancelled(evt) {
    if (!AnalyticsConfig.get('trackItems')) return;
    const s   = _loadStats();
    const key = evt.itemId || evt.itemName || 'unknown';
    if (!s.items[key]) s.items[key] = { sold: 0, revenue: 0, cancelled: 0, repeatCount: 0 };
    s.items[key].cancelled += (evt.qty || 1);
    _scheduleSave();
    _appendEvent(evt);
  }

  // ── Modifier selected (7G.12.3) ────────────────────────────────────────
  function onModifierSelected(evt) {
    if (!AnalyticsConfig.get('trackModifiers')) return;
    const s   = _loadStats();
    const key = evt.modifierId || evt.modifierName || 'unknown';
    if (!s.modifiers[key]) s.modifiers[key] = { selected: 0, revenue: 0 };
    s.modifiers[key].selected += 1;
    s.modifiers[key].revenue  += (parseFloat(evt.price) || 0);
    _scheduleSave();
    _appendEvent(evt);
  }

  // ── Addon selected (7G.12.3) ───────────────────────────────────────────
  function onAddonSelected(evt) {
    if (!AnalyticsConfig.get('trackModifiers')) return;
    const s   = _loadStats();
    const key = evt.addonId || evt.addonName || 'unknown';
    if (!s.addons[key]) s.addons[key] = { selected: 0, revenue: 0 };
    s.addons[key].selected += 1;
    s.addons[key].revenue  += (parseFloat(evt.price) || 0);
    _scheduleSave();
    _appendEvent(evt);
  }

  // ── Combo ordered (7G.12.4) ────────────────────────────────────────────
  function onComboOrdered(evt) {
    if (!AnalyticsConfig.get('trackCombos')) return;
    const s   = _loadStats();
    const key = evt.comboId || evt.comboName || 'unknown';
    if (!s.combos[key]) s.combos[key] = { sold: 0, revenue: 0 };
    s.combos[key].sold    += (evt.qty || 1);
    s.combos[key].revenue += (evt.price || 0) * (evt.qty || 1);
    _scheduleSave();
    _appendEvent(evt);
  }

  // ── Category helper ────────────────────────────────────────────────────
  function _trackCategory(s, cat) {
    if (!cat) return;
    if (!s.categories[cat]) s.categories[cat] = { sold: 0 };
    s.categories[cat].sold += 1;
  }

  // ── Customer preference hooks (7G.12.6) — future-ready ────────────────
  function onPreferenceSignal(evt) {
    if (!AnalyticsConfig.get('trackPreferences')) return;
    try {
      const raw   = localStorage.getItem(PREFS_KEY);
      const prefs = raw ? JSON.parse(raw) : {};
      const key   = evt.itemName || evt.category || 'unknown';
      if (!prefs[key]) prefs[key] = { count: 0, lastSeen: null };
      prefs[key].count++;
      prefs[key].lastSeen = new Date().toISOString();
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (e) { /* silent */ }
  }

  // ── Expose read-only stats for future dashboard ────────────────────────
  function getStats() {
    return JSON.parse(JSON.stringify(_loadStats())); // defensive copy
  }

  function getTopItems(n = 10) {
    const s = _loadStats();
    return Object.entries(s.items)
      .map(([name, d]) => ({ name, ...d }))
      .sort((a, b) => b.sold - a.sold)
      .slice(0, n);
  }

  function getTopModifiers(n = 10) {
    const s = _loadStats();
    return Object.entries(s.modifiers)
      .map(([name, d]) => ({ name, ...d }))
      .sort((a, b) => b.selected - a.selected)
      .slice(0, n);
  }

  function getTopCombos(n = 10) {
    const s = _loadStats();
    return Object.entries(s.combos)
      .map(([name, d]) => ({ name, ...d }))
      .sort((a, b) => b.sold - a.sold)
      .slice(0, n);
  }

  // ── Wire up event bus subscriptions ───────────────────────────────────
  AnalyticsEventBus.on('ITEM_ORDERED',     onItemOrdered);
  AnalyticsEventBus.on('ITEM_CANCELLED',   onItemCancelled);
  AnalyticsEventBus.on('MODIFIER_SELECTED',onModifierSelected);
  AnalyticsEventBus.on('ADDON_SELECTED',   onAddonSelected);
  AnalyticsEventBus.on('COMBO_ORDERED',    onComboOrdered);
  AnalyticsEventBus.on('PREF_SIGNAL',      onPreferenceSignal);

  return {
    getStats, getTopItems, getTopModifiers, getTopCombos,
  };

})();

window.AnalyticsTracker = AnalyticsTracker;


// ═══════════════════════════════════════════════════════════════════════════
//  7G.12.5 — KITCHEN TIMING HOOKS
//  Tracks prep start, prep completion, average duration, delayed items.
// ═══════════════════════════════════════════════════════════════════════════

const KitchenTimingHooks = (() => {

  const KEY        = 'tf_analytics_kitchen';
  const DELAY_MS   = 15 * 60 * 1000; // 15 min = delayed threshold

  let _sessions    = {}; // in-memory: { [orderId_itemName]: { startMs } }

  function _loadLog() {
    try {
      const raw = localStorage.getItem(KEY);
      return raw ? JSON.parse(raw) : { records: [], avgMs: 0, delayedCount: 0 };
    } catch (e) {
      return { records: [], avgMs: 0, delayedCount: 0 };
    }
  }

  function _saveLog(log) {
    try {
      // Cap records to last 500
      if (log.records.length > 500) log.records = log.records.slice(-500);
      localStorage.setItem(KEY, JSON.stringify(log));
    } catch (e) { /* silent */ }
  }

  /** Called when kitchen receives an item / KOT arrives */
  function onPrepStart(evt) {
    if (!AnalyticsConfig.get('trackKitchen')) return;
    const sessionKey = `${evt.orderId}_${evt.itemName}`;
    _sessions[sessionKey] = { startMs: Date.now(), ...evt };
    AnalyticsEventBus.emit('KITCHEN_PREP_START', evt);
  }

  /** Called when item is marked done / served */
  function onPrepComplete(evt) {
    if (!AnalyticsConfig.get('trackKitchen')) return;
    const sessionKey = `${evt.orderId}_${evt.itemName}`;
    const session    = _sessions[sessionKey];
    const startMs    = session ? session.startMs : null;
    const durationMs = startMs ? (Date.now() - startMs) : null;
    const delayed    = durationMs !== null && durationMs > DELAY_MS;

    delete _sessions[sessionKey]; // free memory

    // Persist asynchronously
    setTimeout(() => {
      const log = _loadLog();
      const record = {
        orderId    : evt.orderId,
        itemName   : evt.itemName,
        startMs,
        endMs      : Date.now(),
        durationMs,
        delayed,
        timestamp  : new Date().toISOString(),
      };
      log.records.push(record);

      // Recompute running average (only over records with durationMs)
      const timed = log.records.filter(r => r.durationMs !== null);
      log.avgMs = timed.length
        ? Math.round(timed.reduce((s, r) => s + r.durationMs, 0) / timed.length)
        : 0;
      log.delayedCount = log.records.filter(r => r.delayed).length;

      _saveLog(log);
    }, 0);

    AnalyticsEventBus.emit('KITCHEN_PREP_COMPLETE', {
      ...evt, durationMs, delayed,
    });
  }

  function getTimingStats() {
    return _loadLog();
  }

  return { onPrepStart, onPrepComplete, getTimingStats };

})();

window.KitchenTimingHooks = KitchenTimingHooks;


// ═══════════════════════════════════════════════════════════════════════════
//  7G.12.7 — ANALYTICS HOOKS (Public API)
//  Called by counter.js, kitchen.js, billing.js — single integration surface.
//
//  Event schema (7G.12.7):
//  {
//    type      : "ITEM_ORDERED",
//    itemId    : "pizza_001",
//    itemName  : "Paneer Pizza",
//    timestamp : "2025-01-01T12:00:00.000Z",
//    metadata  : { variant: "Medium", modifiers: ["Extra Cheese"], ... }
//  }
// ═══════════════════════════════════════════════════════════════════════════

const AnalyticsHooks = (() => {

  function _guard() {
    return AnalyticsConfig.isEnabled();
  }

  // ── 7G.12.2 — Item Sales Tracking ─────────────────────────────────────

  /**
   * Emit when an item is added to a placed order.
   * Called from counter.js → placeOrder() for each selectedItem.
   *
   * @param {object} item  — cart item { name, price, qty, variantName, size, type, category, selectedAddons, modifiers }
   * @param {string} orderId
   */
  function trackItemOrdered(item, orderId) {
    if (!_guard()) return;
    const evt = AnalyticsEventBus.emit('ITEM_ORDERED', {
      itemId   : _slugify(item.name),
      itemName : item.name,
      orderId,
      qty      : item.qty || 1,
      price    : item.price || 0,
      category : item.category || null,
      metadata : {
        variant   : item.variantName || item.size || null,
        modifiers : Array.isArray(item.modifiers)    ? item.modifiers.map(m => m.name)    : [],
        addons    : Array.isArray(item.selectedAddons) ? item.selectedAddons.map(a => a.name) : [],
        isCombo   : item.type === 'combo',
      },
    });

    // ── 7G.12.3 — Modifier tracking ───────────────────────────────────
    if (Array.isArray(item.modifiers)) {
      item.modifiers.forEach(m => {
        AnalyticsEventBus.emit('MODIFIER_SELECTED', {
          modifierId   : _slugify(m.name),
          modifierName : m.name,
          price        : m.price || 0,
          parentItem   : item.name,
          orderId,
        });
      });
    }

    // ── 7G.12.3 — Addon tracking ──────────────────────────────────────
    if (Array.isArray(item.selectedAddons)) {
      item.selectedAddons.forEach(a => {
        AnalyticsEventBus.emit('ADDON_SELECTED', {
          addonId   : _slugify(a.name),
          addonName : a.name,
          price     : a.price || 0,
          parentItem: item.name,
          orderId,
        });
      });
    }

    // ── 7G.12.4 — Combo tracking ──────────────────────────────────────
    if (item.type === 'combo') {
      AnalyticsEventBus.emit('COMBO_ORDERED', {
        comboId   : _slugify(item.name),
        comboName : item.name,
        qty       : item.qty || 1,
        price     : item.price || 0,
        orderId,
      });
    }

    // ── 7G.12.6 — Preference signal ───────────────────────────────────
    AnalyticsEventBus.emit('PREF_SIGNAL', {
      itemName : item.name,
      category : item.category || null,
      orderId,
    });

    return evt;
  }

  /**
   * Emit when an item is removed / order cancelled.
   * @param {object} item   — cart item
   * @param {string} orderId
   */
  function trackItemCancelled(item, orderId) {
    if (!_guard()) return;
    return AnalyticsEventBus.emit('ITEM_CANCELLED', {
      itemId   : _slugify(item.name),
      itemName : item.name,
      orderId  : orderId || null,
      qty      : item.qty || 1,
      metadata : {},
    });
  }

  // ── 7G.12.5 — Kitchen timing ──────────────────────────────────────────

  /**
   * Call when a KOT arrives at kitchen / item enters prep.
   * @param {string} orderId
   * @param {string} itemName
   */
  function trackKitchenStart(orderId, itemName) {
    if (!_guard()) return;
    KitchenTimingHooks.onPrepStart({ orderId, itemName });
  }

  /**
   * Call when kitchen marks item as done.
   * @param {string} orderId
   * @param {string} itemName
   */
  function trackKitchenComplete(orderId, itemName) {
    if (!_guard()) return;
    KitchenTimingHooks.onPrepComplete({ orderId, itemName });
  }

  // ── Order-level hook — fires once per placeOrder() call ───────────────

  /**
   * Main hook: called once after a successful placeOrder().
   * Iterates selectedItems and emits tracking for each.
   *
   * @param {Array}  items   — selectedItems snapshot
   * @param {string} orderId
   */
  function trackOrder(items, orderId) {
    if (!_guard() || !Array.isArray(items)) return;
    items.forEach(item => trackItemOrdered(item, orderId));
  }

  // ── Utility ───────────────────────────────────────────────────────────

  function _slugify(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]/g, '');
  }

  return {
    trackOrder,
    trackItemOrdered,
    trackItemCancelled,
    trackKitchenStart,
    trackKitchenComplete,
  };

})();

window.AnalyticsHooks = AnalyticsHooks;


// ═══════════════════════════════════════════════════════════════════════════
//  Diagnostics counter (minimal UI — per spec "optional simple diagnostics")
//  Exposed as window.AnalyticsDiagnostics for console debugging.
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
//  7H.11 — CART ANALYTICS HOOKS
//  Phase 7H.11.1–7H.11.7 — Cart event layer, item/modifier/combo/split/
//  pricing/recovery tracking, and runtime safety layer.
//
//  New event types:
//    CART_ITEM_ADDED       — item pushed to active cart
//    CART_ITEM_REMOVED     — item removed from cart (UI button)
//    CART_QTY_CHANGED      — quantity +/- on an existing cart row
//    CART_CLEARED          — manual clear or table session close
//    CART_CHECKOUT         — placeOrder() succeeded (KOT sent)
//    CART_SETTLEMENT       — confirmSettlement() completed
//    CART_SPLIT_OPENED     — split-bill modal confirmed (n-way split)
//    CART_DISCOUNT_APPLIED — discount saved to session
//    CART_PRICING_DYNAMIC  — dynamic pricing rule fired on an item
//    CART_ABANDONED        — cart left idle beyond threshold
//    CART_RECOVERED        — Phase 4A crash/session restore
//
//  All handlers are async (via AnalyticsEventBus drain),
//  non-blocking, and memory-safe.
// ═══════════════════════════════════════════════════════════════════════════

// ─── 7H.11.1 — Cart Analytics Event Layer ─────────────────────────────────
// Register new event types into the TF_EVENTS registry (if available)
// and wire tracker subscriptions.

(function _registerCartAnalyticsEvents() {
  if (typeof TF_EVENTS !== 'undefined') {
    var _cartEvts = [
      'CART_ITEM_ADDED',
      'CART_ITEM_REMOVED',
      'CART_QTY_CHANGED',
      'CART_CLEARED',
      'CART_CHECKOUT',
      'CART_SETTLEMENT',
      'CART_SPLIT_OPENED',
      'CART_DISCOUNT_APPLIED',
      'CART_PRICING_DYNAMIC',
      'CART_ABANDONED',
      'CART_RECOVERED',
    ];
    _cartEvts.forEach(function(k) { TF_EVENTS[k] = k; });
    console.log('[Analytics 7H.11] Cart analytics event types registered in TF_EVENTS.');
  }
})();

// ─── 7H.11.2 — Cart Item Tracker ──────────────────────────────────────────
const CartItemTracker = (function() {

  const KEY = 'tf_analytics_cart_items';

  let _stats = null;

  function _load() {
    if (_stats) return _stats;
    try {
      const raw = localStorage.getItem(KEY);
      _stats = raw ? JSON.parse(raw) : _fresh();
    } catch(e) { _stats = _fresh(); }
    return _stats;
  }

  function _fresh() {
    return {
      additions  : {},   // { [itemKey]: { count, lastSeen } }
      removals   : {},
      qtyChanges : 0,
      cartClears : 0,
      checkouts  : 0,
      lastReset  : new Date().toISOString(),
    };
  }

  let _saveTimer = null;
  function _scheduleSave() {
    if (_saveTimer) return;
    _saveTimer = setTimeout(function() {
      _saveTimer = null;
      try { localStorage.setItem(KEY, JSON.stringify(_stats)); } catch(e) {}
    }, 2500);
  }

  function onCartItemAdded(evt) {
    if (!AnalyticsConfig.get('trackItems')) return;
    const s   = _load();
    const key = evt.itemId || evt.itemName || 'unknown';
    if (!s.additions[key]) s.additions[key] = { count: 0, revenue: 0, lastSeen: null };
    s.additions[key].count++;
    s.additions[key].revenue  += (evt.price || 0) * (evt.qty || 1);
    s.additions[key].lastSeen  = new Date().toISOString();
    _scheduleSave();
  }

  function onCartItemRemoved(evt) {
    if (!AnalyticsConfig.get('trackItems')) return;
    const s   = _load();
    const key = evt.itemId || evt.itemName || 'unknown';
    if (!s.removals[key]) s.removals[key] = { count: 0 };
    s.removals[key].count++;
    _scheduleSave();
  }

  function onCartQtyChanged(evt) {
    const s = _load();
    s.qtyChanges = (s.qtyChanges || 0) + 1;
    _scheduleSave();
  }

  function onCartCleared() {
    const s = _load();
    s.cartClears = (s.cartClears || 0) + 1;
    _scheduleSave();
  }

  function onCartCheckout() {
    const s = _load();
    s.checkouts = (s.checkouts || 0) + 1;
    _scheduleSave();
  }

  function getStats() {
    return JSON.parse(JSON.stringify(_load()));
  }

  function getTopAdditions(n) {
    n = n || 10;
    const s = _load();
    return Object.entries(s.additions)
      .map(function(pair) { return Object.assign({ name: pair[0] }, pair[1]); })
      .sort(function(a,b) { return b.count - a.count; })
      .slice(0, n);
  }

  // Wire subscriptions
  AnalyticsEventBus.on('CART_ITEM_ADDED',   onCartItemAdded);
  AnalyticsEventBus.on('CART_ITEM_REMOVED', onCartItemRemoved);
  AnalyticsEventBus.on('CART_QTY_CHANGED',  onCartQtyChanged);
  AnalyticsEventBus.on('CART_CLEARED',      onCartCleared);
  AnalyticsEventBus.on('CART_CHECKOUT',     onCartCheckout);

  return { getStats, getTopAdditions };

})();
window.CartItemTracker = CartItemTracker;


// ─── 7H.11.4 — Split Billing Analytics ────────────────────────────────────
const SplitBillingTracker = (function() {

  const KEY = 'tf_analytics_split_billing';

  let _stats = null;

  function _load() {
    if (_stats) return _stats;
    try {
      const raw = localStorage.getItem(KEY);
      _stats = raw ? JSON.parse(raw) : _fresh();
    } catch(e) { _stats = _fresh(); }
    return _stats;
  }

  function _fresh() {
    return {
      splitCount   : 0,    // total split bill events
      totalParts   : 0,    // sum of n across all splits (avg = totalParts/splitCount)
      byPartCount  : {},   // { "2": count, "3": count, … }
      methodFreq   : {},   // payment method frequency across all settlement rows
      settlements  : 0,    // total settlement events
      lastReset    : new Date().toISOString(),
    };
  }

  let _saveTimer = null;
  function _scheduleSave() {
    if (_saveTimer) return;
    _saveTimer = setTimeout(function() {
      _saveTimer = null;
      try { localStorage.setItem(KEY, JSON.stringify(_stats)); } catch(e) {}
    }, 2500);
  }

  function onSplitOpened(evt) {
    const s = _load();
    s.splitCount++;
    s.totalParts += (evt.parts || 2);
    const pKey = String(evt.parts || 2);
    s.byPartCount[pKey] = (s.byPartCount[pKey] || 0) + 1;
    _scheduleSave();
  }

  function onSettlement(evt) {
    const s = _load();
    s.settlements++;
    // Track payment method frequency
    var payments = evt.payments || (evt.method ? [{ method: evt.method }] : []);
    payments.forEach(function(p) {
      var m = p.method || 'unknown';
      s.methodFreq[m] = (s.methodFreq[m] || 0) + 1;
    });
    _scheduleSave();
  }

  function getStats() {
    return JSON.parse(JSON.stringify(_load()));
  }

  function getAverageSplitParts() {
    const s = _load();
    return s.splitCount > 0 ? Math.round(s.totalParts / s.splitCount * 10) / 10 : 0;
  }

  AnalyticsEventBus.on('CART_SPLIT_OPENED', onSplitOpened);
  AnalyticsEventBus.on('CART_SETTLEMENT',   onSettlement);

  return { getStats, getAverageSplitParts };

})();
window.SplitBillingTracker = SplitBillingTracker;


// ─── 7H.11.5 — Pricing Analytics ──────────────────────────────────────────
const PricingAnalyticsTracker = (function() {

  const KEY = 'tf_analytics_pricing';

  let _stats = null;

  function _load() {
    if (_stats) return _stats;
    try {
      const raw = localStorage.getItem(KEY);
      _stats = raw ? JSON.parse(raw) : _fresh();
    } catch(e) { _stats = _fresh(); }
    return _stats;
  }

  function _fresh() {
    return {
      dynamicPricingFired : 0,    // items with a dynamic pricing rule applied
      dynamicRuleFreq     : {},   // { [ruleLabel]: count }
      discountApplied     : 0,
      discountFreq        : {},   // { "percent": count, "flat": count }
      totalDiscountValue  : 0,
      cartValues          : [],   // rolling last 200 cart totals for average calc
      avgCartValue        : 0,
      lastReset           : new Date().toISOString(),
    };
  }

  const MAX_CART_VALUES = 200;

  let _saveTimer = null;
  function _scheduleSave() {
    if (_saveTimer) return;
    _saveTimer = setTimeout(function() {
      _saveTimer = null;
      try { localStorage.setItem(KEY, JSON.stringify(_stats)); } catch(e) {}
    }, 2500);
  }

  function onDynamicPricing(evt) {
    const s = _load();
    s.dynamicPricingFired++;
    const ruleLabel = (evt.ruleLabel || evt.rule || 'unknown');
    s.dynamicRuleFreq[ruleLabel] = (s.dynamicRuleFreq[ruleLabel] || 0) + 1;
    _scheduleSave();
  }

  function onDiscountApplied(evt) {
    const s = _load();
    s.discountApplied++;
    s.discountFreq[evt.discountType || 'unknown'] = (s.discountFreq[evt.discountType || 'unknown'] || 0) + 1;
    s.totalDiscountValue += (evt.discountValue || 0);
    _scheduleSave();
  }

  function onSettlement(evt) {
    if (!evt.grandTotal) return;
    const s = _load();
    s.cartValues.push(evt.grandTotal);
    if (s.cartValues.length > MAX_CART_VALUES) {
      s.cartValues = s.cartValues.slice(-MAX_CART_VALUES);
    }
    if (s.cartValues.length) {
      const sum = s.cartValues.reduce(function(a, v) { return a + v; }, 0);
      s.avgCartValue = Math.round((sum / s.cartValues.length) * 100) / 100;
    }
    _scheduleSave();
  }

  function getStats() {
    return JSON.parse(JSON.stringify(_load()));
  }

  AnalyticsEventBus.on('CART_PRICING_DYNAMIC',  onDynamicPricing);
  AnalyticsEventBus.on('CART_DISCOUNT_APPLIED', onDiscountApplied);
  AnalyticsEventBus.on('CART_SETTLEMENT',       onSettlement);

  return { getStats };

})();
window.PricingAnalyticsTracker = PricingAnalyticsTracker;


// ─── 7H.11.6 — Cart Recovery / Abandonment Tracker ────────────────────────
const CartAbandonmentTracker = (function() {

  const KEY            = 'tf_analytics_cart_abandonment';
  const IDLE_THRESHOLD = 15 * 60 * 1000; // 15 min idle → abandoned

  let _stats       = null;
  let _idleTimer   = null;
  let _cartActive  = false;
  let _lastActivity= 0;

  function _load() {
    if (_stats) return _stats;
    try {
      const raw = localStorage.getItem(KEY);
      _stats = raw ? JSON.parse(raw) : _fresh();
    } catch(e) { _stats = _fresh(); }
    return _stats;
  }

  function _fresh() {
    return {
      abandoned   : 0,
      recovered   : 0,
      lastReset   : new Date().toISOString(),
    };
  }

  let _saveTimer = null;
  function _scheduleSave() {
    if (_saveTimer) return;
    _saveTimer = setTimeout(function() {
      _saveTimer = null;
      try { localStorage.setItem(KEY, JSON.stringify(_stats)); } catch(e) {}
    }, 2500);
  }

  function _resetIdleTimer() {
    if (_idleTimer) clearTimeout(_idleTimer);
    if (!_cartActive) return;
    _lastActivity = Date.now();
    _idleTimer = setTimeout(function() {
      if (_cartActive) {
        _cartActive = false;
        AnalyticsEventBus.emit('CART_ABANDONED', {
          idleMs   : IDLE_THRESHOLD,
          timestamp: new Date().toISOString(),
        });
      }
    }, IDLE_THRESHOLD);
  }

  function onCartItemAdded() {
    _cartActive = true;
    _resetIdleTimer();
  }

  function onCartCleared() {
    _cartActive = false;
    if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
  }

  function onCartCheckout() {
    _cartActive = false;
    if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
  }

  function onCartSettlement() {
    _cartActive = false;
    if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
  }

  function onCartAbandoned() {
    const s = _load();
    s.abandoned++;
    _scheduleSave();
    console.log('[Analytics 7H.11.6] Cart abandoned (idle > ' + (IDLE_THRESHOLD / 60000) + ' min)');
  }

  function onCartRecovered(evt) {
    const s = _load();
    s.recovered++;
    _scheduleSave();
    console.log('[Analytics 7H.11.6] Cart recovered:', evt);
  }

  AnalyticsEventBus.on('CART_ITEM_ADDED',  onCartItemAdded);
  AnalyticsEventBus.on('CART_CLEARED',     onCartCleared);
  AnalyticsEventBus.on('CART_CHECKOUT',    onCartCheckout);
  AnalyticsEventBus.on('CART_SETTLEMENT',  onCartSettlement);
  AnalyticsEventBus.on('CART_ABANDONED',   onCartAbandoned);
  AnalyticsEventBus.on('CART_RECOVERED',   onCartRecovered);

  function getStats() {
    return JSON.parse(JSON.stringify(_load()));
  }

  return { getStats };

})();
window.CartAbandonmentTracker = CartAbandonmentTracker;


// ─── 7H.11.7 — Runtime Safety Layer ───────────────────────────────────────
// All public cart hook calls below are wrapped in _safeEmit() which:
//   • catches any exception inside the hook
//   • defers to the AnalyticsEventBus drain (already async via requestIdleCallback/setTimeout)
//   • never throws back to the caller

function _safeCartEmit(type, payload) {
  try {
    if (typeof AnalyticsConfig !== 'undefined' && !AnalyticsConfig.isEnabled()) return;
    AnalyticsEventBus.emit(type, payload || {});
  } catch(e) {
    console.warn('[Analytics 7H.11] _safeCartEmit error for ' + type + ':', e);
  }
}

// ─── 7H.11 — Extended Public API (CartAnalyticsHooks) ────────────────────
const CartAnalyticsHooks = (function() {

  // 7H.11.2 — Item added to cart
  function trackCartItemAdded(item, cartId) {
    _safeCartEmit('CART_ITEM_ADDED', {
      cartId    : cartId || null,
      itemId    : (item.name || '').toLowerCase().replace(/\s+/g,'_').replace(/[^a-z0-9_]/g,''),
      itemName  : item.name,
      qty       : item.qty || 1,
      price     : item.price || 0,
      category  : item.category || null,
      metadata  : {
        variant   : item.variantName || item.size || null,
        modifiers : Array.isArray(item.modifiers)    ? item.modifiers.map(function(m){return m.name;})    : [],
        addons    : Array.isArray(item.selectedAddons) ? item.selectedAddons.map(function(a){return a.name;}) : [],
        isCombo   : item.type === 'combo',
        isDynamic : !!(item._dynamicPricing),
      },
    });
  }

  // 7H.11.2 — Item removed from cart
  function trackCartItemRemoved(item, cartId) {
    _safeCartEmit('CART_ITEM_REMOVED', {
      cartId   : cartId || null,
      itemId   : (item.name || '').toLowerCase().replace(/\s+/g,'_').replace(/[^a-z0-9_]/g,''),
      itemName : item.name,
      qty      : item.qty || 1,
    });
  }

  // 7H.11.2 — Quantity changed
  function trackCartQtyChanged(itemKey, delta, cartId) {
    _safeCartEmit('CART_QTY_CHANGED', {
      cartId  : cartId || null,
      itemKey : itemKey,
      delta   : delta,
    });
  }

  // 7H.11.1 — Cart cleared
  function trackCartCleared(cartId, itemCount) {
    _safeCartEmit('CART_CLEARED', {
      cartId    : cartId || null,
      itemCount : itemCount || 0,
    });
  }

  // 7H.11.1 — KOT placed (checkout)
  function trackCartCheckout(items, orderId, cartId) {
    _safeCartEmit('CART_CHECKOUT', {
      cartId  : cartId || null,
      orderId : orderId,
      items   : Array.isArray(items) ? items.length : 0,
      total   : Array.isArray(items) ? items.reduce(function(s,i){ return s+(i.price||0)*(i.qty||1); }, 0) : 0,
    });
  }

  // 7H.11.4 — Settlement confirmed
  function trackCartSettlement(grandTotal, payments, tableId) {
    _safeCartEmit('CART_SETTLEMENT', {
      cartId     : tableId || null,
      grandTotal : grandTotal || 0,
      payments   : payments || [],
      method     : payments && payments.length > 1 ? 'split' : (payments && payments[0] ? payments[0].method : 'unknown'),
    });
  }

  // 7H.11.4 — Split bill confirmed
  function trackCartSplitOpened(parts, totalAmount, tableId) {
    _safeCartEmit('CART_SPLIT_OPENED', {
      cartId      : tableId || null,
      parts       : parts || 2,
      totalAmount : totalAmount || 0,
    });
  }

  // 7H.11.5 — Discount applied
  function trackCartDiscountApplied(discountType, discountValue, tableId) {
    _safeCartEmit('CART_DISCOUNT_APPLIED', {
      cartId        : tableId || null,
      discountType  : discountType,   // "percent" | "flat"
      discountValue : discountValue || 0,
    });
  }

  // 7H.11.5 — Dynamic pricing fired on item
  function trackCartDynamicPricing(item, dpResult, cartId) {
    _safeCartEmit('CART_PRICING_DYNAMIC', {
      cartId      : cartId || null,
      itemName    : item.name,
      ruleLabel   : dpResult && dpResult.label || 'unknown',
      originalPrice : dpResult && dpResult.originalPrice || 0,
      finalPrice    : dpResult && dpResult.finalPrice   || 0,
      saving        : dpResult ? ((dpResult.originalPrice||0) - (dpResult.finalPrice||0)) : 0,
    });
  }

  // 7H.11.6 — Cart recovered from crash / session
  function trackCartRecovered(restoredCount, source) {
    _safeCartEmit('CART_RECOVERED', {
      restoredCount : restoredCount || 0,
      source        : source || 'phase4a',    // "phase4a" | "table_session"
      timestamp     : new Date().toISOString(),
    });
  }

  return {
    trackCartItemAdded,
    trackCartItemRemoved,
    trackCartQtyChanged,
    trackCartCleared,
    trackCartCheckout,
    trackCartSettlement,
    trackCartSplitOpened,
    trackCartDiscountApplied,
    trackCartDynamicPricing,
    trackCartRecovered,
  };

})();
window.CartAnalyticsHooks = CartAnalyticsHooks;

console.log('[Analytics 7H.11] Cart analytics hooks loaded. CartAnalyticsHooks, CartItemTracker, SplitBillingTracker, PricingAnalyticsTracker, CartAbandonmentTracker available.');


// ═══════════════════════════════════════════════════════════════════════════
//  Diagnostics — extended for 7H.11
// ═══════════════════════════════════════════════════════════════════════════

window.AnalyticsDiagnostics = {
  summary() {
    const stats = AnalyticsTracker.getStats();
    const timing = KitchenTimingHooks.getTimingStats();
    const topItems = AnalyticsTracker.getTopItems(5);
    const topMods  = AnalyticsTracker.getTopModifiers(5);
    const topCombos= AnalyticsTracker.getTopCombos(5);
    console.group('[Analytics 7G.12 + 7H.11] Diagnostics Summary');
    console.log('Config:', AnalyticsConfig.getAll());
    console.log('Top Items (orders):', topItems);
    console.log('Top Modifiers:', topMods);
    console.log('Top Combos:', topCombos);
    console.log('Categories:', stats.categories);
    console.log('Kitchen — avg prep:', timing.avgMs ? Math.round(timing.avgMs / 1000) + 's' : 'n/a',
                '| delayed:', timing.delayedCount);
    // 7H.11 cart analytics
    console.group('[7H.11] Cart Analytics');
    console.log('Top Cart Additions:', CartItemTracker.getTopAdditions(5));
    console.log('Cart Item Stats:', CartItemTracker.getStats());
    console.log('Split Billing Stats:', SplitBillingTracker.getStats(),
                '| Avg parts:', SplitBillingTracker.getAverageSplitParts());
    const pricing = PricingAnalyticsTracker.getStats();
    console.log('Pricing — avg cart value: ₹' + pricing.avgCartValue,
                '| discounts applied:', pricing.discountApplied,
                '| dynamic pricing fired:', pricing.dynamicPricingFired);
    console.log('Abandonment / Recovery:', CartAbandonmentTracker.getStats());
    console.groupEnd();
    console.groupEnd();
  },
  reset() {
    [
      'tf_analytics_events',
      'tf_analytics_stats',
      'tf_analytics_kitchen',
      'tf_analytics_prefs',
      // 7H.11 stores
      'tf_analytics_cart_items',
      'tf_analytics_split_billing',
      'tf_analytics_pricing',
      'tf_analytics_cart_abandonment',
    ].forEach(k => {
      try { localStorage.removeItem(k); } catch(e) {}
    });
    console.log('[Analytics 7G.12 + 7H.11] All analytics data cleared.');
  },
};

console.log('[Analytics 7G.12 + 7H.11] Hooks loaded. Call AnalyticsDiagnostics.summary() to inspect.');