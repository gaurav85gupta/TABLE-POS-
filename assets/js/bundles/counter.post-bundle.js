

/* ── analytics-hooks.js ── */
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
        try { fn(evt); } catch (e) { }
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
      }

  function onCartRecovered(evt) {
    const s = _load();
    s.recovered++;
    _scheduleSave();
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
                                // 7H.11 cart analytics
                    const pricing = PricingAnalyticsTracker.getStats();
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
      },
};


/* ── activity-logger.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/activity-logger.js — NextGenAutomations POS
//  Phase 7F.3.7 — Staff Activity Logs (foundation)
//  Phase 7F.7   — Enterprise Activity Logging System (extended)
//
//  7F.7 ADDITIONS (extends 7F.3.7 without breaking existing callers):
//    7F.7.1 — Core Activity Logger Foundation
//             Extended log structure: activityId, scope, restaurantId, roleId,
//             sessionId, deviceId, severity, module, eventType, runtimeTarget
//    7F.7.2 — Authentication & Security Logging
//             logLogin(), logLogout(), logFailedLogin(), logSessionExpired(),
//             logForcedLogout(), logPermissionViolation(), logSuspiciousActivity()
//    7F.7.3 — Staff Activity Tracking (pre-existing; extended metadata)
//    7F.7.4 — Operational Event Logging
//             logOperationalEvent(): reconnect, queue overflow, sync recovery,
//             runtime failures, print failures, offline restore
//    7F.7.5 — Platform / Superadmin Logging (isolated scope)
//             logPlatformAction(): restaurant creation, subscription changes,
//             support actions — always scope:'platform', never mixed with restaurant
//    7F.7.6 — Realtime Activity Feed
//             ActivityLogger.Feed.subscribe(fn) / unsubscribe(fn) / latest(n)
//    7F.7.7 — Activity Search & Filters
//             Extended getLogs(): scope, severity, module, eventType, deviceId,
//             restaurantId, runtimeTarget filter options
//    7F.7.8 — Stability Pass
//             Duplicate-log guard (50 ms window), memory-leak protection,
//             async-safe fire-and-forget pattern, stale-state prevention
//
//  WHAT THIS FILE IS:
//    Centralized, append-only operational activity log for all runtime events.
//    Covers authentication, staff actions, billing, kitchen, operational events,
//    and platform operations — all in one log stream with scope isolation.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an analytics dashboard or reporting engine
//    ✗ Not an attendance or payroll system
//    ✗ Not a backend SIEM (logs are frontend-local; cloud sync is a future phase)
//    ✗ Does not replace PermissionEngine enforcement (which runs BEFORE action)
//
//  LOAD ORDER (unchanged from 7F.3.7):
//    1. eventbus.js          (optional — for live cross-tab sync)
//    2. broadcast-sync.js    (optional — enables cross-tab delivery)
//    3. staff-manager.js     (StaffManager)
//    4. current-staff.js     (CurrentStaff — auto-injected into every log)
//    5. permission-engine.js (PermissionEngine)
//    6. activity-logger.js   ← this file
//    7. page scripts (counter.js, table.js, kitchen.js, settings.js, …)
//
//  EXTENDED LOG STRUCTURE (7F.7.1):
//    {
//      activityId  : "act_1716000000000_a3f7",  // 7F.7 canonical id (was 'id')
//      id          : "act_1716000000000_a3f7",  // alias kept for 7F.3.7 compat
//      scope       : "restaurant" | "platform", // 7F.7 isolation
//      restaurantId: "rest_001",                // 7F.7 restaurant binding
//      userId      : "staff_002",               // alias for operatorId
//      roleId      : "cashier",                 // alias for role
//      sessionId   : "sess_...",                // from TF_KEYS.sessionId
//      deviceId    : "dev_...",                 // from DeviceSessionManager
//      module      : "counter" | "kitchen" | "auth" | ...,
//      eventType   : "action" | "security" | "operational" | "platform",
//      severity    : "info" | "warn" | "critical",
//      runtimeTarget: "counter" | "table" | "kitchen" | "superadmin" | ...,
//      action      : "settle_payment",
//      label       : "Payment Settled",
//      category    : "payment",
//      operatorId  : "staff_002",               // 7F.3.7 compat field
//      operatorName: "Rahul",
//      role        : "cashier",                 // 7F.3.7 compat field
//      tableId     : "T4",
//      orderId     : "ORD-1004",
//      kotId       : "KOT-22",
//      timestamp   : "2025-05-18T14:32:00.000Z",
//      metadata    : {},
//      summary     : "👔 Rahul settled payment on T4"
//    }
//
//  SEVERITY LEVELS:
//    info     — normal operational events
//    warn     — unusual but non-critical events (high discount, void, etc.)
//    critical — security events, forced logout, permission violations
//
//  EVENT TYPES:
//    action      — staff-initiated POS operation
//    security    — auth, permission violations, suspicious activity
//    operational — runtime infrastructure (reconnect, print failure, etc.)
//    platform    — superadmin/platform-scope events (isolated)
//
//  CATEGORIES (extended):
//    payment | table | kitchen | billing | management | auth |
//    security | operational | platform
//
//  PUBLIC API:
//    ActivityLogger.logAction(action, label, category, context)  → log entry
//    ActivityLogger.getLogs(options)     → filtered + sorted log array
//    ActivityLogger.filterLogs(options)  → alias for getLogs
//    ActivityLogger.clearLogs()          → removes all logs (dev/admin only)
//    ActivityLogger.count()              → total log count
//    ActivityLogger.ACTIONS             → canonical action constants
//    ActivityLogger.CATEGORIES          → category constants
//    ActivityLogger.SEVERITY            → severity constants (7F.7.1)
//    ActivityLogger.EVENT_TYPES         → event type constants (7F.7.1)
//    ActivityLogger.Actions.*           → pre-built helpers (7F.3.7 compat)
//    ActivityLogger.Auth.*              → auth/security helpers (7F.7.2)
//    ActivityLogger.Operational.*       → operational helpers (7F.7.4)
//    ActivityLogger.Platform.*          → platform helpers (7F.7.5)
//    ActivityLogger.Feed.*              → realtime feed (7F.7.6)
//
//  LOG LIMITS:
//    Restaurant logs: 1000 most-recent entries
//    Platform logs  :  500 most-recent entries (separate storage key)
//
//  DEBUG CONSOLE PREFIXES:
//    [ACTIVITY LOGGED]   — every successful log write
//    [PAYMENT ACTION]    — payment category
//    [TABLE ACTION]      — table category
//    [KITCHEN ACTION]    — kitchen category
//    [BILLING ACTION]    — billing category
//    [MGMT ACTION]       — management category
//    [AUTH ACTION]       — auth/security category
//    [OPS ACTION]        — operational category
//    [PLATFORM ACTION]   — platform-scope logs
//
//  STABILITY GUARANTEES (7F.7.8):
//    • Duplicate-log guard: same action+operatorId within 50 ms is suppressed
//    • Memory-safe feed: subscriber array pruned on unsubscribe
//    • Fire-and-forget: logAction() never throws — errors are swallowed after warning
//    • Storage overflow: separate platform key prevents cross-contamination
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Constants ────────────────────────────────────────────────────────────

  var STORAGE_KEY          = 'tf_activity_logs';
  var STORAGE_KEY_PLATFORM = 'tf_activity_logs_platform';  // 7F.7.5 — isolated platform logs
  var MAX_LOGS             = 1000;
  var MAX_LOGS_PLATFORM    = 500;

  // ── 7F.7.1 — Severity levels ────────────────────────────────────────────
  var SEVERITY = {
    INFO     : 'info',
    WARN     : 'warn',
    CRITICAL : 'critical',
  };

  // ── 7F.7.1 — Event types ────────────────────────────────────────────────
  var EVENT_TYPES = {
    ACTION      : 'action',       // staff-initiated POS operation
    SECURITY    : 'security',     // auth, permission violations
    OPERATIONAL : 'operational',  // runtime infrastructure events
    PLATFORM    : 'platform',     // superadmin/platform-scope
  };

  // ── Canonical action names (extended for 7F.7) ──────────────────────────
  var ACTIONS = {
    // Payment
    SETTLE_PAYMENT          : 'settle_payment',
    SPLIT_BILL              : 'split_bill',
    VOID_BILL               : 'void_bill',
    REOPEN_BILL             : 'reopen_bill',
    // Discount
    APPLY_DISCOUNT          : 'apply_discount',
    HIGH_DISCOUNT_OVERRIDE  : 'high_discount_override',
    // Table management
    TRANSFER_TABLE          : 'transfer_table',
    MERGE_TABLE             : 'merge_table',
    REASSIGN_WAITER         : 'reassign_waiter',
    // Kitchen
    PRINT_KOT               : 'print_kot',
    ORDER_CANCELLED         : 'order_cancelled',
    KITCHEN_PREPARING       : 'kitchen_preparing',
    KITCHEN_READY           : 'kitchen_ready',
    KITCHEN_DELAY_ALERT     : 'kitchen_delay_alert',
    // Management / config
    SETTINGS_CHANGED        : 'settings_changed',
    STAFF_UPDATED           : 'staff_updated',
    // ── 7F.7.2 — Auth / Security actions ────────────────────────────────
    LOGIN                   : 'login',
    LOGOUT                  : 'logout',
    LOGIN_FAILED            : 'login_failed',
    SESSION_EXPIRED         : 'session_expired',
    FORCED_LOGOUT           : 'forced_logout',
    PERMISSION_VIOLATION    : 'permission_violation',
    SUSPICIOUS_ACTIVITY     : 'suspicious_activity',
    // ── 7F.7.4 — Operational event actions ──────────────────────────────
    REALTIME_RECONNECT      : 'realtime_reconnect',
    QUEUE_OVERFLOW          : 'queue_overflow',
    SYNC_RECOVERY           : 'sync_recovery',
    RUNTIME_FAILURE         : 'runtime_failure',
    PRINT_FAILURE           : 'print_failure',
    OFFLINE_RESTORE         : 'offline_restore',
    // ── 7F.7.5 — Platform actions ────────────────────────────────────────
    RESTAURANT_CREATED      : 'restaurant_created',
    SUBSCRIPTION_CHANGED    : 'subscription_changed',
    SUPPORT_ACTION          : 'support_action',
    PLATFORM_ADMIN_ACTION   : 'platform_admin_action',
  };

  // ── Categories (extended for 7F.7) ─────────────────────────────────────
  var CATEGORIES = {
    PAYMENT     : 'payment',
    TABLE       : 'table',
    KITCHEN     : 'kitchen',
    BILLING     : 'billing',
    MANAGEMENT  : 'management',
    AUTH        : 'auth',
    SECURITY    : 'security',     // 7F.7.2
    OPERATIONAL : 'operational',  // 7F.7.4
    PLATFORM    : 'platform',     // 7F.7.5
  };

  // ── Category → debug prefix map ────────────────────────────────────────
  var _CAT_PREFIX = {
    payment    : '[PAYMENT ACTION]',
    table      : '[TABLE ACTION]',
    kitchen    : '[KITCHEN ACTION]',
    billing    : '[BILLING ACTION]',
    management : '[MGMT ACTION]',
    auth       : '[AUTH ACTION]',
    security   : '[AUTH ACTION]',
    operational: '[OPS ACTION]',
    platform   : '[PLATFORM ACTION]',
  };

  // ── 7F.7.8 — Duplicate-log guard ─────────────────────────────────────────
  // Prevents double-logging the same action from the same operator within 50ms
  // (e.g., double-click or re-render loops triggering multiple calls).
  var _DEDUP_WINDOW_MS = 50;
  var _lastLogKey      = '';
  var _lastLogTime     = 0;

  // ─── Internal state ───────────────────────────────────────────────────────

  /** In-memory log array (restaurant scope). Authoritative during the session. */
  var _logs = [];

  /** In-memory log array for platform-scope logs (isolated). */
  var _platformLogs = [];

  /** Whether the in-memory arrays have been loaded from localStorage. */
  var _loaded         = false;
  var _platformLoaded = false;

  // ── 7F.7.6 — Realtime Feed subscriber registry ────────────────────────────
  var _feedSubscribers = [];  // array of callback functions

  // ─── Logging helpers ──────────────────────────────────────────────────────

  function _log(msg, data) {
    data !== undefined
}

  function _warn(msg, data) {
    data !== undefined
}

  // ─── Persistence helpers ──────────────────────────────────────────────────

  /**
   * Load logs from localStorage into memory. Idempotent — only runs once.
   * 7F.7.1 — loads both restaurant and platform arrays separately.
   */
  function _load() {
    if (_loaded) return;
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) _logs = parsed;
      }
    } catch (e) {
      _warn('Failed to parse activity logs from localStorage:', e);
      _logs = [];
    }
    _loaded = true;
    _log('Loaded ' + _logs.length + ' restaurant logs from storage.');
  }

  function _loadPlatform() {
    if (_platformLoaded) return;
    try {
      var raw = localStorage.getItem(STORAGE_KEY_PLATFORM);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) _platformLogs = parsed;
      }
    } catch (e) {
      _warn('Failed to parse platform logs from localStorage:', e);
      _platformLogs = [];
    }
    _platformLoaded = true;
    _log('Loaded ' + _platformLogs.length + ' platform logs from storage.');
  }

  /**
   * Persist in-memory logs to localStorage.
   * 7F.7.5 — platform logs are written to a separate key.
   */
  function _persist(isPlatform) {
    if (isPlatform) {
      if (_platformLogs.length > MAX_LOGS_PLATFORM) {
        _platformLogs = _platformLogs.slice(_platformLogs.length - MAX_LOGS_PLATFORM);
      }
      try { localStorage.setItem(STORAGE_KEY_PLATFORM, JSON.stringify(_platformLogs)); }
      catch (e) { _warn('Failed to persist platform logs:', e); }
      return;
    }
    if (_logs.length > MAX_LOGS) {
      _logs = _logs.slice(_logs.length - MAX_LOGS);
      _log('Log cap enforced — trimmed to ' + MAX_LOGS + ' entries.');
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(_logs)); }
    catch (e) { _warn('Failed to persist activity logs to localStorage:', e); }
  }

  // ─── Operator resolution ──────────────────────────────────────────────────

  /**
   * _getOperator()
   * Resolves the current operator from CurrentStaff.
   * Falls back to "Unknown Operator" if CurrentStaff is not available or
   * the operator session has not been resolved yet.
   *
   * @returns {{ id: string, name: string, role: string }}
   */
  function _getOperator() {
    if (typeof CurrentStaff !== 'undefined' && CurrentStaff.get()) {
      var op = CurrentStaff.get();
      return {
        operatorId  : op.id   || 'unknown',
        operatorName: op.name || 'Unknown Operator',
        role        : op.role || 'unknown',
      };
    }
    _warn('CurrentStaff not available — logging as Unknown Operator.');
    return {
      operatorId  : 'unknown',
      operatorName: 'Unknown Operator',
      role        : 'unknown',
    };
  }

  // ─── ID generator ────────────────────────────────────────────────────────

  /**
   * 7F.7.1 — Generates a unique activity ID.
   * Format: act_<timestamp>_<4-char-random>
   * The 'log_' prefix from 7F.3.7 is still returned as 'id' for compat.
   */
  function _generateId() {
    return 'act_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  // ─── 7F.7.1 — Runtime context resolver ───────────────────────────────────
  //
  // Resolves scope, restaurantId, roleId, sessionId, deviceId without
  // requiring specific modules to be present. Gracefully degrades.

  function _getRuntimeContext() {
    var scope        = 'restaurant';
    var restaurantId = '';
    var roleId       = '';
    var sessionId    = '';
    var deviceId     = '';
    var runtimeTarget = '';

    try {
      // Prefer TF_ROLE_CONTEXT (auth.js + runtime-role-context.js)
      if (typeof TF_ROLE_CONTEXT !== 'undefined') {
        scope         = TF_ROLE_CONTEXT.runtimeScope  ? TF_ROLE_CONTEXT.runtimeScope()  : scope;
        restaurantId  = TF_ROLE_CONTEXT.restaurantId  ? TF_ROLE_CONTEXT.restaurantId()  : restaurantId;
        roleId        = TF_ROLE_CONTEXT.role          ? TF_ROLE_CONTEXT.role()          : roleId;
        sessionId     = TF_ROLE_CONTEXT.sessionId     ? TF_ROLE_CONTEXT.sessionId()     : sessionId;
        runtimeTarget = TF_ROLE_CONTEXT.runtimeTarget ? TF_ROLE_CONTEXT.runtimeTarget() : runtimeTarget;
      } else {
        // Fallback to direct localStorage reads
        scope         = localStorage.getItem('tf_runtime_scope') || 'restaurant';
        restaurantId  = localStorage.getItem('tf_restaurant_id') || '';
        roleId        = localStorage.getItem('role') || '';
        sessionId     = localStorage.getItem('tf_session_id') || '';
      }

      // DeviceSessionManager for deviceId (Phase 7F.6)
      if (typeof DeviceSessionManager !== 'undefined' && DeviceSessionManager.getDeviceId) {
        deviceId = DeviceSessionManager.getDeviceId() || '';
      }
    } catch (_) { /* never fail on context resolution */ }

    return { scope: scope, restaurantId: restaurantId, roleId: roleId,
             sessionId: sessionId, deviceId: deviceId, runtimeTarget: runtimeTarget };
  }

  // ─── Human-readable summary ───────────────────────────────────────────────

  /**
   * _buildSummary(entry)
   * Returns a human-readable log line suitable for audit timeline UI or
   * manager review screens.
   *
   * Example: "👔 Rahul settled payment on T4"
   *
   * @param   {object} entry — full log entry
   * @returns {string}
   */
  function _buildSummary(entry) {
    var who   = entry.operatorName || 'Someone';
    var what  = entry.label        || entry.action;
    var where = '';

    if (entry.tableId && entry.orderId) {
      where = ' on ' + entry.tableId + ' (' + entry.orderId + ')';
    } else if (entry.tableId) {
      where = ' on ' + entry.tableId;
    } else if (entry.orderId) {
      where = ' for ' + entry.orderId;
    }

    return '👔 ' + who + ' ' + what.toLowerCase() + where;
  }

  // ─── Core: logAction ─────────────────────────────────────────────────────

  /**
   * logAction(action, label, category, context)
   *
   * 7F.7.1 — Extended single entry point for all activity logging.
   * Backward-compatible: existing callers (counter.js, table.js, etc.)
   * work without any changes.
   *
   * New 7F.7 context fields (all optional):
   *   context.scope       — override auto-detected scope
   *   context.eventType   — 'action' | 'security' | 'operational' | 'platform'
   *   context.severity    — 'info' | 'warn' | 'critical'
   *   context.module      — source module name (e.g. 'counter', 'auth')
   *   context.deviceId    — override auto-detected deviceId
   *   context.userId      — override auto-detected userId (for auth events)
   *   context.roleId      — override auto-detected roleId
   *   context.restaurantId — override auto-detected restaurantId
   *
   * 7F.7.8 — Stability: fire-and-forget, never throws. Duplicate guard active.
   *
   * @param {string} action    — canonical action key (use ACTIONS constants)
   * @param {string} label     — human-readable label ("Payment Settled")
   * @param {string} category  — one of CATEGORIES values
   * @param {object} [context] — optional context fields
   *
   * @returns {object|null} the completed log entry, or null on guard/error
   */
  function logAction(action, label, category, context) {
    try {
      _load();

      if (!action || typeof action !== 'string') {
        _warn('logAction() called with missing or invalid action — skipped.');
        return null;
      }

      var ctx      = context || {};
      var operator = _getOperator();

      // ── 7F.7.8 — Duplicate-log guard ──────────────────────────────────────
      // Same action from same operator within _DEDUP_WINDOW_MS is suppressed
      var dedupKey = action + '|' + operator.operatorId;
      var now      = Date.now();
      if (dedupKey === _lastLogKey && (now - _lastLogTime) < _DEDUP_WINDOW_MS) {
        _warn('Duplicate log suppressed within ' + _DEDUP_WINDOW_MS + 'ms: ' + action);
        return null;
      }
      _lastLogKey  = dedupKey;
      _lastLogTime = now;

      // ── 7F.7.1 — Resolve runtime context ──────────────────────────────────
      var rtCtx = _getRuntimeContext();

      var isPlatformEntry = (ctx.scope === 'platform') ||
                            (ctx.eventType === EVENT_TYPES.PLATFORM) ||
                            (category === CATEGORIES.PLATFORM) ||
                            (rtCtx.scope === 'platform' && !ctx.scope);

      var entryScope      = ctx.scope || (isPlatformEntry ? 'platform' : rtCtx.scope);
      var entryScope2     = (entryScope === 'platform') ? 'platform' : 'restaurant';

      var activityId = _generateId();

      var entry = {
        // ── 7F.7.1 — Extended fields ───────────────────────────────────────
        activityId   : activityId,
        id           : activityId,          // 7F.3.7 backward compat alias
        scope        : entryScope2,
        restaurantId : ctx.restaurantId  || rtCtx.restaurantId || '',
        userId       : ctx.userId        || operator.operatorId || '',
        roleId       : ctx.roleId        || operator.role       || rtCtx.roleId || '',
        sessionId    : ctx.sessionId     || rtCtx.sessionId     || '',
        deviceId     : ctx.deviceId      || rtCtx.deviceId      || '',
        module       : ctx.module        || _inferModule(category) || '',
        eventType    : ctx.eventType     || EVENT_TYPES.ACTION,
        severity     : ctx.severity      || _inferSeverity(action, category),
        runtimeTarget: ctx.runtimeTarget || rtCtx.runtimeTarget || '',

        // ── Core fields (unchanged from 7F.3.7) ───────────────────────────
        action      : action,
        label       : label || action,
        category    : category || 'management',

        // Operator — always injected from CurrentStaff
        operatorId  : operator.operatorId,
        operatorName: operator.operatorName,
        role        : operator.role,

        // Optional table / order / KOT references
        tableId     : ctx.tableId  || null,
        orderId     : ctx.orderId  || null,
        kotId       : ctx.kotId    || null,

        // ISO timestamp
        timestamp   : new Date().toISOString(),

        // Arbitrary metadata (amounts, waiter names, discount %, etc.)
        metadata    : ctx.metadata || {},
      };

      // Convenience: pre-computed human-readable summary for UI
      entry.summary = _buildSummary(entry);

      // ── Route to correct store ─────────────────────────────────────────
      if (entryScope2 === 'platform') {
        _loadPlatform();
        _platformLogs.push(entry);
        _persist(true);
      } else {
        _logs.push(entry);
        _persist(false);
      }

      // Debug console output — category-specific prefix
      var prefix = _CAT_PREFIX[entry.category] || '[ACTIVITY LOGGED]';
      
      // Broadcast to other open tabs and feed subscribers
      _broadcastLog(entry);
      _notifyFeed(entry);   // 7F.7.6

      return entry;

    } catch (err) {
      // 7F.7.8 — fire-and-forget: logging must NEVER crash the runtime
      _warn('logAction() internal error (non-fatal):', err);
      return null;
    }
  }

  // ─── 7F.7.1 — Severity inference ──────────────────────────────────────────

  function _inferSeverity(action, category) {
    if (category === CATEGORIES.SECURITY || action === ACTIONS.PERMISSION_VIOLATION ||
        action === ACTIONS.FORCED_LOGOUT || action === ACTIONS.SUSPICIOUS_ACTIVITY) {
      return SEVERITY.CRITICAL;
    }
    if (action === ACTIONS.VOID_BILL || action === ACTIONS.HIGH_DISCOUNT_OVERRIDE ||
        action === ACTIONS.REOPEN_BILL || action === ACTIONS.LOGIN_FAILED ||
        action === ACTIONS.SESSION_EXPIRED || action === ACTIONS.PRINT_FAILURE ||
        action === ACTIONS.RUNTIME_FAILURE || action === ACTIONS.QUEUE_OVERFLOW) {
      return SEVERITY.WARN;
    }
    return SEVERITY.INFO;
  }

  // ─── 7F.7.1 — Module inference ────────────────────────────────────────────

  function _inferModule(category) {
    var map = {
      payment    : 'counter',
      billing    : 'counter',
      table      : 'table',
      kitchen    : 'kitchen',
      auth       : 'auth',
      security   : 'auth',
      management : 'settings',
      operational: 'runtime',
      platform   : 'superadmin',
    };
    return map[category] || 'runtime';
  }

  // ─── Broadcast ───────────────────────────────────────────────────────────

  function _broadcastLog(entry) {
    try {
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('ACTIVITY_LOGGED', entry);
      }
    } catch (e) {
      // Non-critical — log is already persisted
    }
  }

  // ─── Query helpers ────────────────────────────────────────────────────────

  /**
   * getLogs(options)
   * 7F.7.7 — Extended filter support.
   * All 7F.3.7 options still work unchanged.
   *
   * NEW filter options:
   *   scope        {string}  — 'restaurant' | 'platform' | 'all' (default: 'restaurant')
   *   severity     {string}  — 'info' | 'warn' | 'critical'
   *   eventType    {string}  — 'action' | 'security' | 'operational' | 'platform'
   *   module       {string}  — exact match on module field
   *   deviceId     {string}  — exact match on deviceId
   *   restaurantId {string}  — exact match on restaurantId
   *   runtimeTarget {string} — exact match on runtimeTarget
   *
   * Existing options (unchanged):
   *   operatorId, operatorName, role, action, category,
   *   tableId, orderId, since, until, limit
   *
   * @param   {object} [options]
   * @returns {object[]} filtered log entries, newest first
   */
  function getLogs(options) {
    _load();

    var opts = options || {};
    var scope = opts.scope || 'restaurant';

    // ── Build source array ────────────────────────────────────────────────
    var source;
    if (scope === 'all') {
      _loadPlatform();
      source = _logs.concat(_platformLogs);
    } else if (scope === 'platform') {
      _loadPlatform();
      source = _platformLogs.slice();
    } else {
      source = _logs.slice();
    }

    // Work newest-first
    var result = source.slice().reverse();

    // ── 7F.3.7 Filters ──────────────────────────────────────────────────────
    if (opts.operatorId) {
      result = result.filter(function (e) { return e.operatorId === opts.operatorId || e.userId === opts.operatorId; });
    }

    if (opts.operatorName) {
      var nameLower = opts.operatorName.toLowerCase();
      result = result.filter(function (e) {
        return (e.operatorName || '').toLowerCase().indexOf(nameLower) !== -1;
      });
    }

    if (opts.role) {
      result = result.filter(function (e) { return e.role === opts.role || e.roleId === opts.role; });
    }

    if (opts.action) {
      result = result.filter(function (e) { return e.action === opts.action; });
    }

    if (opts.category) {
      result = result.filter(function (e) { return e.category === opts.category; });
    }

    if (opts.tableId) {
      result = result.filter(function (e) { return e.tableId === opts.tableId; });
    }

    if (opts.orderId) {
      result = result.filter(function (e) { return e.orderId === opts.orderId; });
    }

    if (opts.since) {
      var since = new Date(opts.since).getTime();
      result = result.filter(function (e) { return new Date(e.timestamp).getTime() >= since; });
    }

    if (opts.until) {
      var until = new Date(opts.until).getTime();
      result = result.filter(function (e) { return new Date(e.timestamp).getTime() <= until; });
    }

    // ── 7F.7.7 — Extended filters ────────────────────────────────────────────
    if (opts.severity) {
      result = result.filter(function (e) { return e.severity === opts.severity; });
    }

    if (opts.eventType) {
      result = result.filter(function (e) { return e.eventType === opts.eventType; });
    }

    if (opts.module) {
      result = result.filter(function (e) { return e.module === opts.module; });
    }

    if (opts.deviceId) {
      result = result.filter(function (e) { return e.deviceId === opts.deviceId; });
    }

    if (opts.restaurantId) {
      result = result.filter(function (e) { return e.restaurantId === opts.restaurantId; });
    }

    if (opts.runtimeTarget) {
      result = result.filter(function (e) { return e.runtimeTarget === opts.runtimeTarget; });
    }

    if (opts.limit && typeof opts.limit === 'number') {
      result = result.slice(0, opts.limit);
    }

    return result;
  }

  /**
   * filterLogs(options)
   * Alias for getLogs — consistent naming with the phase spec.
   */
  var filterLogs = getLogs;

  /**
   * count()
   * Returns the total number of stored log entries.
   */
  function count() {
    _load();
    return _logs.length;
  }

  /**
   * clearLogs()
   * Removes ALL logs from memory and localStorage.
   * Use only in dev/testing or admin reset flows.
   */
  function clearLogs() {
    _logs = [];
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (e) {
      _warn('clearLogs: failed to remove from localStorage:', e);
    }
    _log('All activity logs cleared.');
  }

  // ─── Pre-built action helpers ─────────────────────────────────────────────
  //
  // Each helper encodes the canonical action name, label, and category so
  // callers in counter.js / table.js / kitchen.js only need to pass the
  // context object (tableId, orderId, metadata, etc.).
  //
  // Pattern:
  //   ActivityLogger.Actions.settlePayment({ tableId: 'T4', orderId: 'ORD-99',
  //     metadata: { amount: 450, method: 'cash' } });

  var Actions = {

    // ── Payment ──────────────────────────────────────────────────────────

    /**
     * settlePayment({ tableId, orderId, metadata: { amount, method } })
     */
    settlePayment: function (ctx) {
      return logAction(
        ACTIONS.SETTLE_PAYMENT,
        'Payment Settled',
        CATEGORIES.PAYMENT,
        ctx
      );
    },

    /**
     * splitBill({ tableId, orderId, metadata: { splitCount, splitIndex } })
     */
    splitBill: function (ctx) {
      return logAction(
        ACTIONS.SPLIT_BILL,
        'Split Bill',
        CATEGORIES.PAYMENT,
        ctx
      );
    },

    // ── Billing ───────────────────────────────────────────────────────────

    /**
     * voidBill({ tableId, orderId, metadata: { reason } })
     */
    voidBill: function (ctx) {
      return logAction(
        ACTIONS.VOID_BILL,
        'Bill Voided',
        CATEGORIES.BILLING,
        ctx
      );
    },

    /**
     * reopenBill({ tableId, orderId, metadata: { reason } })
     */
    reopenBill: function (ctx) {
      return logAction(
        ACTIONS.REOPEN_BILL,
        'Bill Reopened',
        CATEGORIES.BILLING,
        ctx
      );
    },

    /**
     * applyDiscount({ tableId, orderId, metadata: { discountPercent, discountAmount, isHighOverride } })
     */
    applyDiscount: function (ctx) {
      var isHigh  = ctx && ctx.metadata && ctx.metadata.isHighOverride;
      var action  = isHigh ? ACTIONS.HIGH_DISCOUNT_OVERRIDE : ACTIONS.APPLY_DISCOUNT;
      var label   = isHigh ? 'High Discount Override Applied' : 'Discount Applied';
      return logAction(action, label, CATEGORIES.BILLING, ctx);
    },

    // ── Table ─────────────────────────────────────────────────────────────

    /**
     * transferTable({ tableId, orderId, metadata: { fromTable, toTable, fromWaiter, toWaiter } })
     */
    transferTable: function (ctx) {
      return logAction(
        ACTIONS.TRANSFER_TABLE,
        'Table Transferred',
        CATEGORIES.TABLE,
        ctx
      );
    },

    /**
     * mergeTable({ tableId, metadata: { tables } })
     */
    mergeTable: function (ctx) {
      return logAction(
        ACTIONS.MERGE_TABLE,
        'Tables Merged',
        CATEGORIES.TABLE,
        ctx
      );
    },

    /**
     * reassignWaiter({ tableId, orderId, metadata: { fromWaiter, toWaiter } })
     */
    reassignWaiter: function (ctx) {
      return logAction(
        ACTIONS.REASSIGN_WAITER,
        'Waiter Reassigned',
        CATEGORIES.TABLE,
        ctx
      );
    },

    // ── Kitchen ───────────────────────────────────────────────────────────

    /**
     * printKot({ tableId, orderId, kotId, metadata: { items } })
     */
    printKot: function (ctx) {
      return logAction(
        ACTIONS.PRINT_KOT,
        'KOT Printed',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    /**
     * cancelOrder({ tableId, orderId, metadata: { reason } })
     */
    cancelOrder: function (ctx) {
      return logAction(
        ACTIONS.ORDER_CANCELLED,
        'Order Cancelled',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    /**
     * kitchenPreparing({ tableId, orderId, metadata: { station } })
     */
    kitchenPreparing: function (ctx) {
      return logAction(
        ACTIONS.KITCHEN_PREPARING,
        'Kitchen Started Preparing',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    /**
     * kitchenReady({ tableId, orderId, metadata: { station } })
     */
    kitchenReady: function (ctx) {
      return logAction(
        ACTIONS.KITCHEN_READY,
        'Order Ready for Service',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    // ── Management ────────────────────────────────────────────────────────

    /**
     * settingsChanged({ metadata: { key, oldValue, newValue } })
     */
    settingsChanged: function (ctx) {
      return logAction(
        ACTIONS.SETTINGS_CHANGED,
        'Settings Changed',
        CATEGORIES.MANAGEMENT,
        ctx
      );
    },

    /**
     * staffUpdated({ metadata: { staffId, staffName, change } })
     */
    staffUpdated: function (ctx) {
      return logAction(
        ACTIONS.STAFF_UPDATED,
        'Staff Record Updated',
        CATEGORIES.MANAGEMENT,
        ctx
      );
    },
  };

  // ─── 7F.7.2 — Authentication & Security Logging helpers ─────────────────────
  //
  // These are the canonical entry points for all auth/security events.
  // They call logAction() internally so they inherit all 7F.7.1 behaviour.
  //
  // All auth events carry:
  //   scope     — from runtime context (platform or restaurant)
  //   eventType — 'security' for violation/suspicious; 'action' for normal auth
  //   severity  — 'info' for login/logout; 'warn' for failed/expired; 'critical' for violations
  //
  // Usage:
  //   ActivityLogger.Auth.logLogin({ userId:'u1', roleId:'cashier', metadata:{deviceId:'d1'} })
  //   ActivityLogger.Auth.logPermissionViolation({ metadata:{requiredPermission:'settlement'} })

  var Auth = {
    /**
     * logLogin(ctx)
     * Record a successful login event.
     * ctx: { userId, roleId, restaurantId, sessionId, deviceId, metadata }
     */
    logLogin: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.LOGIN,
        'User Logged In',
        CATEGORIES.AUTH,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.ACTION,
          severity : SEVERITY.INFO,
          module   : 'auth',
          userId   : c.userId   || c.operatorId,
          roleId   : c.roleId   || c.role,
        })
      );
    },

    /**
     * logLogout(ctx)
     * ctx: { userId, roleId, restaurantId, sessionId, metadata: { reason } }
     */
    logLogout: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.LOGOUT,
        'User Logged Out',
        CATEGORIES.AUTH,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.ACTION,
          severity : SEVERITY.INFO,
          module   : 'auth',
        })
      );
    },

    /**
     * logFailedLogin(ctx)
     * ctx: { userId, metadata: { reason } }
     */
    logFailedLogin: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.LOGIN_FAILED,
        'Login Attempt Failed',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.WARN,
          module   : 'auth',
        })
      );
    },

    /**
     * logSessionExpired(ctx)
     * ctx: { userId, roleId, sessionId, metadata: { reason } }
     */
    logSessionExpired: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.SESSION_EXPIRED,
        'Session Expired',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.WARN,
          module   : 'auth',
        })
      );
    },

    /**
     * logForcedLogout(ctx)
     * ctx: { userId, roleId, metadata: { reason, initiatedBy } }
     */
    logForcedLogout: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.FORCED_LOGOUT,
        'Forced Logout',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.CRITICAL,
          module   : 'auth',
        })
      );
    },

    /**
     * logPermissionViolation(ctx)
     * ctx: { userId, roleId, metadata: { requiredPermission, attemptedAction, page } }
     */
    logPermissionViolation: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.PERMISSION_VIOLATION,
        'Permission Violation',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.CRITICAL,
          module   : 'auth',
        })
      );
    },

    /**
     * logSuspiciousActivity(ctx)
     * ctx: { userId, metadata: { description, signals } }
     */
    logSuspiciousActivity: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.SUSPICIOUS_ACTIVITY,
        'Suspicious Activity Detected',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.CRITICAL,
          module   : 'auth',
        })
      );
    },
  };

  // ─── 7F.7.4 — Operational Event Logging helpers ───────────────────────────
  //
  // Tracks runtime infrastructure events (reconnect, failures, sync, offline).
  // These feed the operational monitoring dashboard and runtime diagnostics.
  //
  // Usage:
  //   ActivityLogger.Operational.logReconnect({ metadata: { attempt: 3, latencyMs: 450 } })
  //   ActivityLogger.Operational.logPrintFailure({ metadata: { printerName:'KOT', error:'Timeout' } })

  var Operational = {
    /**
     * logReconnect(ctx)
     * ctx: { metadata: { attempt, latencyMs, socketId } }
     */
    logReconnect: function (ctx) {
      return logAction(
        ACTIONS.REALTIME_RECONNECT,
        'Realtime Connection Restored',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.INFO,
          module   : 'runtime',
        })
      );
    },

    /**
     * logQueueOverflow(ctx)
     * ctx: { metadata: { queueSize, threshold } }
     */
    logQueueOverflow: function (ctx) {
      return logAction(
        ACTIONS.QUEUE_OVERFLOW,
        'Queue Overflow Detected',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.WARN,
          module   : 'runtime',
        })
      );
    },

    /**
     * logSyncRecovery(ctx)
     * ctx: { metadata: { recoveredOrders, durationMs } }
     */
    logSyncRecovery: function (ctx) {
      return logAction(
        ACTIONS.SYNC_RECOVERY,
        'Sync Recovery Completed',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.INFO,
          module   : 'runtime',
        })
      );
    },

    /**
     * logRuntimeFailure(ctx)
     * ctx: { metadata: { error, module, recoverable } }
     */
    logRuntimeFailure: function (ctx) {
      return logAction(
        ACTIONS.RUNTIME_FAILURE,
        'Runtime Failure',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.WARN,
          module   : 'runtime',
        })
      );
    },

    /**
     * logPrintFailure(ctx)
     * ctx: { metadata: { printerName, jobType, error } }
     */
    logPrintFailure: function (ctx) {
      return logAction(
        ACTIONS.PRINT_FAILURE,
        'Print Job Failed',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.WARN,
          module   : 'runtime',
        })
      );
    },

    /**
     * logOfflineRestore(ctx)
     * ctx: { metadata: { offlineDurationMs, pendingActions } }
     */
    logOfflineRestore: function (ctx) {
      return logAction(
        ACTIONS.OFFLINE_RESTORE,
        'Offline Mode Restored',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.INFO,
          module   : 'runtime',
        })
      );
    },
  };

  // ─── 7F.7.5 — Platform / Superadmin Logging helpers ──────────────────────
  //
  // Platform logs are ALWAYS stored in the isolated STORAGE_KEY_PLATFORM key.
  // They are never mixed with restaurant logs.
  // The scope is forced to 'platform' regardless of current runtime scope.
  //
  // IMPORTANT: Only call these from superadmin/platform-scope modules.
  //
  // Usage:
  //   ActivityLogger.Platform.logRestaurantCreated({ metadata: { restaurantId: 'r1', name: 'Spice Garden' } })
  //   ActivityLogger.Platform.logSubscriptionChanged({ metadata: { restaurantId: 'r1', plan: 'pro' } })

  var Platform = {
    /**
     * logRestaurantCreated(ctx)
     * ctx: { metadata: { restaurantId, restaurantName, plan } }
     */
    logRestaurantCreated: function (ctx) {
      return logAction(
        ACTIONS.RESTAURANT_CREATED,
        'Restaurant Created',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },

    /**
     * logSubscriptionChanged(ctx)
     * ctx: { metadata: { restaurantId, fromPlan, toPlan, expiryDate } }
     */
    logSubscriptionChanged: function (ctx) {
      return logAction(
        ACTIONS.SUBSCRIPTION_CHANGED,
        'Subscription Changed',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },

    /**
     * logSupportAction(ctx)
     * ctx: { metadata: { targetRestaurantId, actionDescription, adminUserId } }
     */
    logSupportAction: function (ctx) {
      return logAction(
        ACTIONS.SUPPORT_ACTION,
        'Support Action Performed',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },

    /**
     * logAdminAction(ctx)
     * Generic platform admin action.
     * ctx: { metadata: { description, targetId } }
     */
    logAdminAction: function (ctx) {
      return logAction(
        ACTIONS.PLATFORM_ADMIN_ACTION,
        'Platform Admin Action',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },
  };

  // ─── 7F.7.6 — Realtime Activity Feed ─────────────────────────────────────
  //
  // Lightweight pub/sub feed that notifies subscribers on every new log entry.
  // Designed for live operational dashboards, security monitoring, and the
  // future Intelligence Module.
  //
  // Feed does NOT store entries itself — all data lives in _logs / _platformLogs.
  // Subscribers receive entries by reference (read-only intent).
  //
  // Usage:
  //   const unsub = ActivityLogger.Feed.subscribe(entry => {
  //     console.log('New activity:', entry.summary);
  //   });
  //   unsub(); // remove listener
  //
  //   ActivityLogger.Feed.latest(10)  → 10 most-recent entries across all scopes
  //   ActivityLogger.Feed.latestRestaurant(10)
  //   ActivityLogger.Feed.latestPlatform(10)

  function _notifyFeed(entry) {
    // 7F.7.8 — copy array reference before iterating to avoid mutation issues
    var subs = _feedSubscribers.slice();
    for (var i = 0; i < subs.length; i++) {
      try { subs[i](entry); } catch (_) { /* never crash on subscriber error */ }
    }
  }

  var Feed = {
    /**
     * subscribe(fn) → unsubscribe function
     * fn receives each new log entry as it is written.
     * Returns a cleanup function — always call it when your component unmounts.
     *
     * @param {Function} fn
     * @returns {Function} unsubscribe
     */
    subscribe: function (fn) {
      if (typeof fn !== 'function') return function () {};
      _feedSubscribers.push(fn);
      return function () {
        var idx = _feedSubscribers.indexOf(fn);
        if (idx !== -1) _feedSubscribers.splice(idx, 1);
      };
    },

    /**
     * latest(n, scope)
     * Returns the n most-recent log entries across all scopes (default).
     * @param {number} [n=20]
     * @param {string} [scope='all']  'restaurant' | 'platform' | 'all'
     * @returns {object[]}
     */
    latest: function (n, scope) {
      return getLogs({ limit: n || 20, scope: scope || 'all' });
    },

    latestRestaurant: function (n) {
      return getLogs({ limit: n || 20, scope: 'restaurant' });
    },

    latestPlatform: function (n) {
      return getLogs({ limit: n || 20, scope: 'platform' });
    },

    /** Number of active subscribers (for diagnostics). */
    subscriberCount: function () {
      return _feedSubscribers.length;
    },
  };

  // ─── Cross-tab: listen for logs from other tabs ───────────────────────────
  //
  // When the BroadcastSync layer re-emits ACTIVITY_LOGGED, we append the
  // entry from the other tab into our local in-memory array so a live audit
  // view refreshes instantly across all open panels.
  //
  // We do NOT re-persist these inbound entries — the originating tab already
  // wrote to localStorage. Reading back via getLogs() will pick them up on
  // the next load. This avoids duplicate storage writes.

  if (typeof eventBus !== 'undefined') {
    eventBus.on('ACTIVITY_LOGGED', function (entry) {
      if (!entry || !entry.activityId) return;

      // 7F.7.8 — Avoid duplicates if we are the originating tab
      var targetArr = (entry.scope === 'platform') ? _platformLogs : _logs;
      var exists = targetArr.some(function (e) {
        return e.activityId === entry.activityId || e.id === entry.activityId;
      });
      if (exists) return;

      targetArr.push(entry);
      _notifyFeed(entry);
      _log('Cross-tab log received: ' + (entry.summary || entry.action));
    });
  }

  // ─── Listen for cross-tab localStorage updates ────────────────────────────
  window.addEventListener('storage', function (e) {
    if (e.key === STORAGE_KEY) {
      if (!e.newValue) { _logs = []; _loaded = true; return; }
      try {
        var parsed = JSON.parse(e.newValue);
        if (Array.isArray(parsed)) {
          _logs   = parsed;
          _loaded = true;
          _log('Storage event: reloaded ' + _logs.length + ' restaurant logs from another tab.');
        }
      } catch (err) { _warn('Failed to parse cross-tab log update:', err); }
    }
    if (e.key === STORAGE_KEY_PLATFORM) {
      if (!e.newValue) { _platformLogs = []; _platformLoaded = true; return; }
      try {
        var parsed2 = JSON.parse(e.newValue);
        if (Array.isArray(parsed2)) {
          _platformLogs   = parsed2;
          _platformLoaded = true;
          _log('Storage event: reloaded ' + _platformLogs.length + ' platform logs from another tab.');
        }
      } catch (err) { _warn('Failed to parse cross-tab platform log update:', err); }
    }
  });

  // ─── BroadcastSync registration (unchanged from 7F.3.7) ──────────────────
  if (typeof eventBus !== 'undefined' && typeof BroadcastSync !== 'undefined') {
    eventBus.on('ACTIVITY_LOGGED', function (entry) {
      // BroadcastSync's own bridge handles forwarding to other tabs.
    });
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  var ActivityLogger = {
    // ── Constants ────────────────────────────────────────────────────────
    ACTIONS    : ACTIONS,
    CATEGORIES : CATEGORIES,
    SEVERITY   : SEVERITY,        // 7F.7.1
    EVENT_TYPES: EVENT_TYPES,     // 7F.7.1

    // ── Core API ─────────────────────────────────────────────────────────
    logAction  : logAction,
    getLogs    : getLogs,
    filterLogs : getLogs,         // alias
    clearLogs  : clearLogs,
    count      : count,

    // ── Pre-built action helpers (7F.3.7 — unchanged) ────────────────────
    Actions    : Actions,

    // ── 7F.7 helper groups ────────────────────────────────────────────────
    Auth       : Auth,            // 7F.7.2
    Operational: Operational,     // 7F.7.4
    Platform   : Platform,        // 7F.7.5
    Feed       : Feed,            // 7F.7.6

    // Internal — exposed for testing / debug
    _buildSummary      : _buildSummary,
    _getRuntimeContext : _getRuntimeContext,
  };

  global.ActivityLogger = ActivityLogger;

  // ─── Auto-load from storage on script execution ───────────────────────────
  _load();

  _log(
    '✅ Phase 7F.7 — Enterprise Activity Logger loaded.\n' +
    '  Storage key (restaurant): ' + STORAGE_KEY + '\n' +
    '  Storage key (platform):   ' + STORAGE_KEY_PLATFORM + '\n' +
    '  Max restaurant logs: ' + MAX_LOGS + '\n' +
    '  Max platform logs:   ' + MAX_LOGS_PLATFORM + '\n' +
    '  Existing restaurant logs: ' + _logs.length + '\n' +
    '  Actions defined:  ' + Object.keys(ACTIONS).length + '\n' +
    '  Categories:       ' + Object.values(CATEGORIES).join(', ') + '\n' +
    '  Event types:      ' + Object.values(EVENT_TYPES).join(', ') + '\n' +
    '  Severity levels:  ' + Object.values(SEVERITY).join(', ')
  );

}(window));

/* ── discount-audit-pipeline.js ── */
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
    }

  function _warn(msg, data) {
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

/* ── discount-runtime.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/discount-runtime.js — TableFlow / NextGenAutomations POS
//  Phase 7F.DISCOUNT.2 — Core Discount Foundation
//
//  7F.DISCOUNT.2.1 — Global Enable Toggle
//  7F.DISCOUNT.2.4 — Centralized Safety Validation
//  7F.DISCOUNT.2.5 — Centralized Runtime State
//  7F.DISCOUNT.2.7 — Counter Runtime Integration
//  7F.DISCOUNT.2.8 — Stability Pass
//
//  WHAT THIS FILE IS:
//    Single centralized runtime manager for ALL discount operations.
//    Every discount read/write must go through DiscountRuntime.
//    Prevents duplicated state, popup desync, stale discount memory,
//    and multiple calculation paths.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a pricing engine replacement
//    ✗ Not a cart system replacement
//    ✗ Not a settlement flow replacement
//    ✗ Not a permission layer (that is DiscountPermissions)
//
//  LOAD ORDER:
//    1. discount-permissions.js   (DiscountPermissions)
//    2. discount-runtime.js       ← this file
//    3. discount-popup.js         (DiscountPopup)
//    4. counter.js / table.js
//
//  PUBLIC API:
//    DiscountRuntime.isEnabled()                      → boolean
//    DiscountRuntime.setEnabled(flag)                 → void
//    DiscountRuntime.getBillDiscount(tableId)         → { type, value, amount } | null
//    DiscountRuntime.setBillDiscount(tableId, d)      → { ok, error }
//    DiscountRuntime.clearBillDiscount(tableId)       → void
//    DiscountRuntime.getItemDiscount(tableId, itemKey)→ { type, value, amount } | null
//    DiscountRuntime.setItemDiscount(tableId, itemKey, d) → { ok, error }
//    DiscountRuntime.clearItemDiscount(tableId, itemKey) → void
//    DiscountRuntime.validate(opts)                   → { ok, error }
//    DiscountRuntime.computeAmount(type, value, base) → number
//    DiscountRuntime.clearTable(tableId)              → void
//    DiscountRuntime.getState()                       → full runtime snapshot (debug)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Internal state ────────────────────────────────────────────────────────
  //
  // _enabled          — global enable flag (7F.DISCOUNT.2.1)
  // _billDiscounts    — map tableId → { type, value, amount, appliedAt }
  // _itemDiscounts    — map tableId → map itemKey → { type, value, amount, appliedAt }
  //
  // All UI popups and counter.js read/write ONLY through this module.

  var _enabled      = true;   // default: discounts on
  var _billDiscounts  = {};   // { [tableId]: DiscountRecord }
  var _itemDiscounts  = {};   // { [tableId]: { [itemKey]: DiscountRecord } }

  // ─── Logging ──────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[DiscountRuntime] ' + msg, data);
    else                    console.log('[DiscountRuntime] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[DiscountRuntime] ' + msg, data);
    else                    console.warn('[DiscountRuntime] ' + msg);
  }

  // ─── 7F.DISCOUNT.2.1 — Global Enable System ───────────────────────────────
  //
  // Single runtime flag. When disabled:
  //   • all discount buttons hidden (handled by discount-popup.js / counter.js)
  //   • all discount shortcuts blocked
  //   • popup blocked
  //   • runtime validation blocked

  function isEnabled() {
    // Prefer live settings config when available (set by DiscountPermissions.reload)
    var rt = global._DP_RUNTIME_CONFIG;
    if (rt && typeof rt.systemEnabled === 'boolean') {
      return rt.systemEnabled;
    }
    return _enabled;
  }

  function setEnabled(flag) {
    _enabled = !!flag;
    // Sync _DP_RUNTIME_CONFIG if present
    if (global._DP_RUNTIME_CONFIG) {
      global._DP_RUNTIME_CONFIG.systemEnabled = _enabled;
    }
    _log('Global discount enabled:', _enabled);
    _emit('DISCOUNT_ENABLED_CHANGED', { enabled: _enabled });
    _syncVisibility();
  }

  // ─── 7F.DISCOUNT.2.4 — Centralized Safety Validation ─────────────────────
  //
  // Validate BEFORE applying any discount.
  // Prevents: discount > bill total, negative totals, invalid %, NaN, stale cart.
  //
  // @param opts {type, value, base, scope}
  //   type  : 'percent' | 'flat'
  //   value : number
  //   base  : number — cart subtotal (for flat) or 100 (for percent cap)
  //   scope : 'bill' | 'item'
  //
  // @returns { ok: boolean, error: string }

  function validate(opts) {
    var type  = opts.type  || 'percent';
    var value = Number(opts.value);
    var base  = Number(opts.base)  || 0;
    var scope = opts.scope || 'bill';

    // ── 7F.DISCOUNT.2.1 — System gate ──────────────────────────────────────
    if (!isEnabled()) {
      return { ok: false, error: 'Discounts are currently disabled. Enable via Settings → Discount Rules.' };
    }

    // ── Scope gate from settings ────────────────────────────────────────────
    var rt = global._DP_RUNTIME_CONFIG || {};
    if (scope === 'item' && rt.allowItemDiscount === false) {
      return { ok: false, error: 'Item-level discounts are disabled in Settings.' };
    }
    if (scope === 'bill' && rt.allowBillDiscount === false) {
      return { ok: false, error: 'Bill-level discounts are disabled in Settings.' };
    }
    if (type === 'percent' && rt.allowPercent === false) {
      return { ok: false, error: 'Percentage discounts are disabled in Settings.' };
    }
    if (type === 'flat' && rt.allowFlat === false) {
      return { ok: false, error: 'Flat discounts are disabled in Settings.' };
    }

    // ── NaN / negative guard ────────────────────────────────────────────────
    if (isNaN(value) || value < 0) {
      return { ok: false, error: 'Discount value must be a positive number.' };
    }

    // ── Zero is always valid (remove discount) ──────────────────────────────
    if (value === 0) return { ok: true, error: '' };

    // ── Percentage cap ──────────────────────────────────────────────────────
    if (type === 'percent') {
      if (value > 100) {
        return { ok: false, error: 'Percentage discount cannot exceed 100%.' };
      }
    }

    // ── 7F.DISCOUNT.2.4 — Flat cannot exceed base ──────────────────────────
    if (type === 'flat') {
      if (base <= 0) {
        return { ok: false, error: 'Cart is empty. Add items before applying a discount.' };
      }
      if (value > base) {
        return {
          ok   : false,
          error: 'Discount (₹' + value.toLocaleString('en-IN') +
                 ') cannot exceed ' + (scope === 'item' ? 'item price' : 'bill total') +
                 ' (₹' + base.toLocaleString('en-IN') + ').',
        };
      }
    }

    return { ok: true, error: '' };
  }

  // ─── Compute discount amount ───────────────────────────────────────────────
  //
  // Always safe — clamps result to [0, base] and rounds to 2 decimal places.

  function computeAmount(type, value, base) {
    if (isNaN(value) || value <= 0 || isNaN(base) || base <= 0) return 0;
    var amt;
    if (type === 'percent') {
      amt = Math.round(base * (Math.min(value, 100) / 100) * 100) / 100;
    } else {
      amt = Math.round(Math.min(value, base) * 100) / 100;
    }
    return Math.max(0, amt);
  }

  // ─── 7F.DISCOUNT.2.3 — Bill-level Discount ────────────────────────────────

  function getBillDiscount(tableId) {
    if (!tableId) {
      // Takeaway / no-table: use in-memory state
      return _billDiscounts['__takeaway__'] || null;
    }
    return _billDiscounts[tableId] || null;
  }

  /**
   * setBillDiscount(tableId, discount)
   *
   * Validates then writes the bill discount for a table.
   * Also persists to TableSessionManager when available.
   *
   * @param  tableId  — string | null  (null = takeaway)
   * @param  discount — { type, value, subtotal, note? }
   * @returns { ok, error, amount }
   */
  function setBillDiscount(tableId, discount) {
    var key = tableId || '__takeaway__';

    var validation = validate({
      type : discount.type,
      value: discount.value,
      base : discount.subtotal || 0,
      scope: 'bill',
    });
    if (!validation.ok) return { ok: false, error: validation.error };

    var amount = computeAmount(discount.type, discount.value, discount.subtotal || 0);

    var record = {
      type     : discount.type,
      value    : Number(discount.value),
      amount   : amount,
      appliedAt: new Date().toISOString(),
      note     : discount.note || '',
    };

    _billDiscounts[key] = record;

    // Persist to TableSessionManager (authoritative session store)
    if (tableId && typeof TableSessionManager !== 'undefined') {
      TableSessionManager.saveDiscount(tableId, {
        type : discount.type,
        value: discount.value,
        note : discount.note || 'Applied via DiscountRuntime',
      });
    }

    _log('Bill discount set:', key, record);
    _emit('DISCOUNT_BILL_SET', { tableId: key, discount: record });
    return { ok: true, error: '', amount: amount };
  }

  function clearBillDiscount(tableId) {
    var key = tableId || '__takeaway__';
    delete _billDiscounts[key];

    if (tableId && typeof TableSessionManager !== 'undefined') {
      TableSessionManager.removeDiscount(tableId);
    }

    _log('Bill discount cleared:', key);
    _emit('DISCOUNT_BILL_CLEARED', { tableId: key });
  }

  // ─── 7F.DISCOUNT.2.2 — Item-level Discount ────────────────────────────────

  function getItemDiscount(tableId, itemKey) {
    var key = tableId || '__takeaway__';
    return (_itemDiscounts[key] && _itemDiscounts[key][itemKey]) || null;
  }

  /**
   * setItemDiscount(tableId, itemKey, discount)
   *
   * @param  discount — { type, value, basePrice, note? }
   * @returns { ok, error, amount, finalPrice }
   */
  function setItemDiscount(tableId, itemKey, discount) {
    var key = tableId || '__takeaway__';

    var validation = validate({
      type : discount.type,
      value: discount.value,
      base : discount.basePrice || 0,
      scope: 'item',
    });
    if (!validation.ok) return { ok: false, error: validation.error };

    var amount     = computeAmount(discount.type, discount.value, discount.basePrice || 0);
    var finalPrice = Math.max(0, Math.round(((discount.basePrice || 0) - amount) * 100) / 100);

    var record = {
      type      : discount.type,
      value     : Number(discount.value),
      amount    : amount,
      finalPrice: finalPrice,
      appliedAt : new Date().toISOString(),
      note      : discount.note || '',
    };

    if (!_itemDiscounts[key]) _itemDiscounts[key] = {};
    _itemDiscounts[key][itemKey] = record;

    _log('Item discount set:', key, itemKey, record);
    _emit('DISCOUNT_ITEM_SET', { tableId: key, itemKey: itemKey, discount: record });
    return { ok: true, error: '', amount: amount, finalPrice: finalPrice };
  }

  function clearItemDiscount(tableId, itemKey) {
    var key = tableId || '__takeaway__';
    if (_itemDiscounts[key]) {
      delete _itemDiscounts[key][itemKey];
      if (Object.keys(_itemDiscounts[key]).length === 0) {
        delete _itemDiscounts[key];
      }
    }
    _log('Item discount cleared:', key, itemKey);
    _emit('DISCOUNT_ITEM_CLEARED', { tableId: key, itemKey: itemKey });
  }

  function clearTable(tableId) {
    var key = tableId || '__takeaway__';
    delete _billDiscounts[key];
    delete _itemDiscounts[key];
    _log('All discounts cleared for table:', key);
  }

  // ─── Visibility sync (7F.DISCOUNT.2.1) ────────────────────────────────────
  //
  // When system enable toggles, hide/show all discount UI elements globally.

  function _syncVisibility() {
    var enabled = isEnabled();
    var rt      = global._DP_RUNTIME_CONFIG || {};

    // Toolbar discount button
    var toolbarBtn = document.getElementById('toolbar-discount-btn');
    if (toolbarBtn) {
      var hideBill = !enabled || rt.allowBillDiscount === false;
      toolbarBtn.style.display     = hideBill ? 'none' : '';
      toolbarBtn.disabled          = hideBill;
      toolbarBtn.style.pointerEvents = hideBill ? 'none' : '';
    }

    // Item discount buttons (rendered in ticket rows)
    var itemDiscBtns = document.querySelectorAll('.s-item-disc-btn, .s-item-disc-badge, .s-item-disc-remove');
    var hideItem = !enabled || rt.allowItemDiscount === false;
    itemDiscBtns.forEach(function (btn) {
      btn.style.display = hideItem ? 'none' : '';
    });

    _log('Visibility synced. enabled=' + enabled +
         ', billDiscount=' + (rt.allowBillDiscount !== false) +
         ', itemDiscount=' + (rt.allowItemDiscount !== false));
  }

  // ─── Event emission ────────────────────────────────────────────────────────

  function _emit(eventName, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(eventName, payload); } catch (_) {}
    }
    try {
      document.dispatchEvent(new CustomEvent('discountruntime:' + eventName.toLowerCase(), {
        detail: payload,
      }));
    } catch (_) {}
  }

  // ─── Debug snapshot ────────────────────────────────────────────────────────

  function getState() {
    return {
      enabled      : isEnabled(),
      billDiscounts: JSON.parse(JSON.stringify(_billDiscounts)),
      itemDiscounts: JSON.parse(JSON.stringify(_itemDiscounts)),
      runtimeConfig: global._DP_RUNTIME_CONFIG || null,
    };
  }

  // ─── Sync on settings change ───────────────────────────────────────────────
  //
  // 7F.DISCOUNT.2.8 — Stability: re-sync visibility when settings update,
  // role changes, or on storage cross-tab events.

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', function (e) {
      if (e.key === 'tf_restaurant_settings') {
        setTimeout(_syncVisibility, 80); // let DiscountPermissions.reload() run first
      }
    });
    window.addEventListener('tf:role:invalidated', function () {
      setTimeout(_syncVisibility, 80);
    });
    // Also sync after DOM ready (counter.js may build the toolbar after this script loads)
    document.addEventListener('DOMContentLoaded', function () {
      setTimeout(_syncVisibility, 100);

      // 7F.DISCOUNT.8.3 — MutationObserver: re-sync visibility whenever the
      // ticket/cart panel is re-rendered (item discount buttons are dynamically
      // injected). This prevents a race where a newly rendered button is visible
      // before _syncVisibility() fires for a blocked role.
      var ticketPanel = document.getElementById('ticket-items') ||
                        document.getElementById('selected-items') ||
                        document.querySelector('.ticket-list, .s-items');
      if (ticketPanel && typeof MutationObserver !== 'undefined') {
        var _syncDebounceTimer = null;
        var _observer = new MutationObserver(function () {
          if (_syncDebounceTimer) return;
          _syncDebounceTimer = setTimeout(function () {
            _syncDebounceTimer = null;
            _syncVisibility();
          }, 60);
        });
        _observer.observe(ticketPanel, { childList: true, subtree: true });
        _log('7F.8.3 — MutationObserver attached to ticket panel for item discount button sync.');
      }
    });

    // 7F.DISCOUNT.8.7 — Electron minimize/restore: re-sync on tab becoming visible
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        setTimeout(_syncVisibility, 120);
      }
    });

    // eventBus integration: sync when discount rules updated from settings
    if (typeof eventBus !== 'undefined' && typeof eventBus.on === 'function') {
      eventBus.on('DISCOUNT_RULES_UPDATED', function () {
        setTimeout(_syncVisibility, 80);
      });
    }
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.DiscountRuntime = {
    // 7F.DISCOUNT.2.1 — Enable toggle
    isEnabled          : isEnabled,
    setEnabled         : setEnabled,
    // 7F.DISCOUNT.2.4 — Safety validation
    validate           : validate,
    computeAmount      : computeAmount,
    // 7F.DISCOUNT.2.3 — Bill-level
    getBillDiscount    : getBillDiscount,
    setBillDiscount    : setBillDiscount,
    clearBillDiscount  : clearBillDiscount,
    // 7F.DISCOUNT.2.2 — Item-level
    getItemDiscount    : getItemDiscount,
    setItemDiscount    : setItemDiscount,
    clearItemDiscount  : clearItemDiscount,
    // 7F.DISCOUNT.2.5 — State management
    clearTable         : clearTable,
    getState           : getState,
    // Internal sync (callable by popup / counter patches)
    _syncVisibility    : _syncVisibility,
  };

  _log('✅ Phase 7F.DISCOUNT.2 — DiscountRuntime loaded.',
    '| SystemEnabled:', isEnabled(),
    '| DiscountPermissions:', (typeof DiscountPermissions !== 'undefined' ? '✅' : '⚠️ not yet loaded'),
    '| TableSessionManager:', (typeof TableSessionManager !== 'undefined' ? '✅' : '⚠️ not yet loaded')
  );

}(window));

