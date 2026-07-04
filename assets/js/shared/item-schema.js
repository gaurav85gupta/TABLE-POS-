// ═══════════════════════════════════════════════════════════════════
//  item-schema.js — NextGenAutomations Advanced Item System
//  Phase 7G.1 — Item Metadata Foundation
//
//  Provides:
//    ItemSchema.create(overrides)           → build a new structured item
//    ItemSchema.migrate(legacyItem)         → safely migrate old item
//    ItemSchema.validate(item)              → validate required fields
//    ItemSchema.generateId()                → deterministic ID helper
//    ItemSchema.generateSku(name, cat)      → SKU helper
//    ItemSchema.generateShortCode(name)     → shortCode helper
//    ItemSchema.KITCHEN_STATIONS            → canonical station list
//    ItemSchema.TAG_PRESETS                 → canonical tag list
//    ItemSchema.ITEM_TYPES                  → item type options
//
//  Architecture notes:
//    - Does NOT touch inventory, recipes, combos, or variants.
//    - All fields are extensible; do not hardcode new fields here.
//    - This file is the single source of truth for item shape.
//    - Import or load via <script src="item-schema.js"> before menu.js
// ═══════════════════════════════════════════════════════════════════

'use strict';

var ItemSchema = (function () {

  // ── 7G.1.4 — Kitchen Station Registry ──────────────────────────
  // Kept as a mutable array so operators can extend without code change.
  var KITCHEN_STATIONS = [
    'main-kitchen',
    'pizza',
    'tandoor',
    'bar',
    'bakery',
    'desserts',
    'salads',
    'grill',
    'wok',
    'beverages',
  ];

  // ── 7G.1.3 — Tag Presets ────────────────────────────────────────
  var TAG_PRESETS = [
    'veg',
    'non-veg',
    'egg',
    'vegan',
    'spicy',
    'mild',
    'gluten-free',
    'bestseller',
    'chef-special',
    'seasonal',
    'new',
    'popular',
    'limited',
    'contains-nuts',
    'contains-dairy',
  ];

  // ── Item Type Options ────────────────────────────────────────────
  var ITEM_TYPES = ['food', 'beverage', 'dessert', 'combo', 'add-on', 'service'];

  // ── Tax Rule Registry (future-safe hook) ────────────────────────
  var TAX_RULES = ['default', 'exempt', 'liquor', 'tobacco'];

  // ── ID counter fallback (when no crypto.randomUUID) ─────────────
  var _idCounter = Date.now();
  function _uid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'item_' + (++_idCounter).toString(36);
  }

  // ── SKU builder ─────────────────────────────────────────────────
  // Produces something like "PIZZA_001" from ("Paneer Pizza", "Pizza")
  function generateSku(name, category) {
    var catPart  = (category || 'ITEM').replace(/\s+/g, '_').toUpperCase().slice(0, 8);
    var namePart = (name || 'X').replace(/\s+/g, '').toUpperCase().slice(0, 4);
    var rand     = Math.floor(Math.random() * 900 + 100); // 100-999
    return catPart + '_' + namePart + '_' + rand;
  }

  // ── ShortCode builder ────────────────────────────────────────────
  // "Paneer Butter Masala" → "PBM"
  function generateShortCode(name) {
    if (!name) return 'XX';
    var words = name.trim().split(/\s+/);
    if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
    return words.map(function (w) { return w[0] || ''; }).join('').toUpperCase().slice(0, 5);
  }

  // ── 7G.1.1 — Core Item Factory ──────────────────────────────────
  // Returns a fully structured item; caller can override any field.
  function create(overrides) {
    var now = new Date().toISOString();
    var base = {
      // ── Core identity
      id:            _uid(),
      sku:           '',
      shortCode:     '',

      // ── Display
      name:          '',

      // ── Classification
      categoryId:    '',       // normalised, lowercase (e.g. "pizza")
      itemType:      'food',   // from ITEM_TYPES

      // ── 7G.1.3 — Tags
      tags:          [],       // free array, use TAG_PRESETS as suggestions

      // ── 7G.1.2 — Availability (per order channel)
      dineInAvailable:    true,
      takeawayAvailable:  true,
      deliveryAvailable:  true,

      // ── 7G.1.4 — Kitchen routing hook
      kitchenStation: 'main-kitchen',  // from KITCHEN_STATIONS

      // ── 7G.1.5 — Operational flags
      active:      true,
      hidden:      false,
      featured:    false,
      recommended: false,

      // ── Pricing hook (pricing values stay in existing fields)
      taxRule:   'default',   // from TAX_RULES

      // ── 7G.3: Modifier groups assigned to this item ──────────────
      modifierGroups: [],     // array of modifier group IDs or inline group objects

      // ── Audit
      createdAt: now,
      updatedAt: now,
    };

    var merged = Object.assign({}, base, overrides || {});

    // Auto-generate SKU / shortCode if not provided
    if (!merged.sku)       merged.sku       = generateSku(merged.name, merged.categoryId);
    if (!merged.shortCode) merged.shortCode = generateShortCode(merged.name);

    return merged;
  }

  // ── 7G.1.6 — Migration Layer ────────────────────────────────────
  // Safely lifts a legacy item {name, price, category, type, ...}
  // into the full metadata structure WITHOUT dropping pricing fields.
  function migrate(legacyItem) {
    if (!legacyItem) return null;

    // Already migrated?
    if (legacyItem._metaVersion === '7G.1') return legacyItem;

    var catRaw = legacyItem.category || legacyItem.cat || '';
    var catId  = catRaw.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

    var meta = create({
      // Preserve existing MongoDB ID
      id:         legacyItem.id         || legacyItem._id   || _uid(),
      name:       legacyItem.name       || legacyItem.item_name || '',
      categoryId: catId,

      // Derive itemType from existing type hint if present
      itemType:   _guessItemType(legacyItem),

      // Preserve operational availability from legacy 'available' flag
      dineInAvailable:   legacyItem.available !== false,
      takeawayAvailable: legacyItem.available !== false,
      deliveryAvailable: legacyItem.available !== false,

      // Keep existing timestamps if present
      createdAt: legacyItem.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Stamp migration version
    meta._metaVersion = '7G.1';

    // Carry through ALL original pricing / billing fields untouched
    // so counter, KOT, and billing continue to work unchanged.
    return Object.assign({}, legacyItem, meta);
  }

  // ── Guess itemType from category/name heuristics ─────────────────
  function _guessItemType(item) {
    var cat  = ((item.category || item.cat || '')).toLowerCase();
    var name = ((item.name     || item.item_name || '')).toLowerCase();
    if (/beverage|drink|juice|lassi|chai|coffee|tea|soda|water|beer|wine|spirits|bar/.test(cat + name)) return 'beverage';
    if (/dessert|sweet|ice.cream|kulfi|halwa|gulab/.test(cat + name)) return 'dessert';
    return 'food';
  }

  // ── Validate (lightweight — not a schema library) ───────────────
  function validate(item) {
    var errors = [];
    if (!item.id)   errors.push('id is required');
    if (!item.name) errors.push('name is required');
    if (!ITEM_TYPES.includes(item.itemType)) errors.push('itemType "' + item.itemType + '" is not valid');
    return { valid: errors.length === 0, errors: errors };
  }

  // ═══════════════════════════════════════════════════════════════
  //  7G.2.1 — VARIANT CORE STRUCTURE
  // ═══════════════════════════════════════════════════════════════

  // ── createVariant(overrides) — build a single structured variant ──
  function createVariant(overrides) {
    var now = new Date().toISOString();
    var base = {
      id:        _uid(),
      name:      '',          // e.g. "Small", "Half", "250ml"
      shortCode: '',          // e.g. "S", "H", "250"
      price:     0,           // 7G.2.2 — independent variant pricing

      // 7G.2.4 — Operational metadata (future-ready, not fully implemented)
      sku:            '',          // future: variant-level SKU
      kitchenStation: '',          // future: override item-level routing
      printerRoute:   '',          // future: printer routing
      taxRule:        'default',   // future: per-variant tax
      availabilityRules: null,     // future: time/channel rules

      active:    true,
      createdAt: now,
    };
    return Object.assign({}, base, overrides || {});
  }

  // ── itemHasVariants(item) — true if item uses variant pricing ─────
  function itemHasVariants(item) {
    return Array.isArray(item.variants) && item.variants.length > 0;
  }

  // ── getActiveVariants(item) ───────────────────────────────────────
  function getActiveVariants(item) {
    if (!itemHasVariants(item)) return [];
    return item.variants.filter(function (v) { return v.active !== false; });
  }

  // ── migrateHalfFull(item) — 7G.2.6 Migration Layer ───────────────
  // Converts legacy half/full priced items into variant structure.
  // Original pricing fields are preserved untouched for backward compat.
  function migrateHalfFull(item) {
    if (!item) return item;
    // Already has variants — don't re-migrate
    if (itemHasVariants(item)) return item;

    var type = (item.type || '').toLowerCase();
    if (type !== 'half-full') return item;

    var halfPrice = parseFloat(item.half_price || item.halfPrice || item.halfprice || 0);
    var fullPrice = parseFloat(item.full_price || item.fullPrice || item.fullprice || 0);

    if (!halfPrice && !fullPrice) return item;

    var variants = [];
    if (halfPrice > 0) {
      variants.push(createVariant({ id: 'variant_half', name: 'Half', shortCode: 'H', price: halfPrice }));
    }
    if (fullPrice > 0) {
      variants.push(createVariant({ id: 'variant_full', name: 'Full', shortCode: 'F', price: fullPrice }));
    }

    return Object.assign({}, item, { variants: variants, _variantMigrated: '7G.2' });
  }

  // ═══════════════════════════════════════════════════════════════
  //  7G.3 — MODIFIER SYSTEM
  // ═══════════════════════════════════════════════════════════════

  // ── 7G.3.1 — Modifier Types ─────────────────────────────────────
  var MODIFIER_TYPES = ['addon', 'removal', 'preference', 'cooking-instruction'];

  // ── 7G.3.2 — Group Selection Types ──────────────────────────────
  var GROUP_SELECTION_TYPES = ['single', 'multiple'];

  // ── 7G.3.1 — createModifier(overrides) ─────────────────────────
  // Builds a single reusable modifier entity.
  function createModifier(overrides) {
    var now = new Date().toISOString();
    var base = {
      id:        'modifier_' + (++_idCounter).toString(36),
      name:      '',          // e.g. "Extra Cheese"
      type:      'addon',     // from MODIFIER_TYPES
      price:     0,           // 0 = free; positive = paid add-on
      active:    true,
      createdAt: now,
    };
    return Object.assign({}, base, overrides || {});
  }

  // ── 7G.3.2 — createModifierGroup(overrides) ─────────────────────
  // Builds a modifier group (container of related modifiers).
  function createModifierGroup(overrides) {
    var now = new Date().toISOString();
    var base = {
      id:            'modgrp_' + (++_idCounter).toString(36),
      name:          '',           // e.g. "Pizza Customization"
      selectionType: 'multiple',   // 'single' | 'multiple'
      required:      false,        // 7G.3.3: require at least 1 selection
      minSelect:     0,            // 7G.3.3: minimum selections (0 = optional)
      maxSelect:     null,         // 7G.3.3: null = unlimited
      modifiers:     [],           // array of modifier IDs or inline modifier objects
      active:        true,
      createdAt:     now,
    };
    return Object.assign({}, base, overrides || {});
  }

  // ── 7G.3 — ModifierEngine helpers ───────────────────────────────

  // Calculate total modifier price for a selection array
  // selection: array of modifier objects (with .price)
  function calcModifierTotal(selection) {
    if (!Array.isArray(selection)) return 0;
    return selection.reduce(function (sum, m) { return sum + (parseFloat(m.price) || 0); }, 0);
  }

  // Validate a selection against a group's rules
  // Returns { valid: bool, error: string|null }
  function validateModifierSelection(group, selection) {
    if (!group) return { valid: true, error: null };
    var count = Array.isArray(selection) ? selection.length : 0;
    var min = group.minSelect || 0;
    var max = group.maxSelect || Infinity;
    if (group.required && count === 0) {
      return { valid: false, error: '"' + group.name + '" requires at least one selection.' };
    }
    if (count < min) {
      return { valid: false, error: '"' + group.name + '" requires at least ' + min + ' selection(s).' };
    }
    if (count > max) {
      return { valid: false, error: '"' + group.name + '" allows at most ' + max + ' selection(s).' };
    }
    return { valid: true, error: null };
  }

  // ── itemHasModifierGroups(item) ────────────────────────────────
  function itemHasModifierGroups(item) {
    return Array.isArray(item.modifierGroups) && item.modifierGroups.length > 0;
  }

  // ── Public API ───────────────────────────────────────────────────
  return {
    create:           create,
    migrate:          migrate,
    validate:         validate,
    generateSku:      generateSku,
    generateShortCode:generateShortCode,
    KITCHEN_STATIONS: KITCHEN_STATIONS,
    TAG_PRESETS:      TAG_PRESETS,
    ITEM_TYPES:       ITEM_TYPES,
    TAX_RULES:        TAX_RULES,
    // ── 7G.2 Variant API ──────────────────────────────────────────
    createVariant:    createVariant,
    itemHasVariants:  itemHasVariants,
    getActiveVariants:getActiveVariants,
    migrateHalfFull:  migrateHalfFull,
    // ── 7G.3 Modifier API ─────────────────────────────────────────
    MODIFIER_TYPES:           MODIFIER_TYPES,
    GROUP_SELECTION_TYPES:    GROUP_SELECTION_TYPES,
    createModifier:           createModifier,
    createModifierGroup:      createModifierGroup,
    calcModifierTotal:        calcModifierTotal,
    validateModifierSelection:validateModifierSelection,
    itemHasModifierGroups:    itemHasModifierGroups,
  };

}());

// ── Expose globally ──────────────────────────────────────────────
window.ItemSchema = ItemSchema;

// ═══════════════════════════════════════════════════════════════════
//  AddonEngine — Phase 7G.4.1 / 7G.4.2 / 7G.4.6
//  Merged into item-schema.js (no separate addon-engine.js needed)
// ═══════════════════════════════════════════════════════════════════

var AddonEngine = (function () {

  var STORAGE_KEY_ADDONS = 'nga_addon_library';
  var STORAGE_KEY_LINKS  = 'nga_addon_links';

  var ADDON_CATEGORIES = [
    'beverage','side','sauce','bread','dessert','snack','extra','combo-add',
  ];

  var _idCounter = Date.now();
  function _uid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'addon_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
    return 'addon_' + (++_idCounter).toString(36);
  }

  // ── 7G.4.1 Core Structure ─────────────────────────────────────────
  function createAddon(overrides) {
    var now = new Date().toISOString();
    var base = { id: _uid(), name: '', price: 0, category: 'extra', active: true, createdAt: now };
    return Object.assign({}, base, overrides || {});
  }

  var _addons = null;
  var _links  = null;

  function _loadAddons() {
    if (_addons !== null) return;
    try { var r = localStorage.getItem(STORAGE_KEY_ADDONS); _addons = r ? JSON.parse(r) : {}; }
    catch (e) { _addons = {}; }
  }
  function _loadLinks() {
    if (_links !== null) return;
    try { var r = localStorage.getItem(STORAGE_KEY_LINKS); _links = r ? JSON.parse(r) : {}; }
    catch (e) { _links = {}; }
  }
  function _persistAddons() {
    try { localStorage.setItem(STORAGE_KEY_ADDONS, JSON.stringify(_addons)); } catch (e) {}
  }
  function _persistLinks() {
    try { localStorage.setItem(STORAGE_KEY_LINKS, JSON.stringify(_links)); } catch (e) {}
  }

  function saveAddon(addon) {
    _loadAddons();
    if (!addon || !addon.id) return null;
    _addons[addon.id] = Object.assign({}, addon, { updatedAt: new Date().toISOString() });
    _persistAddons();
    return _addons[addon.id];
  }
  function deleteAddon(id) {
    _loadAddons();
    if (!_addons[id]) return false;
    delete _addons[id];
    _persistAddons();
    return true;
  }
  function getAddon(id)        { _loadAddons(); return _addons[id] || null; }
  function getAllAddons()       { _loadAddons(); return Object.values(_addons); }
  function getActiveAddons()   { return getAllAddons().filter(function(a){ return a.active !== false; }); }
  function getAddonsByCategory(cat) { return getAllAddons().filter(function(a){ return a.category === cat; }); }

  // ── 7G.4.2 Linking Engine ─────────────────────────────────────────
  function linkAddons(itemId, addonIds) {
    _loadLinks();
    if (!itemId) return;
    _links[itemId] = Array.isArray(addonIds)
      ? addonIds.filter(function(id){ return typeof id === 'string' && id.length > 0; })
      : [];
    _persistLinks();
  }
  function addLink(itemId, addonId) {
    _loadLinks();
    if (!itemId || !addonId) return;
    var cur = _links[itemId] || [];
    if (cur.indexOf(addonId) === -1) cur.push(addonId);
    _links[itemId] = cur;
    _persistLinks();
  }
  function unlinkAddon(itemId, addonId) {
    _loadLinks();
    if (!itemId || !addonId) return;
    _links[itemId] = (_links[itemId] || []).filter(function(id){ return id !== addonId; });
    _persistLinks();
  }
  function clearLinks(itemId) {
    _loadLinks();
    if (!itemId) return;
    delete _links[itemId];
    _persistLinks();
  }
  function getLinkedAddonIds(itemId) {
    _loadLinks();
    return Array.isArray(_links[itemId]) ? _links[itemId] : [];
  }
  function getLinkedAddons(itemId) {
    _loadAddons();
    return getLinkedAddonIds(itemId)
      .map(function(id){ return _addons[id]; })
      .filter(function(a){ return a && a.active !== false; });
  }
  function itemHasAddons(itemId) { return getLinkedAddonIds(itemId).length > 0; }
  function getDefaultSuggestions(itemId, maxCount) {
    var linked = getLinkedAddons(itemId);
    var limit = typeof maxCount === 'number' ? maxCount : linked.length;
    return linked.slice(0, limit);
  }

  // ── 7G.4.6 Migration Layer ────────────────────────────────────────
  function migrateItem(item) {
    if (!item) return item;
    if (item._addonVersion === '7G.4') return item;
    return Object.assign({}, item, { _addonVersion: '7G.4' });
  }
  function resolveItemId(item) {
    if (!item) return '';
    return item._id || item.id || (item.name || item.item_name || '').trim();
  }

  function validateAddon(addon) {
    var errors = [];
    if (!addon.id)   errors.push('id is required');
    if (!addon.name) errors.push('name is required');
    if (isNaN(parseFloat(addon.price)) || addon.price < 0) errors.push('price must be >= 0');
    return { valid: errors.length === 0, errors: errors };
  }

  return {
    ADDON_CATEGORIES, createAddon, saveAddon, deleteAddon, getAddon,
    getAllAddons, getActiveAddons, getAddonsByCategory, validateAddon,
    linkAddons, addLink, unlinkAddon, clearLinks,
    getLinkedAddonIds, getLinkedAddons, itemHasAddons, getDefaultSuggestions,
    migrateItem, resolveItemId,
  };
}());

