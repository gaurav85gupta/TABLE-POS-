// ══════════════════════════════════════════════════════════════════════════
//  availability-engine.js — Phase 7G.7 Availability & Timing Rules Engine
//  frontend/assets/js/shared/availability-engine.js
//
//  Centralized engine that reads availability rules and determines
//  whether menu items should be shown/hidden based on:
//    • Time window (startTime → endTime)
//    • Day of week (Mon–Sun)
//    • Order type (dine-in, takeaway, delivery)
//    • Rule active flag
//
//  Depends on: Nothing (no external dependencies — safe to load first)
//
//  Exposes: window.AvailabilityEngine, window.AvailabilityRuleStore
//
//  Rule shape:
//  {
//    id:      "avail_<timestamp>",
//    name:    "Breakfast Sandwich",
//    active:  true,
//    conditions: {
//      startTime:  "07:00",         // HH:MM — null = no time restriction
//      endTime:    "11:00",         // HH:MM — null = no time restriction
//      days:       [1,2,3,4,5],    // 0=Sun…6=Sat — null/[] = every day
//      orderTypes: ["dine-in"],     // null/[] = all types
//      itemIds:    ["Breakfast Sandwich"],  // item names (exact) — null = all items
//      categories: ["Breakfast"],          // category names     — null = all
//    }
//  }
//
//  Counter/Menu usage:
//    AvailabilityEngine.isItemAvailable(item, context)  → boolean
//    AvailabilityEngine.getContext()                    → { time, day, orderType }
//    AvailabilityEngine.filterItems(items, context)     → filtered array
//
// ══════════════════════════════════════════════════════════════════════════

'use strict';

// ─── Storage key ───────────────────────────────────────────────────────────────
var _AV_STORE_KEY = 'tf_availability_rules';