/* ── modifier-popup.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  modifier-popup.js — Counter Modifier Runtime Engine
//  Phase 7G.3.A — Counter Modifier Runtime Migration
//
//  Responsibility:
//    RUNTIME ONLY — modifier selection, pricing, cart integration.
//    Modifier configuration remains in Menu Management (menu.js).
//
//  Depends on:
//    item-schema.js   (ItemSchema.calcModifierTotal, validateModifierSelection)
//    counter.js       (selectedItems, _syncUI, _itemKey, showToast)
//
//  Load order in counter.html:
//    … counter.js → modifier-popup.js (AFTER counter.js)
//
//  Public API:
//    ModifierRuntime.openForItem(item, afterVariantCallback)
//    ModifierRuntime.close()
//    window.confirmModifiers()     ← called by popup confirm button
//    window.closeModifierPopup()   ← called by overlay / close button
//    window.toggleModifier(groupId, modifierId, type)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function () {

  // ── Internal state ─────────────────────────────────────────────────────────
  var _pendingItem        = null;   // item object waiting for modifier selection
  var _pendingVariantMeta = null;   // { variantId, variantName, variantPrice } if post-variant
  var _selections         = {};     // { [groupId]: Set of modifierId strings }
  var _modifierIndex      = {};     // { [modifierId]: modifierObject } — built at open time

  // ── Build or fetch the popup DOM ─────────────────────────────────────────
  function _getOrCreatePopup() {
    var existing = document.getElementById('modifier-popup-overlay');
    if (existing) return existing;

    var overlay = document.createElement('div');
    overlay.id = 'modifier-popup-overlay';
    overlay.className = 'mod-popup-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Item Customization');
    // 7K.2E.5: Bind listener once; stored on element to prevent re-bind
    overlay._overlayClickHandler = function (e) {
      if (e.target === overlay) closeModifierPopup();
    };
    overlay.addEventListener('click', overlay._overlayClickHandler);

    overlay.innerHTML = [
      '<div class="mod-popup" id="modifier-popup">',

        // ── Header ──────────────────────────────────────────────────────
        '<div class="mod-popup-header">',
          '<div class="mod-popup-header-left">',
            '<span class="mod-popup-icon">🎛️</span>',
            '<div>',
              '<div class="mod-popup-title" id="mod-popup-title">Customise</div>',
              '<div class="mod-popup-subtitle" id="mod-popup-subtitle"></div>',
            '</div>',
          '</div>',
          '<button class="mod-popup-close" onclick="closeModifierPopup()" aria-label="Close">✕</button>',
        '</div>',

        // ── Scrollable groups area ───────────────────────────────────────
        '<div class="mod-popup-body" id="mod-popup-body">',
          // rendered dynamically
        '</div>',

        // ── Footer: live price + confirm ─────────────────────────────────
        '<div class="mod-popup-footer">',
          '<div class="mod-popup-price-wrap">',
            '<span class="mod-popup-base-label">Base</span>',
            '<span class="mod-popup-base-val" id="mod-base-price">₹0</span>',
            '<span class="mod-popup-plus" id="mod-plus-wrap" style="display:none">',
              '+ <span id="mod-addon-price">₹0</span>',
            '</span>',
            '<span class="mod-popup-arrow" id="mod-arrow" style="display:none">→</span>',
            '<span class="mod-popup-total" id="mod-total-price">₹0</span>',
          '</div>',
          '<button class="mod-popup-confirm-btn" id="mod-confirm-btn" onclick="confirmModifiers()">',
            '✅ Add to Order',
          '</button>',
        '</div>',

      '</div>',
    ].join('');

    document.body.appendChild(overlay);
    return overlay;
  }

  // ── Open modifier popup for an item ──────────────────────────────────────
  // variantMeta is optional: { variantId, variantName, price }
  function openForItem(item, variantMeta) {
    if (!item) return;

    // Guard: item must actually have modifier groups
    var groups = _resolveGroups(item);
    if (!groups || groups.length === 0) {
      // No modifiers — push straight to cart
      _finalizeToCart(item, variantMeta, []);
      return;
    }

    _pendingItem        = item;
    _pendingVariantMeta = variantMeta || null;
    _selections         = {};
    _modifierIndex      = {};

    // Pre-build modifierIndex for fast lookup
    groups.forEach(function (g) {
      (g.modifiers || []).forEach(function (m) {
        _modifierIndex[m.id] = m;
      });
      // Pre-init selection set
      _selections[g.id] = new Set();
    });

    var overlay   = _getOrCreatePopup();
    var basePrice = variantMeta ? variantMeta.price : (Number(item.price) || 0);

    // ── 7K.2E.3: Pipeline optimization ──────────────────────────────────────
    // Step 1: Update text (cheap, no layout)
    document.getElementById('mod-popup-title').textContent   = item.name;
    document.getElementById('mod-popup-subtitle').textContent =
      variantMeta ? variantMeta.variantName : (item.category || '');

    // Step 2: Inject body HTML before overlay is visible (no visible reflow cost)
    document.getElementById('mod-popup-body').innerHTML = groups.map(function (g) {
      return _renderGroup(g);
    }).join('');

    // Step 3: Seed price display (read-only DOM, no reflow)
    _updatePriceDisplay(basePrice);

    // Step 4: Show overlay in next animation frame — browser has already
    //         computed layout in this frame, so open is instant visually
    requestAnimationFrame(function () {
      overlay.classList.add('open');
    });

    // Step 5: Focus trap — after CSS transition completes (avoid layout read mid-animation)
    setTimeout(function () {
      var firstChip = overlay.querySelector('.mod-chip');
      if (firstChip) firstChip.focus();
    }, 200);
  }

  // ── Resolve modifier groups from item ────────────────────────────────────
  // Groups may be inline objects (from menu.js config) or stubs with id only.
  // This phase: assume inline objects. Future: async lookup by ID.
  function _resolveGroups(item) {
    if (!Array.isArray(item.modifierGroups) || item.modifierGroups.length === 0) return [];
    return item.modifierGroups.filter(function (g) { return g && g.active !== false; });
  }

  // ── Render a single modifier group ───────────────────────────────────────
  function _renderGroup(group) {
    var isSingle   = group.selectionType === 'single';
    var isRequired = group.required;
    var maxSel     = group.maxSelect;

    var headerMeta = '';
    if (isRequired) headerMeta += '<span class="mod-group-badge mod-badge-required">Required</span>';
    if (isSingle)   headerMeta += '<span class="mod-group-badge mod-badge-single">Pick one</span>';
    else if (maxSel) headerMeta += '<span class="mod-group-badge mod-badge-multi">Up to ' + maxSel + '</span>';
    else             headerMeta += '<span class="mod-group-badge mod-badge-multi">Multi-select</span>';

    var modifiers = (group.modifiers || []).filter(function (m) { return m.active !== false; });

    var chips = modifiers.map(function (m) {
      var priceLabel = m.price > 0
        ? '<span class="mod-chip-price">+₹' + m.price + '</span>'
        : (m.price < 0 ? '<span class="mod-chip-price mod-chip-removal">−₹' + Math.abs(m.price) + '</span>' : '');

      // Removal type gets a minus icon
      var icon = m.type === 'removal' ? '➖' :
                 m.type === 'cooking-instruction' ? '🔥' :
                 m.price > 0 ? '➕' : '✓';

      return [
        '<button',
          ' class="mod-chip"',
          ' id="mod-chip-' + group.id + '-' + m.id + '"',
          ' data-group="' + group.id + '"',
          ' data-modifier="' + m.id + '"',
          ' onclick="toggleModifier(\'' + _escJs(group.id) + '\',\'' + _escJs(m.id) + '\',\'' + group.selectionType + '\')"',
          ' aria-pressed="false"',
        '>',
          '<span class="mod-chip-icon">' + icon + '</span>',
          '<span class="mod-chip-name">' + _escHtml(m.name) + '</span>',
          priceLabel,
        '</button>',
      ].join('');
    }).join('');

    return [
      '<div class="mod-group" data-group-id="' + group.id + '">',
        '<div class="mod-group-header">',
          '<span class="mod-group-name">' + _escHtml(group.name) + '</span>',
          '<div class="mod-group-meta">' + headerMeta + '</div>',
        '</div>',
        '<div class="mod-chips-grid">' + chips + '</div>',
      '</div>',
    ].join('');
  }

  // ── Toggle a modifier chip ────────────────────────────────────────────────
  function toggleModifier(groupId, modifierId, selectionType) {
    var set = _selections[groupId];
    if (!set) { _selections[groupId] = set = new Set(); }

    if (selectionType === 'single') {
      // Deselect all in this group, then select new (unless clicking same → deselect)
      var wasSame = set.has(modifierId);
      // Clear all chip states for this group
      set.forEach(function (prevId) {
        _setChipState(groupId, prevId, false);
      });
      set.clear();
      if (!wasSame) {
        set.add(modifierId);
        _setChipState(groupId, modifierId, true);
      }
    } else {
      // Multi-select: check maxSelect
      var group = _pendingItem && Array.isArray(_pendingItem.modifierGroups)
        ? _pendingItem.modifierGroups.find(function (g) { return g.id === groupId; })
        : null;
      var maxSel = group && group.maxSelect ? group.maxSelect : Infinity;

      if (set.has(modifierId)) {
        set.delete(modifierId);
        _setChipState(groupId, modifierId, false);
      } else {
        if (set.size >= maxSel) {
          showToast('⚠️ Max ' + maxSel + ' selection(s) allowed for "' + (group ? group.name : '') + '"', 'warning');
          return;
        }
        set.add(modifierId);
        _setChipState(groupId, modifierId, true);
      }
    }

    // Update live price
    var basePrice = _pendingVariantMeta
      ? _pendingVariantMeta.price
      : (Number(_pendingItem && _pendingItem.price) || 0);
    _updatePriceDisplay(basePrice);
  }

  function _setChipState(groupId, modifierId, selected) {
    var chip = document.getElementById('mod-chip-' + groupId + '-' + modifierId);
    if (!chip) return;
    chip.classList.toggle('mod-chip-selected', selected);
    chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
  }

  // ── Live price update ─────────────────────────────────────────────────────
  function _updatePriceDisplay(basePrice) {
    var addonTotal = _calcCurrentAddonTotal();

    var basePriceEl   = document.getElementById('mod-base-price');
    var addonPriceEl  = document.getElementById('mod-addon-price');
    var plusWrapEl    = document.getElementById('mod-plus-wrap');
    var arrowEl       = document.getElementById('mod-arrow');
    var totalPriceEl  = document.getElementById('mod-total-price');

    if (basePriceEl)  basePriceEl.textContent  = '₹' + basePrice;
    if (addonTotal !== 0) {
      if (addonPriceEl) addonPriceEl.textContent = '₹' + Math.abs(addonTotal);
      if (plusWrapEl)   plusWrapEl.style.display  = '';
      if (arrowEl)      arrowEl.style.display      = '';
    } else {
      if (plusWrapEl)  plusWrapEl.style.display  = 'none';
      if (arrowEl)     arrowEl.style.display      = 'none';
    }
    if (totalPriceEl) totalPriceEl.textContent = '₹' + (basePrice + addonTotal);
  }

  function _calcCurrentAddonTotal() {
    var total = 0;
    Object.keys(_selections).forEach(function (groupId) {
      _selections[groupId].forEach(function (modId) {
        var mod = _modifierIndex[modId];
        if (mod) total += parseFloat(mod.price) || 0;
      });
    });
    return total;
  }

  // ── Confirm: validate, build cart entry, push ────────────────────────────
  function confirmModifiers() {
    if (!_pendingItem) return;

    // Validate required groups
    var groups = _resolveGroups(_pendingItem);
    for (var i = 0; i < groups.length; i++) {
      var g   = groups[i];
      var sel = Array.from(_selections[g.id] || new Set()).map(function (id) {
        return _modifierIndex[id] || { id: id, price: 0 };
      });
      var result = (typeof ItemSchema !== 'undefined')
        ? ItemSchema.validateModifierSelection(g, sel)
        : { valid: true };
      if (!result.valid) {
        showToast('⚠️ ' + result.error, 'warning');
        // Highlight the failing group
        var groupEl = document.querySelector('[data-group-id="' + g.id + '"]');
        if (groupEl) {
          groupEl.classList.add('mod-group-error');
          setTimeout(function () { groupEl.classList.remove('mod-group-error'); }, 1800);
        }
        return;
      }
    }

    // Build flat modifier list
    var modifierList = [];
    Object.keys(_selections).forEach(function (groupId) {
      _selections[groupId].forEach(function (modId) {
        var mod = _modifierIndex[modId];
        if (mod) {
          modifierList.push({
            id:    mod.id,
            name:  mod.name,
            price: parseFloat(mod.price) || 0,
            type:  mod.type || 'addon',
          });
        }
      });
    });

    var item        = _pendingItem;
    var variantMeta = _pendingVariantMeta;

    // Close popup first (clean state before cart mutation)
    close();

    _finalizeToCart(item, variantMeta, modifierList);
  }

  // ── Push final item (with modifiers) into selectedItems ──────────────────
  function _finalizeToCart(item, variantMeta, modifierList) {
    var addonTotal = (modifierList || []).reduce(function (s, m) { return s + (m.price || 0); }, 0);
    var basePrice  = variantMeta ? Number(variantMeta.price) : (Number(item.price) || 0);
    var totalPrice = basePrice + addonTotal;

    // Build a unique key that encodes variant + modifiers
    // so the same item with different modifiers gets separate cart rows
    var modKey = modifierList.length > 0
      ? '||mods:' + modifierList.map(function (m) { return m.id; }).sort().join(',')
      : '';

    var sizePart = variantMeta ? variantMeta.variantName : (item.size || null);
    var key = (typeof _itemKey === 'function')
      ? _itemKey(item.name, (sizePart || '') + modKey)
      : item.name + (sizePart ? '||' + sizePart : '') + modKey;

    // Find existing cart row with exact same key
    var existing = window.selectedItems && window.selectedItems.find(function (ci) { return ci.key === key; });
    if (existing) {
      existing.qty++;
    } else {
      var cartItem = {
        key:         key,
        name:        item.name,
        price:       totalPrice,
        basePrice:   basePrice,
        finalPrice:  totalPrice,
        qty:         1,
        size:        sizePart || null,
        discount:    null,
        // ── 7G.2 variant fields ──
        variantId:   variantMeta ? variantMeta.variantId   : null,
        variantName: variantMeta ? variantMeta.variantName : null,
        // ── 7G.3.A modifier fields ──
        modifiers:   modifierList || [],
      };
      if (window.selectedItems) {
        window.selectedItems.push(cartItem);
      }
    }

    if (typeof _syncUI === 'function') _syncUI();
  }

  // ── Close popup ───────────────────────────────────────────────────────────
  function close() {
    var overlay = document.getElementById('modifier-popup-overlay');
    if (overlay) {
      // 7K.2E.8: Remove class inside rAF so browser can schedule repaint cleanly
      requestAnimationFrame(function () {
        overlay.classList.remove('open');
      });
    }
    // Clear state immediately — safe because cart logic already captured locals
    _pendingItem        = null;
    _pendingVariantMeta = null;
    _selections         = {};
    _modifierIndex      = {};
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  function _escHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function _escJs(str) {
    return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  // ── Public API ────────────────────────────────────────────────────────────
  window.ModifierRuntime = {
    openForItem: openForItem,
    close:       close,
  };

  window.toggleModifier      = toggleModifier;
  window.confirmModifiers    = confirmModifiers;
  window.closeModifierPopup  = close;

  // ══════════════════════════════════════════════════════════════════════════
  //  HOOK INTO counterAddItem — intercept BEFORE variant or cart push
  //  Patches counter.js's counterAddItem to check for modifiers first.
  //
  //  Flow:
  //    counterAddItem(item)
  //      ↓ has variants?    → _openVariantSelector(item, variants)
  //                              → confirmVariant() → ModifierRuntime.openForItem(item, variantMeta)
  //      ↓ has modifiers?   → ModifierRuntime.openForItem(item, null)
  //      ↓ plain item       → _pushToCart(item.name, item.price)
  // ══════════════════════════════════════════════════════════════════════════

  // Patch counterAddItem (defined in counter.js) to route modifier-enabled items
  var _origCounterAddItem = window.counterAddItem;
  if (typeof _origCounterAddItem === 'function') {
    window.counterAddItem = function (item) {
      // Check variants first (7G.2 flow)
      var hasVariants = Array.isArray(item.variants) && item.variants.some(function (v) { return v.active !== false; });
      if (hasVariants) {
        // Let original handle variant selector; confirmVariant will then call ModifierRuntime
        _origCounterAddItem(item);
        return;
      }

      // Check modifiers (7G.3.A flow)
      var hasModifiers = Array.isArray(item.modifierGroups) && item.modifierGroups.some(function (g) {
        return g && g.active !== false && Array.isArray(g.modifiers) && g.modifiers.length > 0;
      });
      if (hasModifiers) {
        ModifierRuntime.openForItem(item, null);
        return;
      }

      // Plain item — original flow
      _origCounterAddItem(item);
    };
  }

  // Patch confirmVariant (defined in counter.js) so that after variant selection,
  // we check if the item also has modifiers before pushing to cart.
  var _origConfirmVariant = window.confirmVariant;
  if (typeof _origConfirmVariant === 'function') {
    window.confirmVariant = function (variantId, variantName, variantPrice) {
      var item = window._variantPending; // peek before original clears it
      if (!item) { _origConfirmVariant(variantId, variantName, variantPrice); return; }

      var hasModifiers = Array.isArray(item.modifierGroups) && item.modifierGroups.some(function (g) {
        return g && g.active !== false && Array.isArray(g.modifiers) && g.modifiers.length > 0;
      });

      if (hasModifiers) {
        // Close variant selector first, then open modifier popup
        if (typeof closeVariantSelector === 'function') closeVariantSelector();
        window._variantPending = null; // clear before modifier popup takes over
        ModifierRuntime.openForItem(item, {
          variantId:    variantId,
          variantName:  variantName,
          price:        Number(variantPrice) || 0,
        });
        return;
      }

      // No modifiers — original confirm flow
      _origConfirmVariant(variantId, variantName, variantPrice);
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KOT MODIFIER PATCH
  //  Patches the items string and orderItems array in placeOrder()
  //  by augmenting _renderSummary / order item building with modifier data.
  //
  //  The patching strategy: expose a helper that counter.js can call when
  //  building orderItems, and monkey-patch the display name builder.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * buildKOTItemName(cartItem) → string
   * Returns display name for KOT: "Paneer Pizza (Medium)"
   * Extended with modifier lines handled separately in _buildKOTModifierLines.
   */
  window.buildKOTItemName = function (cartItem) {
    var variantSuffix = cartItem.variantName
      ? ' (' + cartItem.variantName + ')'
      : (cartItem.size ? ' (' + cartItem.size.charAt(0).toUpperCase() + cartItem.size.slice(1) + ')' : '');
    return cartItem.name + variantSuffix;
  };

  /**
   * buildKOTModifierLines(cartItem) → string[]
   * Returns lines like "+ Extra Cheese", "- Onion" for KOT output.
   */
  window.buildKOTModifierLines = function (cartItem) {
    if (!Array.isArray(cartItem.modifiers) || cartItem.modifiers.length === 0) return [];
    return cartItem.modifiers.map(function (m) {
      var prefix = m.type === 'removal' ? '- ' : '+ ';
      return prefix + m.name;
    });
  };

  /**
   * buildOrderItemPayload(cartItem) → object
   * Builds the orderItems entry with 7G.3 cart structure for API/KOT/Bill.
   *
   * Cart structure (per spec):
   *   { itemId, itemName, variant, modifiers:[{id,name,price}], totalPrice }
   */
  window.buildOrderItemPayload = function (cartItem) {
    var modifiers  = cartItem.modifiers || [];
    var addonTotal = modifiers.reduce(function (s, m) { return s + (m.price || 0); }, 0);
    var baseUnit   = cartItem.basePrice || cartItem.price || 0;
    var totalUnit  = baseUnit + addonTotal;

    return {
      itemId:    cartItem.itemId   || null,
      itemName:  window.buildKOTItemName(cartItem),
      name:      window.buildKOTItemName(cartItem),   // legacy compat
      quantity:  cartItem.qty,
      unit_price: totalUnit,
      price:      totalUnit * cartItem.qty,
      // ── 7G.2 variant ──
      variantId:   cartItem.variantId   || null,
      variantName: cartItem.variantName || null,
      // ── 7G.3.A modifier ──
      modifiers:   modifiers,
      modifierTotal: addonTotal,
      totalPrice:  totalUnit * cartItem.qty,
    };
  };

  
})();