window.AddonEngine = AddonEngine;

// ═══════════════════════════════════════════════════════════════════
//  ComboEngine — Phase 7G.5.1 / 7G.5.2 / 7G.5.3 / 7G.5.7
//  Combo Meals System — core structure, storage, pricing, migration
// ═══════════════════════════════════════════════════════════════════

var ComboEngine = (function () {

  var STORAGE_KEY = 'nga_combo_library';

  var _idCounter = Date.now();
  function _uid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'combo_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
    return 'combo_' + (++_idCounter).toString(36);
  }

  // ── 7G.5.1 — Combo Core Structure ────────────────────────────────
  // Each combo: { id, name, comboPrice, comboItems[], active, createdAt }
  // comboItems: [{ itemId, itemName, displayName, quantity, optional }]
  function createCombo(overrides) {
    var now = new Date().toISOString();
    var base = {
      id:         _uid(),
      name:       '',           // e.g. "Burger Combo"
      comboPrice: 0,            // 7G.5.3: fixed combo price
      comboItems: [],           // array of { itemId, itemName, displayName, quantity, optional }
      active:     true,
      createdAt:  now,
      updatedAt:  now,
    };
    return Object.assign({}, base, overrides || {});
  }

  // ── 7G.5.1 — Combo Item Entry ────────────────────────────────────
  function createComboItem(overrides) {
    var base = {
      itemId:      '',    // stable item identifier
      itemName:    '',    // display name (copied from menu item)
      displayName: '',    // override label (e.g. "Regular Coke")
      quantity:    1,
      optional:    false, // 7G.5.2: optional selections support
    };
    return Object.assign({}, base, overrides || {});
  }

  // ── Storage ───────────────────────────────────────────────────────
  var _combos = null;

  function _load() {
    if (_combos !== null) return;
    try { var r = localStorage.getItem(STORAGE_KEY); _combos = r ? JSON.parse(r) : {}; }
    catch (e) { _combos = {}; }
  }
  function _persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(_combos)); } catch (e) {}
  }

  function saveCombo(combo) {
    _load();
    if (!combo || !combo.id) return null;
    _combos[combo.id] = Object.assign({}, combo, { updatedAt: new Date().toISOString() });
    _persist();
    return _combos[combo.id];
  }
  function deleteCombo(id) {
    _load();
    if (!_combos[id]) return false;
    delete _combos[id];
    _persist();
    return true;
  }
  function getCombo(id)       { _load(); return _combos[id] || null; }
  function getAllCombos()      { _load(); return Object.values(_combos); }
  function getActiveCombos()  { return getAllCombos().filter(function(c){ return c.active !== false; }); }

  // ── 7G.5.3 — Pricing Engine ──────────────────────────────────────
  // Calculate total individual item prices for comparison display
  function calcIndividualTotal(combo, menuItems) {
    if (!Array.isArray(combo.comboItems)) return 0;
    var total = 0;
    combo.comboItems.forEach(function(ci) {
      var menuItem = (menuItems || []).find(function(m) {
        return (m._id || m.id || m.name || m.item_name) === ci.itemId ||
               (m.name || m.item_name) === ci.itemName;
      });
      if (menuItem) {
        var price = parseFloat(menuItem.price || menuItem.fixed_price || 0);
        total += price * (ci.quantity || 1);
      }
    });
    return Math.round(total * 100) / 100;
  }

  // Savings amount
  function calcSavings(combo, menuItems) {
    var individual = calcIndividualTotal(combo, menuItems);
    return individual > combo.comboPrice ? Math.round((individual - combo.comboPrice) * 100) / 100 : 0;
  }

  // ── 7G.5.7 — Migration Layer ──────────────────────────────────────
  // Existing normal items continue working unchanged (no-op migration)
  function migrateItem(item) {
    if (!item) return item;
    if (item._comboVersion === '7G.5') return item;
    return Object.assign({}, item, { _comboVersion: '7G.5' });
  }

  function validateCombo(combo) {
    var errors = [];
    if (!combo.id)   errors.push('id is required');
    if (!combo.name) errors.push('name is required');
    if (isNaN(parseFloat(combo.comboPrice)) || combo.comboPrice < 0) errors.push('comboPrice must be >= 0');
    if (!Array.isArray(combo.comboItems) || combo.comboItems.length === 0) errors.push('at least one comboItem is required');
    return { valid: errors.length === 0, errors: errors };
  }

  return {
    createCombo,
    createComboItem,
    saveCombo,
    deleteCombo,
    getCombo,
    getAllCombos,
    getActiveCombos,
    calcIndividualTotal,
    calcSavings,
    migrateItem,
    validateCombo,
  };
}());

window.ComboEngine = ComboEngine;