// ══════════════════════════════════════════════════════════════════════════
//  AvailabilityRuleStore — CRUD for rules (localStorage, mirrors PricingRuleStore)
// ══════════════════════════════════════════════════════════════════════════
var AvailabilityRuleStore = (function () {

  function _load() {
    try {
      var raw = localStorage.getItem(_AV_STORE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      console.warn('[AvailabilityRuleStore] Parse error:', e);
      return [];
    }
  }

  function _persist(rules) {
    try {
      localStorage.setItem(_AV_STORE_KEY, JSON.stringify(rules));
    } catch (e) {
      console.error('[AvailabilityRuleStore] Storage write failed:', e);
    }
  }

  function getAll() {
    return _load();
  }

  function getRule(id) {
    return _load().find(function (r) { return r.id === id; }) || null;
  }

  /** Save (insert or update by id). Generates id if missing. */
  function save(rule) {
    if (!rule.id) rule.id = 'avail_' + Date.now();
    var rules = _load();
    var idx   = rules.findIndex(function (r) { return r.id === rule.id; });
    if (idx >= 0) { rules[idx] = rule; } else { rules.push(rule); }
    _persist(rules);
    console.log('[AvailabilityRuleStore] Saved rule:', rule.name, rule.id);
    return rule;
  }

  function remove(id) {
    var rules = _load().filter(function (r) { return r.id !== id; });
    _persist(rules);
    console.log('[AvailabilityRuleStore] Deleted rule:', id);
  }

  function getActive() {
    return _load().filter(function (r) { return r.active !== false; });
  }

  return { getAll, getRule, save, remove, delete: remove, getActive };
}());

// ══════════════════════════════════════════════════════════════════════════
//  AvailabilityEngine — evaluation logic
// ══════════════════════════════════════════════════════════════════════════
var AvailabilityEngine = (function () {

  // ── Helpers ──────────────────────────────────────────────────────────────

  /** "HH:MM" → total minutes since midnight */
  function _toMins(hhmm) {
    if (!hhmm || typeof hhmm !== 'string') return null;
    var parts = hhmm.split(':');
    if (parts.length < 2) return null;
    var h = parseInt(parts[0], 10);
    var m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
  }

  /** Build evaluation context from current wall-clock time + optional overrides */
  function getContext(overrides) {
    var now       = new Date();
    var nowMins   = now.getHours() * 60 + now.getMinutes();
    var dayOfWeek = now.getDay(); // 0=Sun … 6=Sat

    // Format as HH:MM for logging
    var hh = String(now.getHours()).padStart(2, '0');
    var mm = String(now.getMinutes()).padStart(2, '0');

    return Object.assign({
      time:      hh + ':' + mm,  // current time string (display only)
      mins:      nowMins,         // numeric minutes since midnight (for comparison)
      day:       dayOfWeek,
      orderType: null,            // set by counter: 'dine-in' | 'takeaway' | 'delivery'
    }, overrides || {});
  }

  /**
   * Test whether a single availability RULE is currently satisfied.
   * Returns true  → item IS available under this rule.
   * Returns false → item is NOT available (rule blocks it).
   *
   * Convention: an inactive rule is ignored (not applied at all).
   */
  function _ruleMatches(rule, ctx) {
    if (!rule || rule.active === false) return true; // inactive = doesn't restrict

    var c = rule.conditions || {};

    // ── Time window ────────────────────────────────────────────────────────
    var start = _toMins(c.startTime);
    var end   = _toMins(c.endTime);
    if (start !== null && end !== null) {
      var mins = (ctx.mins != null) ? ctx.mins : _toMins(ctx.time);
      if (mins === null) return true; // can't evaluate → allow
      if (start <= end) {
        // Normal range: e.g. 07:00–11:00
        if (mins < start || mins >= end) return false;
      } else {
        // Overnight range: e.g. 22:00–02:00
        if (mins < start && mins >= end) return false;
      }
    }

    // ── Day of week ────────────────────────────────────────────────────────
    if (Array.isArray(c.days) && c.days.length > 0) {
      var day = (ctx.day != null) ? ctx.day : new Date().getDay();
      if (c.days.indexOf(day) === -1) return false;
    }

    // ── Order type ─────────────────────────────────────────────────────────
    if (Array.isArray(c.orderTypes) && c.orderTypes.length > 0 && ctx.orderType) {
      if (c.orderTypes.indexOf(ctx.orderType) === -1) return false;
    }

    return true; // all conditions satisfied
  }

  /**
   * Find the rules that APPLY to a given item (by name + category).
   * A rule applies to an item when:
   *   • rule.conditions.itemIds   includes item name  (OR)
   *   • rule.conditions.categories includes item category (OR)
   *   • both are null/empty → rule applies to ALL items
   */
  function _rulesForItem(item) {
    var allRules = AvailabilityRuleStore.getActive();
    var name = (item.item_name || item.name || '').trim().toLowerCase();
    var cat  = (item.category  || item.cat  || '').trim().toLowerCase();

    return allRules.filter(function (rule) {
      var c = rule.conditions || {};
      var hasItemScope = Array.isArray(c.itemIds)    && c.itemIds.length    > 0;
      var hasCatScope  = Array.isArray(c.categories) && c.categories.length > 0;

      // No scope restriction → applies to all items
      if (!hasItemScope && !hasCatScope) return true;

      // Scope match: name OR category
      if (hasItemScope && c.itemIds.some(function (n) { return n.trim().toLowerCase() === name; })) return true;
      if (hasCatScope  && c.categories.some(function (n) { return n.trim().toLowerCase() === cat; })) return true;

      return false;
    });
  }

  /**
   * isItemAvailable(item, context)
   *
   * Returns true if the item passes ALL applicable active rules.
   * An item with NO applicable rules is considered always available.
   *
   * @param {object} item    – menu item object (item_name|name, category)
   * @param {object} [ctx]   – evaluation context (from getContext())
   * @returns {boolean}
   */
  function isItemAvailable(item, ctx) {
    if (!ctx) ctx = getContext();
    var applicableRules = _rulesForItem(item);
    if (!applicableRules.length) return true; // no rules → always available

    // Item is available only if EVERY applicable rule is satisfied
    return applicableRules.every(function (rule) {
      return _ruleMatches(rule, ctx);
    });
  }

  /**
   * filterItems(items, context)
   * Returns only the items that pass isItemAvailable.
   */
  function filterItems(items, ctx) {
    if (!ctx) ctx = getContext();
    return (items || []).filter(function (item) {
      return isItemAvailable(item, ctx);
    });
  }

  /**
   * annotateItems(items, context)
   * Returns items with an _availabilityBlocked boolean added.
   * Used when "grey out" mode is preferred over hiding.
   */
  function annotateItems(items, ctx) {
    if (!ctx) ctx = getContext();
    return (items || []).map(function (item) {
      return Object.assign({}, item, {
        _availabilityBlocked: !isItemAvailable(item, ctx),
      });
    });
  }

  /**
   * getActiveRules(context)
   * Returns rules that are active AND currently passing their time/day conditions.
   * Used to build status banners.
   */
  function getActiveRules(ctx) {
    if (!ctx) ctx = getContext();
    return AvailabilityRuleStore.getActive().filter(function (rule) {
      return _ruleMatches(rule, ctx);
    });
  }

  /**
   * getRulesBlockingItem(item, context)
   * Diagnostic helper — returns all rules that are currently BLOCKING an item.
   */
  function getRulesBlockingItem(item, ctx) {
    if (!ctx) ctx = getContext();
    return _rulesForItem(item).filter(function (rule) {
      return !_ruleMatches(rule, ctx);
    });
  }

  return {
    getContext,
    isItemAvailable,
    filterItems,
    annotateItems,
    getActiveRules,
    getRulesBlockingItem,
  };
}());

// ─── Expose globally ───────────────────────────────────────────────────────────
window.AvailabilityEngine   = AvailabilityEngine;
window.AvailabilityRuleStore = AvailabilityRuleStore;

console.log('[7G.7] AvailabilityEngine loaded ✓');