/* ── table-draft-sync.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/table-draft-sync.js — Phase 53.2: Dine-In Draft Persistence
//  NextGenAutomations POS
//
//  PURPOSE:
//    Bridges dine-in table sessions from localStorage-only to MongoDB-backed
//    so all devices see the same live session state.
//
//  ARCHITECTURE:
//    TableSessionManager (localStorage) ──► table-draft-sync.js ──► MongoDB
//                                              ▲                        │
//                                              │    (Device B loads)    ▼
//                                         counter.js ◄── loadDraftFromServer()
//
//  AUTHORITY MODEL:
//    MongoDB DraftSession is the single source of truth for dine-in.
//    localStorage is a write-through cache only.
//    Takeaway: UNCHANGED — localStorage only, no MongoDB draft.
//
//  LOAD ORDER (must load after table-session-manager.js):
//    1. eventbus.js
//    2. auth.js
//    3. api.js          (provides tfPost, tfGet, tfPatch, tfDelete, tfApiBase)
//    4. session-manager.js
//    5. table-session-manager.js
//    6. table-draft-sync.js   ← THIS FILE
//    7. counter.js / table.js
//
//  PUBLIC API  (window.TableDraftSync):
//    TableDraftSync.pushDraft(tableId, session)  → void  (debounced, 400ms)
//    TableDraftSync.loadDraft(tableId)           → Promise<session|null>
//    TableDraftSync.deleteDraft(tableId)         → void  (fire-and-forget)
//    TableDraftSync.isEnabled()                  → boolean
//    TableDraftSync.setEnabled(bool)             → void
//
//  EVENTS OBSERVED (from TableSessionManager via EventBus):
//    TABLE_CART_UPDATED       — item added/removed/qty changed
//    TABLE_STATUS_CHANGED     — status transitions (running→kot_sent etc.)
//    TABLE_SESSION_OPENED     — first item added, session created
//    TABLE_SESSION_CLOSED     — session destroyed (close/clear/paid)
//    TABLE_COVERS_UPDATED     — cover count changed
//
//  DOES NOT TOUCH:
//    ✗ Takeaway orders (no tableId or tableId === 'Takeaway')
//    ✗ Billing calculations
//    ✗ Settlement / invoice logic
//    ✗ KOT printing
//    ✗ Roles & permissions
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-init ─────────────────────────────────────────────
  if (global.TableDraftSync) {
        return;
  }

  // ── Config ──────────────────────────────────────────────────────────────────
  var PUSH_DEBOUNCE_MS = 400;   // debounce window for cart mutations
  var API_PATH         = '/api/dine-in-draft';
  var ENABLED          = true;  // master toggle — set false to disable sync

  // ── Internal state ──────────────────────────────────────────────────────────
  var _debounceTimers = {};   // { tableId: timeoutId }
  var _inFlight       = {};   // { tableId: boolean }  — prevent race conditions

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function _isDineIn(tableId) {
    // Takeaway indicators: no tableId, empty string, or literal 'Takeaway'
    return !!(tableId && tableId !== 'Takeaway' && tableId !== '');
  }

  function _apiBase() {
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000'
      : global.location.origin;
  }

  function _token() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
  }

  function _headers() {
    return {
      'Content-Type':  'application/json',
      'Authorization': 'Bearer ' + _token(),
    };
  }

  // ── Push draft to MongoDB (debounced per table) ─────────────────────────────

  /**
   * Immediately pushes the session snapshot to MongoDB.
   * Called after the debounce timer fires or forced (e.g. on status change).
   *
   * @param {string} tableId
   * @param {Object} session — full TableSessionManager session object
   */
  function _pushNow(tableId, session) {
    if (!ENABLED || !_isDineIn(tableId)) return;
    if (!session || !session.tableId) return;

    // Prevent concurrent requests for the same table
    if (_inFlight[tableId]) {
      // Reschedule after a short delay so this write isn't lost
      clearTimeout(_debounceTimers[tableId]);
      _debounceTimers[tableId] = setTimeout(function () {
        _pushNow(tableId, session);
      }, 300);
      return;
    }

    _inFlight[tableId] = true;

    // Build the draft payload — include everything a Device B needs to
    // fully reconstruct the session without touching billing logic.
    var payload = {
      tableId:       session.tableId,
      sessionId:     session.sessionId || '',
      status:        session.status || 'available',
      startedAt:     session.startedAt || null,
      updatedAt:     session.updatedAt || Date.now(),
      cart:          Array.isArray(session.cart) ? session.cart : [],
      meta:          session.meta || {},
      subtotal:      session.subtotal || 0,
      gst:           session.gst || 0,
      amount:        session.amount || 0,
      finalTotal:    session.finalTotal || session.amount || 0,
      covers:        session.covers || 0,
      waiter:        session.waiter || '',
      pricing:       session.pricing || null,
      billPrinted:   session.billPrinted || false,
      billNumber:    session.billNumber || '',
      orderId:       session.orderId || '',
      paymentStatus: session.paymentStatus || 'unpaid',
      kitchen:       session.kitchen || null,
    };

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    fetch(url, {
      method:  'PUT',
      headers: _headers(),
      body:    JSON.stringify(payload),
    })
    .then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
                  });
      }
          })
    .catch(function (err) {
          })
    .finally(function () {
      _inFlight[tableId] = false;
    });
  }

  /**
   * Debounced push — coalesces rapid cart mutations into a single API call.
   * Status transitions (kot_sent, printed, etc.) bypass debounce for immediacy.
   *
   * @param {string}  tableId
   * @param {Object}  session
   * @param {boolean} [immediate=false]  — skip debounce for status changes
   */
  function pushDraft(tableId, session, immediate) {
    if (!ENABLED || !_isDineIn(tableId)) return;
    if (!session) {
      // Try to read from TableSessionManager if no session provided
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        session = global.TableSessionManager.get(tableId);
      }
    }
    if (!session) return;

    clearTimeout(_debounceTimers[tableId]);

    if (immediate) {
      _pushNow(tableId, session);
    } else {
      _debounceTimers[tableId] = setTimeout(function () {
        // Re-read latest session at fire time so we get the most up-to-date cart
        var latestSession = session;
        if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
          latestSession = global.TableSessionManager.get(tableId) || session;
        }
        _pushNow(tableId, latestSession);
      }, PUSH_DEBOUNCE_MS);
    }
  }

  // ── Load draft from MongoDB ──────────────────────────────────────────────────

  /**
   * Fetch a draft session from MongoDB for the given table.
   * Returns a Promise that resolves to the session object or null.
   *
   * Used by counter.js on load: if the local localStorage session is empty,
   * this fetches any existing session from another device.
   *
   * @param {string} tableId
   * @returns {Promise<Object|null>}
   */
  function loadDraft(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return Promise.resolve(null);

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    return fetch(url, {
      method:  'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (res.status === 404) return null;  // no draft — table was available
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      if (!data || !data.draft) return null;
            return data.draft;
    })
    .catch(function (err) {
            return null;
    });
  }

  // ── Delete draft from MongoDB ────────────────────────────────────────────────

  /**
   * Delete the MongoDB draft for a table (called when session is closed/paid).
   * Fire-and-forget — errors are logged but never surfaced to UI.
   *
   * @param {string} tableId
   */
  function deleteDraft(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return;

    // Cancel any pending push for this table
    clearTimeout(_debounceTimers[tableId]);
    delete _debounceTimers[tableId];
    delete _inFlight[tableId];

    // Phase 53.2 FIX: also wipe localStorage so startupPush cannot
    // re-push the draft back to MongoDB after a manual/programmatic delete.
    try {
      var lsKey = 'tf_table_session:' + tableId;
      localStorage.removeItem(lsKey);
          } catch (_e) {}

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    fetch(url, {
      method:  'DELETE',
      headers: _headers(),
    })
    .then(function (res) {
      if (res.ok || res.status === 404) {
              } else {
              }
    })
    .catch(function (err) {
          });
  }

  // ── EventBus listener hooks ──────────────────────────────────────────────────
  // These hooks observe TableSessionManager events and sync to MongoDB.
  // All hooks are dine-in only — takeaway events are silently ignored.

  function _attachEventListeners() {
    // Helper to attach to either EventBus or eventBus (both conventions used)
    var bus = global.EventBus || global.eventBus;
    if (!bus || typeof bus.on !== 'function') {
      // EventBus not yet loaded — retry shortly
      setTimeout(_attachEventListeners, 200);
      return;
    }

    // ── Cart mutations (debounced push) ──────────────────────────────────────
    bus.on('TABLE_CART_UPDATED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);  // read latest from TSM, debounced
    });

    // ── Status transitions (immediate push — critical state changes) ─────────
    bus.on('TABLE_STATUS_CHANGED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;

      var closedStatuses = ['paid'];  // 'available' handled by CLOSED event
      if (payload.status === 'available') {
        // Table freed — delete the draft
        deleteDraft(payload.tableId);
        return;
      }
      if (closedStatuses.indexOf(payload.status) !== -1) {
        // Paid — delete draft (order has been persisted via placeOrder)
        deleteDraft(payload.tableId);
        return;
      }
      // All other transitions (running, kot_sent, printed, pending, on_hold)
      // push immediately so Device B sees the new status without delay
      pushDraft(payload.tableId, null, true);
    });

    // ── Session opened (first item added) ─────────────────────────────────────
    bus.on('TABLE_SESSION_OPENED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);
    });

    // ── Session closed (clear table / payment complete) ───────────────────────
    bus.on('TABLE_SESSION_CLOSED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      deleteDraft(payload.tableId);
    });

    // ── Covers updated ────────────────────────────────────────────────────────
    bus.on('TABLE_COVERS_UPDATED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);
    });

    // ── Transfer: source deleted, target pushed ────────────────────────────────
    bus.on('TABLE_TRANSFERRED', function (payload) {
      if (!payload) return;
      if (payload.fromTableId && _isDineIn(payload.fromTableId)) {
        deleteDraft(payload.fromTableId);
      }
      if (payload.toTableId && _isDineIn(payload.toTableId)) {
        pushDraft(payload.toTableId, null, true);
      }
    });

    // ── Discount / charges applied ────────────────────────────────────────────
    bus.on('DISCOUNT_APPLIED',    function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('DISCOUNT_REMOVED',    function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('CHARGE_APPLIED',      function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('CHARGE_REMOVED',      function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('ITEM_DISCOUNT_APPLIED', function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('KITCHEN_STATUS_UPDATED', function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, true); });

    // ── Merge complete — primary table updated, secondaries deleted ───────────
    bus.on('TABLE_MERGED', function (payload) {
      if (!payload) return;
      if (payload.primaryTableId && _isDineIn(payload.primaryTableId)) {
        pushDraft(payload.primaryTableId, null, true);
      }
      if (Array.isArray(payload.mergedTableIds)) {
        payload.mergedTableIds.forEach(function (id) {
          if (_isDineIn(id)) deleteDraft(id);
        });
      }
    });

      }

  // ── Hydrate localStorage from a MongoDB draft ──────────────────────────────

  /**
   * Given a draft object returned from loadDraft(), write it into
   * TableSessionManager (localStorage) so counter.js can restore normally.
   *
   * This is the key Device B path:
   *   loadDraft() → hydrateLocal() → counter.js reads localStorage → UI populated
   *
   * @param {string} tableId
   * @param {Object} draft  — draft object from MongoDB
   * @returns {boolean} true if hydrated, false if skipped
   */
  function hydrateLocal(tableId, draft) {
    if (!draft || !draft.cart) return false;
    if (!global.TableSessionManager || typeof global.TableSessionManager.open !== 'function') {
            return false;
    }

    // Phase 53.2 FIX: prefer whichever copy is newer (server or local).
    // Old logic blindly skipped hydration if ANY local items existed — this
    // caused Device B to show stale "running" status with 0 items because its
    // localStorage had an older/empty session that blocked the server draft.
    var existing = global.TableSessionManager.get(tableId);
    if (existing && existing.cart && existing.cart.length > 0) {
      var localTs  = existing.updatedAt  || 0;
      var serverTs = draft.updatedAt     || 0;
      if (localTs >= serverTs) {
        // Local is current — skip (Device A is active on this same device)
                return false;
      }
      // Server is newer — overwrite stale local data (cross-device restore)
          }

    // Write draft into localStorage via a direct storage write
    // (bypass TableSessionManager.open/saveCart to avoid triggering
    //  push-back events, which would create a feedback loop)
    try {
      var key = 'tf_table_session:' + tableId;
      var toStore = {
        tableId:       draft.tableId       || tableId,
        sessionId:     draft.sessionId     || ('RC' + Date.now().toString(36).toUpperCase()),
        status:        draft.status        || 'running',
        startedAt:     draft.startedAt     || null,
        updatedAt:     draft.updatedAt     || Date.now(),
        cart:          Array.isArray(draft.cart) ? draft.cart : [],
        meta:          draft.meta          || {},
        subtotal:      draft.subtotal      || 0,
        gst:           draft.gst           || 0,
        amount:        draft.amount        || 0,
        finalTotal:    draft.finalTotal    || draft.amount || 0,
        covers:        draft.covers        || 0,
        waiter:        draft.waiter        || '',
        pricing:       draft.pricing       || null,
        billPrinted:   draft.billPrinted   || false,
        billNumber:    draft.billNumber    || '',
        orderId:       draft.orderId       || '',
        paymentStatus: draft.paymentStatus || 'unpaid',
        kitchen:       draft.kitchen       || null,
        _hydratedFromDraft: true,   // flag so counter.js can detect cross-device restore
        _hydratedAt: Date.now(),
      };
      localStorage.setItem(key, JSON.stringify(toStore));
            return true;
    } catch (e) {
            return false;
    }
  }

  /**
   * Full cross-device restore flow:
   *   1. Check if local session exists and has items → if yes, skip (local wins)
   *   2. Fetch draft from MongoDB
   *   3. If found, write to localStorage (hydrateLocal)
   *   4. Return the hydrated session (or null)
   *
   * This is the primary entry point for counter.js on load.
   *
   * @param {string} tableId
   * @returns {Promise<Object|null>} — the draft session, or null if nothing found
   */
  function restoreFromServer(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return Promise.resolve(null);

    return loadDraft(tableId).then(function (draft) {
      if (!draft || !draft.cart || draft.cart.length === 0) return null;

      // Compare updatedAt: if MongoDB draft is newer than local, use it.
      var local = null;
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        local = global.TableSessionManager.get(tableId);
      }
      var localUpdatedAt  = (local && local.updatedAt)  ? local.updatedAt  : 0;
      var serverUpdatedAt = (draft && draft.updatedAt)  ? draft.updatedAt  : 0;

      if (local && local.cart && local.cart.length > 0 && localUpdatedAt >= serverUpdatedAt) {
                return null;
      }

            var ok = hydrateLocal(tableId, draft);
      return ok ? draft : null;
    });
  }

  // ── Live sync (Device B) ──────────────────────────────────────────────────
  // Phase 64.0: SSE-based — replaces 4s polling (POLL_INTERVAL_MS).
  // Connects to /api/counter/events and listens for draft:updated / draft:cleared.
  // On draft:updated: fetches full draft via restoreFromServer() and applies to UI.
  // On draft:cleared: fires local TABLE_SESSION_CLOSED so UI goes to available.
  // EventSource auto-reconnects on network interruption — no manual retry needed.
  // A 60s watchdog forces reconnect if no ping received (proxy/idle timeout guard).

  var _sseEs          = null;   // EventSource instance
  var _sseTableId     = null;   // currently watched table
  var _sseLastPing    = 0;      // last ping timestamp for watchdog
  var _sseWatchdog    = null;   // setInterval for reconnect watchdog

  function _connectDraftSse(tableId) {
    // Close any existing connection first
    if (_sseEs) {
      try { _sseEs.close(); } catch (_) {}
      _sseEs = null;
    }
    if (_sseWatchdog) { clearInterval(_sseWatchdog); _sseWatchdog = null; }

    var token = _token();
    if (!token) {
            return;
    }

    var url = _apiBase() + '/api/counter/events?token=' + encodeURIComponent(token);
    _sseEs = new global.EventSource(url);

    _sseEs.addEventListener('draft:updated', function (e) {
      try {
        var data = JSON.parse(e.data);
        // Only act on events for our currently watched table
        if (!data.tableId || data.tableId !== _sseTableId) return;

        // SSE payload is metadata only — fetch full draft from server
        restoreFromServer(_sseTableId).then(function (draft) {
          if (!draft) return;
          _applyDraftToUI(_sseTableId, draft);
        });
      } catch (err) {
              }
    });

    _sseEs.addEventListener('draft:cleared', function (e) {
      try {
        var data = JSON.parse(e.data);
        if (!data.tableId || data.tableId !== _sseTableId) return;

        // Another device cleared this table — wipe local and notify UI
        try { localStorage.removeItem('tf_table_session:' + _sseTableId); } catch (_e) {}
        var bus = global.EventBus || global.eventBus;
        if (bus && typeof bus.emit === 'function') {
          bus.emit('TABLE_SESSION_CLOSED',  { tableId: _sseTableId, reason: 'remote_clear' });
          bus.emit('TABLE_STATUS_CHANGED',  { tableId: _sseTableId, status: 'available' });
        }
              } catch (err) {
              }
    });

    _sseEs.addEventListener('ping', function () {
      _sseLastPing = Date.now();
    });

    _sseEs.onerror = function () {
      // EventSource will auto-reconnect; log only
          };

    // 60s watchdog: if no ping received, force-reconnect (handles silent proxy drops)
    _sseLastPing = Date.now();
    _sseWatchdog = setInterval(function () {
      if (_sseLastPing && (Date.now() - _sseLastPing) > 60000) {
                if (_sseTableId) _connectDraftSse(_sseTableId);
      }
    }, 30000);

      }

  function startPolling(tableId) {
    stopPolling();
    if (!ENABLED || !_isDineIn(tableId)) return;
    _sseTableId = tableId;
    _connectDraftSse(tableId);
  }

  function stopPolling() {
    if (_sseEs) {
      try { _sseEs.close(); } catch (_) {}
      _sseEs = null;
    }
    if (_sseWatchdog) { clearInterval(_sseWatchdog); _sseWatchdog = null; }
    _sseTableId  = null;
    _sseLastPing = 0;
      }

  function _applyDraftToUI(tableId, draft) {
    try {
      if (typeof selectedItems !== 'undefined' && Array.isArray(draft.cart)) {
        selectedItems = draft.cart.slice();
      }
      hydrateLocal(tableId, draft);

      if (typeof brandSub !== 'undefined' && brandSub) {
        if (draft.status === 'kot_sent') {
          brandSub.textContent = 'Dine In ' + String.fromCharCode(8212) + ' Table ' + tableId + '  KOT Sent';
          brandSub.style.color = '#eab308';
        } else if (draft.status === 'printed') {
          var _bref = draft.billNumber ? ('  #' + draft.billNumber) : '';
          brandSub.textContent = 'Dine In ' + String.fromCharCode(8212) + ' Table ' + tableId + '  Bill Printed' + _bref;
          brandSub.style.color = '#60a5fa';
        }
      }

      if (typeof _syncUI === 'function')                         _syncUI();
      if (typeof _refreshSettleButtonVisibility === 'function')  _refreshSettleButtonVisibility();
      if (typeof _updateLifecycleButtons === 'function')         _updateLifecycleButtons();

          } catch (e) {
          }
  }

  // ── Enable / disable ─────────────────────────────────────────────────────────

  function isEnabled() { return ENABLED; }

  function setEnabled(val) {
    ENABLED = !!val;
      }

  // ── Init ─────────────────────────────────────────────────────────────────────

  // Attach listeners immediately — EventBus is loaded before this file.
  // Retry if not ready yet.
  function _init() {
    var bus = global.EventBus || global.eventBus;
    if (!bus || typeof bus.on !== 'function') {
      setTimeout(_init, 100);
      return;
    }
    _attachEventListeners();

    // Startup push: push any already-active dine-in sessions on page load.
    // Phase 53.2 FIX: first verify MongoDB — if no server draft exists for a
    // tableId, wipe local storage instead of blindly re-pushing stale data.
    setTimeout(function () {
      try {
        var PREFIX = 'tf_table_session:';
        var localTables = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k || k.indexOf(PREFIX) !== 0) continue;
          var tid = k.slice(PREFIX.length);
          if (!_isDineIn(tid)) continue;
          var s = null;
          try { s = JSON.parse(localStorage.getItem(k)); } catch (_e) {}
          if (s && Array.isArray(s.cart) && s.cart.length > 0) {
            localTables.push({ tableId: tid, session: s });
          }
        }

        if (localTables.length === 0) return;

        // Fetch all active MongoDB drafts first, then decide per table
        fetch(_apiBase() + API_PATH, { method: 'GET', headers: _headers() })
          .then(function (res) { return res.ok ? res.json() : { drafts: [] }; })
          .then(function (data) {
            var serverIds = {};
            var list = (data && Array.isArray(data.drafts)) ? data.drafts : [];
            list.forEach(function (d) { serverIds[d.tableId] = true; });

            localTables.forEach(function (entry) {
              if (serverIds[entry.tableId]) {
                // MongoDB has this draft — push local to stay in sync
                                pushDraft(entry.tableId, entry.session, false);
              } else {
                // No MongoDB draft — stale local data, delete it
                                try { localStorage.removeItem(PREFIX + entry.tableId); } catch (_e) {}
              }
            });
          })
          .catch(function (err) {
            // Network error — fall back to push to avoid data loss
                        localTables.forEach(function (entry) {
              pushDraft(entry.tableId, entry.session, false);
            });
          });
      } catch (e) {
              }
    }, 600);
  }

  _init();

  // ── Expose globally ───────────────────────────────────────────────────────────
  global.TableDraftSync = {
    pushDraft:          pushDraft,
    loadDraft:          loadDraft,
    deleteDraft:        deleteDraft,
    hydrateLocal:       hydrateLocal,
    restoreFromServer:  restoreFromServer,
    startPolling:       startPolling,
    stopPolling:        stopPolling,
    isEnabled:          isEnabled,
    setEnabled:         setEnabled,
  };

  
}(window));