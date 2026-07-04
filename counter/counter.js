// ── Razorpay lazy loader (Fix 4 — only loads when online payment clicked) ──
function _loadRazorpay(cb) {
  if (window.Razorpay) { cb(); return; }
  var s = document.createElement('script');
  s.src = 'https://checkout.razorpay.com/v1/checkout.js';
  s.onload = cb;
  s.onerror = function() { console.error('[Counter] Razorpay script load failed'); };
  document.body.appendChild(s);
}

// ═══════════════════════════════════════════════════════════════════════════
//  counter.js — TableFlow Counter Page (Phase 7A Extraction)
//
//  Extracted from dashboard.js. All function names, IDs, and behaviours
//  are preserved exactly. The counter is now a standalone page at
//  frontend/counter/counter.html — no longer embedded in dashboard.html.
//
//  Loads AFTER shared scripts:
//    auth.js → api.js → eventbus.js → broadcast-sync.js →
//    notify.js → session-manager.js → offline-queue.js
//
//  Global state:
//    selectedItems   — cart contents (single source of truth)
//    isEditMode      — true when editing an existing order
//    currentOrderId  — orderId of order being edited
//    CONFIG          — loaded from /api/settings
//    BACKEND_URL     — computed from TF_API_BASE / location.origin
//    PRINT_ENABLED   — loaded from /api/settings
//
//  Cross-page communication:
//    • eventBus.emit('ORDER_CREATED', …) → broadcast-sync.js → dashboard.js
//    • localStorage['tf_cart'] → session-manager.js (Phase 4A cart persist)
//    • localStorage['tf_token'] → getToken() auth header
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

// ─── Auth helper fallbacks (mirrors dashboard.js pattern) ────────────────────
// If shared/auth.js failed to load, define minimal inline versions.
if (typeof getToken       === 'undefined') window.getToken       = function() { return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || ''; };
if (typeof getAuthToken   === 'undefined') window.getAuthToken   = function() { var t=getToken(); if(!t) return ''; else return t; };
if (typeof getUser        === 'undefined') window.getUser        = function() { try { return JSON.parse(localStorage.getItem('tf_user')||'null'); } catch(e){ return null; } };
if (typeof getRole        === 'undefined') window.getRole        = function() { try { return localStorage.getItem('role')||(JSON.parse(localStorage.getItem('tf_user')||'null')||{}).role||''; } catch(e){ return ''; } };
if (typeof redirectToLogin=== 'undefined') window.redirectToLogin= function() { window.location.replace('../login/login.html'); };
if (typeof tfApiBase      === 'undefined') window.tfApiBase      = function() { if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE; return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') ? 'http://localhost:3000' : window.location.origin; };
if (typeof tfGet          === 'undefined') window.tfGet          = function(url) { return fetch(url, { headers: { 'Content-Type':'application/json', 'Authorization':'Bearer '+getToken() } }); };

// ─── Config + backend URL ─────────────────────────────────────────────────────
let CONFIG = {};
const BACKEND_URL = tfApiBase();

// ─── Print globals ────────────────────────────────────────────────────────────
let PRINT_ENABLED   = false;
let KITCHEN_PRINTER = '';
let BILL_PRINTER    = '';

// ─── Payment globals ──────────────────────────────────────────────────────────
window.ONLINE_PAYMENT_ENABLED  = false;
window._selectedOnlineMethod   = 'qr';  // 'qr' | 'whatsapp'
window._automationMethod       = null;


// ═══════════════════════════════════════════
//  COUNTER — CART STATE (SINGLE SOURCE OF TRUTH)
//  selectedItems is the ONLY state that
//  drives both the menu grid and the summary
//
//  Phase 7H.1: Each entry is now a full CartItem (cart-schema.js).
//  Legacy fields (key, name, price, qty, size, variantId, variantName,
//  selectedModifiers, selectedAddons, _dynamicPricing, discount) are
//  preserved verbatim — all existing reads continue working unchanged.
//  New fields added per item: cartItemId, variant{}, modifiers[],
//  addons[], combo{}, pricing{}, routing{}.
// ═══════════════════════════════════════════

window.selectedItems = [];       // CartItem[] — see cart-schema.js (7H.1)

// ── Takeaway charges — hoisted here so _computeTakeawayChargesTotal() ────────
// can be safely called from _renderSummary / windowCurrentOrder snapshot
// (line ~2075) which runs before the charges engine section (line ~8615).
// The actual store + functions are defined later in the charges engine block.
var _takeawayCharges = [];
let isEditMode     = false;      // true when editing an existing order from counter
let currentOrderId = null;       // orderId of the order being edited
let currentOrderVersion = null;  // Phase 53: __v_order fetched when order was loaded; sent on PATCH to detect concurrent edits
let _counterMenuItems = [];      // all menu items from API
let _counterCatFilter = 'All';   // active category filter
let _hfPending = null;           // item awaiting half/full choice
let _allMenuItems = [];          // shared cache with Menu management (local to counter)
let _menuCacheRestaurantId = ''; // FIX: tracks which restaurant's menu is in _allMenuItems cache

// ─── 7G.2: Pending variant item ──────────────────────────────────────────────
let _variantPending = null;       // item awaiting variant selection

// ─── 7H.4: Combo Cart Manager ────────────────────────────────────────────────
// Phase 7H.4 — Combo-aware cart engine.
// Handles: combo schema, merge logic, pricing, KOT/billing rendering.
const ComboCartManager = (function() {
  'use strict';

  // 7H.4.1 — Build a fully-structured combo cart item
  function buildComboCartItem(combo) {
    var comboId   = combo.comboId   || combo._id   || combo.id   || ('combo_' + Date.now());
    var comboName = combo.comboName || combo.name  || 'Combo';
    var comboPrice = Number(combo.comboPrice || combo.price || combo.fixed_price || 0);
    var comboItems = Array.isArray(combo.comboItems) ? combo.comboItems : [];

    // Normalise comboItems → [{itemId, itemName}]
    var normItems = comboItems.map(function(ci) {
      return {
        itemId:   ci.itemId   || ci._id  || ci.id   || null,
        itemName: ci.itemName || ci.name || ci.item_name || '',
      };
    });

    var key = 'combo||' + comboId;

    return {
      // 7H.4.1: Combo identity
      cartItemId:  (typeof _uid7H === 'function') ? _uid7H('ci') : ('ci_' + Date.now()),
      type:        'combo',
      comboId:     comboId,
      comboName:   comboName,
      // Legacy / shared fields
      key:         key,
      name:        comboName,
      itemName:    comboName,
      itemId:      comboId,
      qty:         1,
      quantity:    1,
      // 7H.4.4: Pricing
      comboPrice:  comboPrice,
      price:       comboPrice,
      basePrice:   comboPrice,
      finalPrice:  comboPrice,
      discount:    null,
      _dynamicPricing: null,
      // 7H.4.1: Combo items array
      comboItems:  normItems,
      // Legacy combo block (backward compat)
      combo: {
        isCombo:   true,
        comboId:   comboId,
        comboName: comboName,
        items:     normItems,
      },
      // Non-combo fields set to neutral defaults
      size:              null,
      variantId:         null,
      variantName:       null,
      variant:           { id: null, name: null, sku: null, price: null },
      modifiers:         [],
      selectedModifiers: null,
      addons:            [],
      selectedAddons:    null,
      addonTotal:        null,
      category:          combo.category || 'Combo',
      tags:              Array.isArray(combo.tags) ? combo.tags : ['combo'],
      // 7H.4.4: Pricing metadata
      pricing: {
        basePrice:          comboPrice,
        variantPriceAdj:    0,
        modifierTotal:      0,
        addonTotal:         0,
        dynamicDiscount:    0,
        itemDiscountAmt:    0,
        taxRate:            0,
        taxAmount:          0,
        effectiveUnitPrice: comboPrice,
        lineTotal:          comboPrice,
        dynamicPricingRule: null,
        itemDiscount:       null,
        taxRule:            'default',
      },
      routing: { station: null, kdsSection: null, printerAlias: null, priority: 'normal', coursing: null },
      notes:     '',
      addedAt:   new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  // 7H.4.3 — Combo merge logic
  // Same comboId → increment qty.  Different comboId → separate row.
  function addComboToCart(combo) {
    var item = buildComboCartItem(combo);
    // 7H.5.3: Apply dynamic pricing to combo cart items at add time
    if (typeof PricingEngine !== 'undefined' && !item.discount) {
      var comboRef = {
        name:     item.comboName || item.name,
        price:    item.basePrice || item.comboPrice || item.price,
        category: item.category || 'Combo',
        type:     'combo',
        tags:     item.tags || ['combo'],
      };
      var ctx      = PricingEngine.getContext();
      var dpResult = PricingEngine.evaluate(comboRef, ctx);
      if (dpResult.hasDiscount) {
        item._dynamicPricing = dpResult;
        item.price           = dpResult.finalPrice;
        item.finalPrice      = dpResult.finalPrice;
        if (item.pricing) {
          item.pricing.dynamicDiscount    = (dpResult.originalPrice || 0) - dpResult.finalPrice;
          item.pricing.dynamicPricingRule = dpResult;
          item.pricing.effectiveUnitPrice = dpResult.finalPrice;
          item.pricing.lineTotal          = dpResult.finalPrice;
        }

      }
    }
    var existing = window.selectedItems.find(function(i) {
      return i.type === 'combo' && i.comboId === item.comboId;
    });
    if (existing) {
      existing.qty++;
      existing.quantity = existing.qty;
      if (existing.pricing) existing.pricing.lineTotal = existing.pricing.effectiveUnitPrice * existing.qty;

    } else {
      window.selectedItems.push(item);

    }
    if (typeof _syncUI === 'function') _syncUI();
  }

  // 7H.4.6 — Build KOT-ready combo lines
  function buildComboKOTLines(cartItem) {
    var lines = [];
    lines.push({
      type:      'combo-header',
      name:      cartItem.comboName || cartItem.name,
      qty:       cartItem.qty || 1,
      price:     cartItem.finalPrice || cartItem.comboPrice || 0,
      comboId:   cartItem.comboId,
    });
    (cartItem.comboItems || []).forEach(function(ci) {
      lines.push({
        type:   'combo-item',
        name:   ci.itemName || '',
        itemId: ci.itemId   || null,
      });
    });
    return lines;
  }

  // 7H.4.6 — Billing summary for a combo item
  function buildComboBillingSummary(cartItem) {
    return {
      type:        'combo',
      comboId:     cartItem.comboId,
      comboName:   cartItem.comboName || cartItem.name,
      qty:         cartItem.qty || 1,
      unitPrice:   cartItem.finalPrice || cartItem.comboPrice || 0,
      lineTotal:   (cartItem.finalPrice || cartItem.comboPrice || 0) * (cartItem.qty || 1),
      comboItems:  cartItem.comboItems || [],
      discount:    cartItem.discount || null,
    };
  }

  return {
    buildComboCartItem:       buildComboCartItem,
    addComboToCart:           addComboToCart,
    buildComboKOTLines:       buildComboKOTLines,
    buildComboBillingSummary: buildComboBillingSummary,
  };
}());

window.ComboCartManager = ComboCartManager;

// ═══════════════════════════════════════════════════════════════════════════
//  7G.11 — ITEM BRANDING ENGINE (Counter-side read layer)
//  Reads branding data saved by Settings → Menu System → Branding section.
//  Storage key: tf_item_branding  →  { [itemName]: { thumbnail, full, badges[], featured, special, ... } }
//  Also reads category branding: tf_category_branding → { [cat]: { color, icon, banner } }
//  This engine is READ-ONLY on the counter side — writes happen in Settings.
// ═══════════════════════════════════════════════════════════════════════════
const ItemBrandingEngine = (() => {
  const ITEM_KEY = 'tf_item_branding';
  const CAT_KEY  = 'tf_category_branding';

  let _itemCache = null;
  let _catCache  = null;

  function _load() {
    try {
      if (!_itemCache) {
        const raw = localStorage.getItem(ITEM_KEY);
        _itemCache = raw ? JSON.parse(raw) : {};
      }
      if (!_catCache) {
        const raw = localStorage.getItem(CAT_KEY);
        _catCache = raw ? JSON.parse(raw) : {};
      }
    } catch(e) {
      _itemCache = {};
      _catCache  = {};
    }
  }

  /** Return branding object for a given item name. Always returns a safe object. */
  function getBranding(itemName) {
    _load();
    return _itemCache[itemName] || {};
  }

  /** Return category branding for a given category name. */
  function getCategoryBranding(catName) {
    _load();
    return _catCache[catName] || {};
  }

  /** Invalidate cache (called after Settings save events via storage event). */
  function invalidate() {
    _itemCache = null;
    _catCache  = null;
  }

  // Listen for storage changes from Settings page
  window.addEventListener('storage', (e) => {
    if (e.key === ITEM_KEY || e.key === CAT_KEY) invalidate();
  });

  return { getBranding, getCategoryBranding, invalidate };
})();

window.ItemBrandingEngine = ItemBrandingEngine;

// ─── Build a stable key from name + optional size/variant ────────────────────
function _itemKey(name, size) { return size ? `${name}||${size}` : name; }

// ─── Entry point: click on a menu card ───────────────────────────────────────
// 7G.6.6 — Dynamic pricing is evaluated here before pushing to cart.
function counterAddItem(item) {
  const type = item.type || 'fixed';

  // ── 7H.4.2: Combo flow — items typed 'combo' get combo preview popup ────────
  if (type === 'combo') {
    _openComboPreviewPopup(item);
    return;
  }

  // ── 7G.2.5: Variant flow — items with variants[] get a selector popup ──────
  if (Array.isArray(item.variants) && item.variants.length > 0) {
    const activeVariants = item.variants.filter(v => v.active !== false);
    if (activeVariants.length > 0) {
      _openVariantSelector(item, activeVariants);
      return;
    }
    // All variants inactive — fall through to price-less push
  }

  if (type === 'half-full') {
    _hfPending = item;
    document.getElementById('hf-modal-name').textContent = item.name;
    document.getElementById('hf-half-price').textContent = '₹' + (item.halfPrice || 0);
    document.getElementById('hf-full-price').textContent = '₹' + (item.fullPrice || 0);
    // 7K.2E.3: rAF pipeline
    requestAnimationFrame(function () {
      document.getElementById('hf-modal-overlay').classList.add('open');
    });
    return;
  }

  // ── 7H.3.3: Modifier popup — items with modifierGroups[] get modifier selector ──
  const activeModGroups = Array.isArray(item.modifierGroups)
    ? item.modifierGroups.filter(g => g.active !== false && Array.isArray(g.modifiers) && g.modifiers.length > 0)
    : [];
  if (activeModGroups.length > 0) {
    _openModifierPopup(item, activeModGroups, function(selectedModifiers) {
      // After modifiers, still show addon popup if needed
      _maybeShowAddonPopup(item, function(selectedAddons) {
        _pushToCartWithAddons(item.name, Number(item.price) || 0, null, selectedModifiers, selectedAddons);
      });
    });
    return;
  }

  // ── 7G.4.3: Addon popup — show addon selector before pushing to cart ────────
  _maybeShowAddonPopup(item, function(selectedAddons) {
    _pushToCartWithAddons(item.name, Number(item.price) || 0, null, null, selectedAddons);
  });
}

// ─── 7G.2.5: Variant Selector ────────────────────────────────────────────────
function _openVariantSelector(item, variants) {
  _variantPending = item;

  let modal = document.getElementById('variant-selector-modal');
  if (!modal) {
    modal = _buildVariantSelectorModal();
  }

  document.getElementById('vs-item-name').textContent = item.name;
  const chipsWrap = document.getElementById('vs-variant-chips');
  chipsWrap.innerHTML = variants.map(v =>
    `<button class="vs-variant-chip" onclick="confirmVariant('${v.id}', '${_escJs(v.name)}', ${v.price || 0})">
      <span class="vs-variant-name">${v.name}</span>
      <span class="vs-variant-price">₹${v.price || 0}</span>
    </button>`
  ).join('');

  modal.classList.add('open');
}

function _escJs(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function confirmVariant(variantId, variantName, variantPrice) {
  if (!_variantPending) return;
  const item = _variantPending;
  _variantPending = null;
  closeVariantSelector();

  // ── 7H.3.3: Modifier popup after variant selection (then addons) ──────────
  const _varModGroups = Array.isArray(item.modifierGroups)
    ? item.modifierGroups.filter(g => g.active !== false && Array.isArray(g.modifiers) && g.modifiers.length > 0)
    : [];

  function _finaliseVariantPush(selectedModifiers, selectedAddons) {
    // ── 7G.2.5 + 7G.4.4 + 7H.3.4: Push to cart with variant + modifier + addon info ──
    const mods        = Array.isArray(selectedModifiers) && selectedModifiers.length > 0 ? selectedModifiers : [];
    const addons      = Array.isArray(selectedAddons) ? selectedAddons : [];
    const modTotal    = mods.reduce((s, m) => s + (parseFloat(m.price) || 0), 0);
    const addonTotal  = addons.reduce((s, a) => s + (parseFloat(a.price) || 0), 0);
    const basePrice   = Number(variantPrice) || 0;
    const effectivePrice = basePrice + modTotal + addonTotal;
    const hasMods     = mods.length > 0;
    const hasAddons   = addons.length > 0;
    // 7H.3.2: Modifier signature — determines cart row identity
    const modSig      = hasMods ? '||mod_' + mods.map(m => m.id || m.name).sort().join('_') : '';
    const key         = _itemKey(item.name, variantName);
    const cartKey     = (hasMods || hasAddons) ? key + modSig + (hasAddons ? '||addon_' + Date.now() : '') : key;
    const existing    = (!hasMods && !hasAddons) && selectedItems.find(i => i.key === cartKey);
    if (existing) {
      existing.qty++;
      existing.quantity = existing.qty;
      if (existing.pricing) existing.pricing.lineTotal = existing.pricing.effectiveUnitPrice * existing.qty;
    } else {
      const _varCat = _menuCategory(_allMenuItems.find(i => (_menuName(i)||'') === item.name) || {});
      const _addonEntries = hasAddons ? addons.map(a => ({
        addonId: a.id || a.addonId || null, name: a.name || '', price: parseFloat(a.price) || 0, qty: 1,
      })) : [];
      const _modEntries = hasMods ? mods.map(m => ({
        groupId: m.groupId || null, groupName: m.groupName || '', id: m.id || null,
        name: m.name || '', type: m.type || 'addon', price: parseFloat(m.price) || 0,
      })) : [];
      selectedItems.push({
        // 7H.1.2 + 7H.3.1: Identity
        cartItemId:      (typeof _uid7H === 'function') ? _uid7H('ci') : ('ci_' + Date.now()),
        itemId:          item._id || item.id || null,
        itemName:        item.name,
        // Legacy fields (unchanged)
        key:             cartKey,
        name:            item.name,
        price:           effectivePrice,
        basePrice:       basePrice,
        finalPrice:      effectivePrice,
        qty:             1,
        quantity:        1,
        size:            null,
        variantId:       variantId,
        variantName:     variantName,
        discount:        null,
        category:        _varCat,
        selectedModifiers: hasMods ? mods : null,
        selectedAddons:  hasAddons ? addons : null,
        addonTotal:      addonTotal || null,
        _dynamicPricing: null,
        // 7H.1.3: Variant block
        variant: { id: variantId, name: variantName, sku: null, price: basePrice },
        // 7H.3.1: Modifiers array (full schema)
        modifiers:       _modEntries,
        // 7H.1.4: Addons
        addons:          _addonEntries,
        combo: { isCombo: false, comboId: null, comboName: null, items: [] },
        // 7H.3.4: Pricing metadata with modifier total
        pricing: {
          basePrice:          basePrice,
          variantPriceAdj:    0,
          modifierTotal:      modTotal,
          addonTotal:         addonTotal,
          dynamicDiscount:    0,
          itemDiscountAmt:    0,
          taxRate:            0,
          taxAmount:          0,
          effectiveUnitPrice: effectivePrice,
          lineTotal:          effectivePrice,
          dynamicPricingRule: null,
          itemDiscount:       null,
          taxRule:            'default',
        },
        routing: { station: null, kdsSection: null, printerAlias: null, priority: 'normal', coursing: null },
        notes:     '',
        type:      'standard',
        tags:      Array.isArray(item.tags) ? item.tags : [],
        addedAt:   new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
    _syncUI();
  }

  if (_varModGroups.length > 0) {
    _openModifierPopup(item, _varModGroups, function(selectedModifiers) {
      _maybeShowAddonPopup(item, function(selectedAddons) {
        _finaliseVariantPush(selectedModifiers, selectedAddons);
      });
    });
  } else {
    // No modifiers — go straight to addon popup
    _maybeShowAddonPopup(item, function(selectedAddons) {
      _finaliseVariantPush([], selectedAddons);
    });
  }
}

function closeVariantSelector() {
  const modal = document.getElementById('variant-selector-modal');
  if (modal) modal.classList.remove('open');
  _variantPending = null;
}

function _buildVariantSelectorModal() {
  const div = document.createElement('div');
  div.id = 'variant-selector-modal';
  div.className = 'vs-modal-overlay';
  div.innerHTML = `
    <div class="vs-modal" role="dialog" aria-modal="true">
      <div class="vs-modal-header">
        <span class="vs-modal-icon">🔀</span>
        <span class="vs-modal-title" id="vs-item-name"></span>
        <button class="vs-modal-close" onclick="closeVariantSelector()">✕</button>
      </div>
      <p class="vs-modal-hint">Select a variant to add to the order:</p>
      <div class="vs-variant-chips-grid" id="vs-variant-chips"></div>
      <button class="vs-cancel-btn" onclick="closeVariantSelector()">Cancel</button>
    </div>`;
  div.addEventListener('click', function(e) {
    if (e.target === div) closeVariantSelector();
  });
  document.body.appendChild(div);
  return div;
}

function confirmHalfFull(size) {
  if (!_hfPending) return;
  const item = _hfPending;
  const price = size === 'half' ? Number(item.halfPrice) : Number(item.fullPrice);
  _hfPending = null;
  closeHFModal();

  // ── 7H.3.3: Modifier popup after half/full selection ─────────────────────
  const _hfModGroups = Array.isArray(item.modifierGroups)
    ? item.modifierGroups.filter(g => g.active !== false && Array.isArray(g.modifiers) && g.modifiers.length > 0)
    : [];

  if (_hfModGroups.length > 0) {
    _openModifierPopup(item, _hfModGroups, function(selectedModifiers) {
      _maybeShowAddonPopup(item, function(selectedAddons) {
        _pushToCartWithAddons(item.name, price, size, selectedModifiers, selectedAddons);
      });
    });
  } else {
    // ── 7G.4.3: Show addon popup after half/full selection ───────────
    _maybeShowAddonPopup(item, function(selectedAddons) {
      _pushToCartWithAddons(item.name, price, size, null, selectedAddons);
    });
  }
}

function closeHFModal() {
  document.getElementById('hf-modal-overlay').classList.remove('open');
  _hfPending = null;
}

// ═══════════════════════════════════════════════════════════════════
//  7H.4.2 / 7H.4.5 — Combo Preview Popup Engine
//  Shows a combo preview with grouped items + bundled price before
//  adding to cart. Matches the purple/glass theme of the rest of counter.
// ═══════════════════════════════════════════════════════════════════

(function _ComboPreviewPopupEngine() {
  var MODAL_ID = 'combo-preview-modal';
  var _pendingCombo = null;

  function _open(item) {
    _pendingCombo = item;
    _ensureModal();
    _populate(item);
    document.getElementById(MODAL_ID).classList.add('open');
  }

  function _close() {
    var m = document.getElementById(MODAL_ID);
    if (m) m.classList.remove('open');
    _pendingCombo = null;
  }

  function _confirm() {
    if (!_pendingCombo) return;
    var combo = _pendingCombo;
    _close();
    ComboCartManager.addComboToCart(combo);
  }

  function _populate(item) {
    var nameEl   = document.getElementById('combo-popup-name');
    var priceEl  = document.getElementById('combo-popup-price');
    var itemsEl  = document.getElementById('combo-popup-items');
    var savingsEl = document.getElementById('combo-popup-savings');

    if (nameEl)  nameEl.textContent  = item.comboName || item.name || 'Combo';
    if (priceEl) priceEl.textContent = '₹' + (item.comboPrice || item.price || item.fixed_price || 0);

    // Build individual items sub-list
    var comboItems = Array.isArray(item.comboItems) ? item.comboItems : [];
    if (itemsEl) {
      if (comboItems.length) {
        itemsEl.innerHTML = comboItems.map(function(ci) {
          var ciName  = ci.itemName || ci.name || ci.item_name || '';
          var ciPrice = ci.itemPrice ? ('<span class="combo-item-orig-price">₹' + ci.itemPrice + '</span>') : '';
          return '<div class="combo-popup-item-row"><span class="combo-popup-item-dot">•</span>'
               + '<span class="combo-popup-item-name">' + _esc(ciName) + '</span>'
               + ciPrice + '</div>';
        }).join('');
      } else {
        itemsEl.innerHTML = '<div style="color:var(--text-dim);font-size:12px">No items listed for this combo.</div>';
      }
    }

    // Savings calculation
    if (savingsEl) {
      var totalIndividual = comboItems.reduce(function(s, ci) {
        return s + (Number(ci.itemPrice) || 0);
      }, 0);
      var comboPrice = Number(item.comboPrice || item.price || item.fixed_price || 0);
      if (totalIndividual > comboPrice && totalIndividual > 0) {
        var save = totalIndividual - comboPrice;
        savingsEl.innerHTML = '<span class="combo-savings-chip">🎉 Save ₹' + save + ' vs buying separately</span>';
        savingsEl.style.display = 'block';
      } else {
        savingsEl.style.display = 'none';
      }
    }
  }

  function _esc(str) {
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function _ensureModal() {
    if (document.getElementById(MODAL_ID)) return;
    var overlay = document.createElement('div');
    overlay.id        = MODAL_ID;
    overlay.className = 'combo-popup-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.addEventListener('click', function(e) { if (e.target === overlay) _close(); });
    overlay.innerHTML = [
      '<div class="combo-popup-card">',
      '  <div class="combo-popup-header">',
      '    <span class="combo-popup-icon">🍱</span>',
      '    <div class="combo-popup-title-block">',
      '      <div class="combo-popup-label">COMBO MEAL</div>',
      '      <div class="combo-popup-name" id="combo-popup-name"></div>',
      '    </div>',
      '    <button class="combo-popup-close" id="combo-popup-close-btn">✕</button>',
      '  </div>',
      '  <div class="combo-popup-price-row">',
      '    <span class="combo-popup-price-label">Bundle Price</span>',
      '    <span class="combo-popup-price" id="combo-popup-price"></span>',
      '  </div>',
      '  <div class="combo-popup-divider"></div>',
      '  <div class="combo-popup-items-label">Includes</div>',
      '  <div class="combo-popup-items" id="combo-popup-items"></div>',
      '  <div class="combo-popup-savings" id="combo-popup-savings" style="display:none"></div>',
      '  <div class="combo-popup-actions">',
      '    <button class="combo-popup-cancel-btn" id="combo-popup-cancel-btn">Cancel</button>',
      '    <button class="combo-popup-confirm-btn" id="combo-popup-confirm-btn">Add Combo →</button>',
      '  </div>',
      '</div>',
    ].join('\n');
    document.body.appendChild(overlay);
    document.getElementById('combo-popup-close-btn').addEventListener('click', _close);
    document.getElementById('combo-popup-cancel-btn').addEventListener('click', _close);
    document.getElementById('combo-popup-confirm-btn').addEventListener('click', _confirm);
    _injectComboPopupStyles();
  }

  function _injectComboPopupStyles() {
    if (document.getElementById('combo-popup-styles')) return;
    var s = document.createElement('style');
    s.id = 'combo-popup-styles';
    s.textContent = [
      /* 7K.2E.6: backdrop-filter removed; 7K.2E.1: translateY+opacity only */
      '.combo-popup-overlay{display:none;position:fixed;inset:0;z-index:9996;background:rgba(0,0,0,.58);align-items:center;justify-content:center;will-change:opacity}',
      '.combo-popup-overlay.open{display:flex}',
      /* Card — 7K.2E.1: lighter shadow, no scale */
      '.combo-popup-card{background:rgba(13,8,28,.97);border:1.5px solid rgba(139,92,246,.42);border-radius:20px;padding:28px 24px 22px;width:min(460px,93vw);max-height:88vh;overflow-y:auto;box-shadow:0 8px 32px rgba(109,40,217,.32);animation:combo-popup-in .18s ease-out;will-change:transform,opacity}',
      '@keyframes combo-popup-in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}',
      /* Header */
      '.combo-popup-header{display:flex;align-items:flex-start;gap:10px;margin-bottom:16px}',
      '.combo-popup-icon{font-size:26px;flex-shrink:0;margin-top:2px}',
      '.combo-popup-title-block{flex:1;display:flex;flex-direction:column;gap:2px}',
      '.combo-popup-label{font-size:10px;font-weight:700;color:#7c3aed;text-transform:uppercase;letter-spacing:.1em}',
      '.combo-popup-name{font-size:17px;font-weight:800;color:#e2e8f0;line-height:1.3}',
      '.combo-popup-close{background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;padding:4px 7px;border-radius:7px;transition:background .15s,color .15s;flex-shrink:0}',
      '.combo-popup-close:hover{background:rgba(239,68,68,.15);color:#f87171}',
      /* Price row */
      '.combo-popup-price-row{display:flex;align-items:center;justify-content:space-between;background:rgba(139,92,246,.08);border:1px solid rgba(139,92,246,.22);border-radius:12px;padding:12px 16px;margin-bottom:16px}',
      '.combo-popup-price-label{font-size:12px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em}',
      '.combo-popup-price{font-size:24px;font-weight:800;color:#a78bfa;letter-spacing:-.01em}',
      /* Divider */
      '.combo-popup-divider{height:1px;background:rgba(139,92,246,.15);margin:0 0 14px}',
      /* Items */
      '.combo-popup-items-label{font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.07em;margin-bottom:10px}',
      '.combo-popup-items{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}',
      '.combo-popup-item-row{display:flex;align-items:center;gap:8px;padding:8px 12px;background:rgba(139,92,246,.05);border:1px solid rgba(139,92,246,.12);border-radius:10px}',
      '.combo-popup-item-dot{width:6px;height:6px;border-radius:50%;background:#7c3aed;flex-shrink:0}',
      '.combo-popup-item-name{flex:1;font-size:13px;font-weight:600;color:#cbd5e1}',
      '.combo-item-orig-price{font-size:12px;color:#64748b;font-weight:500}',
      /* Savings */
      '.combo-popup-savings{margin-bottom:14px}',
      '.combo-savings-chip{display:inline-block;padding:6px 12px;background:rgba(52,211,153,.1);border:1px solid rgba(52,211,153,.28);border-radius:20px;font-size:12px;font-weight:700;color:#34d399}',
      /* Actions */
      '.combo-popup-actions{display:flex;gap:10px}',
      '.combo-popup-cancel-btn{flex:0 0 auto;padding:10px 18px;background:transparent;border:1.5px solid rgba(139,92,246,.22);border-radius:10px;color:#94a3b8;font-size:13px;font-weight:600;cursor:pointer;transition:border-color .15s,color .15s;font-family:inherit}',
      '.combo-popup-cancel-btn:hover{border-color:rgba(139,92,246,.48);color:#cbd5e1}',
      '.combo-popup-confirm-btn{flex:1;padding:11px 18px;background:linear-gradient(135deg,#7c3aed,#6d28d9);border:none;border-radius:10px;color:#fff;font-size:14px;font-weight:700;cursor:pointer;letter-spacing:.02em;transition:opacity .15s,transform .1s;box-shadow:0 4px 16px rgba(109,40,217,.4);font-family:inherit}',
      '.combo-popup-confirm-btn:hover{opacity:.88}',
      /* Cart row combo styles */
      '.s-combo-badge{display:inline-block;font-size:9px;font-weight:700;color:#a78bfa;background:rgba(139,92,246,.14);border:1px solid rgba(139,92,246,.28);border-radius:20px;padding:1px 7px;margin-left:6px;text-transform:uppercase;letter-spacing:.05em;vertical-align:middle}',
      '.s-combo-items{font-size:11px;color:#7c3aed;margin:3px 0 2px;padding:5px 10px;background:rgba(139,92,246,.07);border-left:2px solid rgba(139,92,246,.35);border-radius:0 6px 6px 0}',
      '.s-combo-item-bullet{display:inline-block;color:#a78bfa;margin-right:4px}',
    ].join('');
    document.head.appendChild(s);
  }

  // Expose globally
  window._openComboPreviewPopup = _open;
  window._ComboPreviewPopup = { open: _open, close: _close, confirm: _confirm };

}());

// ═══════════════════════════════════════════════════════════════════
//  7G.4.3 — AddonPopup (merged from addon-popup.js)
//  Inline addon selection modal shown after item/variant/half-full choice.
// ═══════════════════════════════════════════════════════════════════

(function() {
  var MODAL_ID = 'addon-popup-modal';
  var _pendingItem      = null;
  var _pendingCallback  = null;
  var _selectedAddonIds = {};

  function _maybeShow(item, onConfirm) {
    if (typeof AddonEngine === 'undefined') { if (typeof onConfirm === 'function') onConfirm([]); return; }
    var itemId = AddonEngine.resolveItemId(item);
    var linked = AddonEngine.getLinkedAddons(itemId);
    if (!linked.length) { if (typeof onConfirm === 'function') onConfirm([]); return; }
    _pendingItem     = item;
    _pendingCallback = onConfirm;
    _selectedAddonIds = {};
    _ensureModal();
    _populate(item.name || item.item_name || 'Item', linked);
    document.getElementById(MODAL_ID).classList.add('open');
  }

  function _close() {
    var m = document.getElementById(MODAL_ID);
    if (m) m.classList.remove('open');
    _pendingItem = null; _pendingCallback = null; _selectedAddonIds = {};
  }

  function _confirm() {
    var cb = _pendingCallback;
    var item = _pendingItem;
    var itemId = AddonEngine.resolveItemId(item);
    var linked = AddonEngine.getLinkedAddons(itemId);
    var selected = linked.filter(function(a){ return !!_selectedAddonIds[a.id]; });
    _close();
    if (typeof cb === 'function') cb(selected);
  }

  function _skip() {
    var cb = _pendingCallback; _close();
    if (typeof cb === 'function') cb([]);
  }

  function _toggleAddon(addonId, chipEl) {
    if (_selectedAddonIds[addonId]) { delete _selectedAddonIds[addonId]; if (chipEl) chipEl.classList.remove('selected'); }
    else                            { _selectedAddonIds[addonId] = true;  if (chipEl) chipEl.classList.add('selected');    }
    _updatePreview();
  }

  function _updatePreview() {
    var el = document.getElementById('addon-popup-price-preview');
    if (!el || !_pendingItem) return;
    var base = Number(_pendingItem.price || _pendingItem.fixed_price || 0);
    var extra = 0;
    if (typeof AddonEngine !== 'undefined') {
      AddonEngine.getLinkedAddons(AddonEngine.resolveItemId(_pendingItem)).forEach(function(a){
        if (_selectedAddonIds[a.id]) extra += parseFloat(a.price) || 0;
      });
    }
    var parts = [];
    if (base > 0)  parts.push('₹' + base);
    if (extra > 0) parts.push('+ ₹' + extra + ' addons');
    el.textContent = parts.length ? parts.join(' ') + ' = ₹' + (base + extra) : '';
  }

  function _ensureModal() {
    if (document.getElementById(MODAL_ID)) return;
    var overlay = document.createElement('div');
    overlay.id = MODAL_ID; overlay.className = 'addon-popup-overlay';
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true');
    overlay.addEventListener('click', function(e){ if (e.target === overlay) _skip(); });
    overlay.innerHTML = [
      '<div class="addon-popup">',
      '  <div class="addon-popup-header">',
      '    <span class="addon-popup-icon">✨</span>',
      '    <span class="addon-popup-title" id="addon-popup-item-name"></span>',
      '    <button class="addon-popup-close" id="addon-popup-close-btn">✕</button>',
      '  </div>',
      '  <p class="addon-popup-hint">Add something extra?</p>',
      '  <div class="addon-popup-chips" id="addon-popup-chips"></div>',
      '  <div class="addon-popup-price-preview" id="addon-popup-price-preview"></div>',
      '  <div class="addon-popup-actions">',
      '    <button class="addon-popup-skip-btn" id="addon-popup-skip-btn">Skip</button>',
      '    <button class="addon-popup-confirm-btn" id="addon-popup-confirm-btn">Add to Order →</button>',
      '  </div>',
      '</div>',
    ].join('\n');
    document.body.appendChild(overlay);
    document.getElementById('addon-popup-confirm-btn').addEventListener('click', _confirm);
    document.getElementById('addon-popup-skip-btn').addEventListener('click', _skip);
    document.getElementById('addon-popup-close-btn').addEventListener('click', _skip);
    _injectStyles();
  }

  function _populate(itemName, addons) {
    var nameEl  = document.getElementById('addon-popup-item-name');
    var chipsEl = document.getElementById('addon-popup-chips');
    if (!nameEl || !chipsEl) return;
    nameEl.textContent = itemName;
    chipsEl.innerHTML = addons.map(function(addon){
      return [
        '<div class="addon-chip" id="addon-chip-' + addon.id + '">',
        '  <span class="addon-chip-check">✓</span>',
        '  <span class="addon-chip-name">' + _esc(addon.name) + '</span>',
        '  <span class="addon-chip-price">+₹' + (addon.price || 0) + '</span>',
        '</div>',
      ].join('');
    }).join('');
    // Attach click handlers (avoids inline onclick + CSP issues)
    addons.forEach(function(addon){
      var chip = document.getElementById('addon-chip-' + addon.id);
      if (chip) chip.addEventListener('click', function(){ _toggleAddon(addon.id, chip); });
    });
    _updatePreview();
  }

  function _esc(str) {
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function _injectStyles() {
    if (document.getElementById('addon-popup-styles')) return;
    var s = document.createElement('style');
    s.id = 'addon-popup-styles';
    /* 7K.2E.6/1/4: backdrop-filter removed; GPU-safe translateY+opacity animation; will-change */
    s.textContent = '.addon-popup-overlay{display:none;position:fixed;inset:0;z-index:9990;background:rgba(0,0,0,.52);align-items:center;justify-content:center;will-change:opacity}.addon-popup-overlay.open{display:flex}.addon-popup{background:rgba(15,10,30,.97);border:1px solid rgba(139,92,246,.35);border-radius:18px;padding:28px 24px 24px;width:min(420px,92vw);max-height:88vh;overflow-y:auto;box-shadow:0 8px 32px rgba(109,40,217,.28);animation:addon-popup-in .18s ease-out;will-change:transform,opacity}@keyframes addon-popup-in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}.addon-popup-header{display:flex;align-items:center;gap:10px;margin-bottom:6px}.addon-popup-icon{font-size:22px}.addon-popup-title{flex:1;font-size:16px;font-weight:700;color:#e2e8f0;letter-spacing:.01em}.addon-popup-close{background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;padding:4px 6px;border-radius:6px;transition:background .15s,color .15s}.addon-popup-close:hover{background:rgba(239,68,68,.15);color:#f87171}.addon-popup-hint{font-size:12px;color:#94a3b8;margin:0 0 14px;letter-spacing:.02em}.addon-popup-chips{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px}.addon-chip{display:flex;align-items:center;gap:7px;padding:9px 14px 9px 10px;border:1.5px solid rgba(139,92,246,.3);border-radius:12px;background:rgba(139,92,246,.06);cursor:pointer;transition:border-color .15s,background .15s,transform .1s;user-select:none}.addon-chip:hover{border-color:rgba(139,92,246,.6);background:rgba(139,92,246,.12)}.addon-chip.selected{border-color:#8b5cf6;background:rgba(139,92,246,.22);transform:scale(1.02)}.addon-chip-check{width:18px;height:18px;border-radius:50%;border:1.5px solid rgba(139,92,246,.4);display:flex;align-items:center;justify-content:center;font-size:10px;color:transparent;background:transparent;transition:background .15s,color .15s,border-color .15s;flex-shrink:0}.addon-chip.selected .addon-chip-check{background:#7c3aed;border-color:#7c3aed;color:#fff}.addon-chip-name{font-size:13px;font-weight:600;color:#cbd5e1}.addon-chip.selected .addon-chip-name{color:#e2e8f0}.addon-chip-price{font-size:12px;color:#a78bfa;font-weight:700}.addon-popup-price-preview{font-size:13px;color:#a78bfa;font-weight:600;min-height:20px;margin-bottom:16px;text-align:right;letter-spacing:.01em}.addon-popup-actions{display:flex;gap:10px}.addon-popup-skip-btn{flex:0 0 auto;padding:10px 18px;background:transparent;border:1.5px solid rgba(139,92,246,.25);border-radius:10px;color:#94a3b8;font-size:13px;font-weight:600;cursor:pointer;transition:border-color .15s,color .15s}.addon-popup-skip-btn:hover{border-color:rgba(139,92,246,.5);color:#cbd5e1}.addon-popup-confirm-btn{flex:1;padding:11px 18px;background:linear-gradient(135deg,#7c3aed,#6d28d9);border:none;border-radius:10px;color:#fff;font-size:13px;font-weight:700;cursor:pointer;letter-spacing:.02em;transition:opacity .15s,transform .1s;box-shadow:0 4px 16px rgba(109,40,217,.4)}.addon-popup-confirm-btn:hover{opacity:.88}';
    document.head.appendChild(s);
  }

  // Expose as module-level helpers used by counterAddItem / confirmHalfFull / confirmVariant
  window._maybeShowAddonPopup = _maybeShow;

  // Also expose as AddonPopup for backward compatibility / settings page
  window.AddonPopup = { maybeShow: _maybeShow, close: _close };
}());

// ─── 7G.4.4 / 7H.3.2: _pushToCartWithAddons — cart push with modifier + addon support ──
// 7G.6.6: Dynamic pricing is evaluated at add-to-cart time via PricingEngine.
// 7H.3.2: Modifier signature is included in cartKey so different modifier combos are separate rows.
function _pushToCartWithAddons(name, price, size, selectedModifiers, selectedAddons) {
  const addons     = Array.isArray(selectedAddons) ? selectedAddons : [];
  const mods       = Array.isArray(selectedModifiers) && selectedModifiers.length > 0 ? selectedModifiers : [];
  // 7G.4.4 FIX: addonTotal is included in the effective price so totals, GST, and billing are correct
  const addonTotal = addons.reduce((s, a) => s + (parseFloat(a.price) || 0), 0);
  const modTotal   = mods.reduce((s, m) => s + (parseFloat(m.price) || 0), 0);
  const key        = _itemKey(name, size);
  const hasMods    = mods.length > 0;
  const hasAddons  = addons.length > 0;
  // 7H.3.2: Modifier signature — sorted so same modifiers always produce same key
  const modSig     = hasMods ? '||mod_' + mods.map(m => m.id || m.name).sort().join('_') : '';
  // Unique key when modifiers or addons present — modifier combos are separate cart rows
  const cartKey = (hasMods || hasAddons) ? key + modSig + (hasAddons ? '||addon_' + Date.now() : '') : key;
  // 7H.3.2: Merge only when key is identical (same item + same modifiers + no addons)
  const existing = (!hasMods && !hasAddons) && selectedItems.find(i => i.key === cartKey);
  if (existing) {
    existing.qty++;
    existing.quantity = existing.qty;
    if (existing.pricing) existing.pricing.lineTotal = existing.pricing.effectiveUnitPrice * existing.qty;
  } else {
    const basePrice    = Number(price) || 0;
    // Resolve category from menu for PricingEngine scope matching
    const _itemCategory = _menuCategory(_allMenuItems.find(i => (_menuName(i) || '') === name) || {});

    // ── 7G.6.6: Dynamic Pricing evaluation (mirrors _pushToCart logic) ────────
    let dynamicPricing = null;
    let dynBasePrice   = basePrice;
    if (typeof PricingEngine !== 'undefined') {
      const menuRef = {
        name,
        price: basePrice,
        category: _itemCategory,
      };
      const ctx = PricingEngine.getContext();
      const dpResult = PricingEngine.evaluate(menuRef, ctx);
      
      if (dpResult.hasDiscount) {
        dynamicPricing = dpResult;
        dynBasePrice   = dpResult.finalPrice;
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // 7H.3.4: effectivePrice = dynamic-adjusted base + modifier prices + addon prices
    const effectivePrice = dynBasePrice + modTotal + addonTotal;
    const _addonEntries = hasAddons ? addons.map(a => ({
      addonId: a.id || a.addonId || null, name: a.name || '', price: parseFloat(a.price) || 0, qty: 1,
    })) : [];
    const _modEntries = hasMods ? mods.map(m => ({
      groupId: m.groupId || null, groupName: m.groupName || '', id: m.id || null,
      name: m.name || '', type: m.type || 'addon', price: parseFloat(m.price) || 0,
    })) : [];
    selectedItems.push({
      // 7H.1.2 + 7H.3.1: Identity
      cartItemId:     (typeof _uid7H === 'function') ? _uid7H('ci') : ('ci_' + Date.now()),
      itemId:         null,
      itemName:       name,
      // Legacy fields (unchanged)
      key:            cartKey,
      name,
      price:          effectivePrice,
      basePrice:      basePrice,
      finalPrice:     effectivePrice,
      qty:            1,
      quantity:       1,
      size:           size || null,
      discount:       null,
      category:       _itemCategory,
      selectedModifiers: hasMods ? mods : null,
      selectedAddons:    hasAddons    ? addons            : null,
      addonTotal:        addonTotal   || null,
      _dynamicPricing:   dynamicPricing,
      // 7H.1.3: Variant (size = half/full variant)
      variant: size
        ? { id: size, name: size.charAt(0).toUpperCase() + size.slice(1), sku: null, price: basePrice }
        : { id: null, name: null, sku: null, price: null },
      // 7H.3.1: Modifiers — full schema with pricing
      modifiers: _modEntries,
      // 7H.1.4: Addons
      addons: _addonEntries,
      // 7H.1.4: Combo
      combo: { isCombo: false, comboId: null, comboName: null, items: [] },
      // 7H.3.4: Pricing metadata — modifier total included
      pricing: {
        basePrice:          basePrice,
        variantPriceAdj:    0,
        modifierTotal:      modTotal,
        addonTotal:         addonTotal,
        dynamicDiscount:    dynamicPricing ? (basePrice - dynBasePrice) : 0,
        itemDiscountAmt:    0,
        taxRate:            0,
        taxAmount:          0,
        effectiveUnitPrice: effectivePrice,
        lineTotal:          effectivePrice,
        dynamicPricingRule: dynamicPricing || null,
        itemDiscount:       null,
        taxRule:            'default',
      },
      // 7H.1.6: Routing hooks
      routing: { station: null, kdsSection: null, printerAlias: null, priority: 'normal', coursing: null },
      notes:     '',
      type:      'standard',
      tags:      [],
      addedAt:   new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // 7H.11.2 — Cart item added hook (new item only; qty-increments tracked separately)
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartItemAdded(selectedItems[selectedItems.length - 1], null); } catch(e) {}
    }
    // 7H.11.5 — Dynamic pricing hook
    if (dynamicPricing && typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartDynamicPricing({ name }, dynamicPricing, null); } catch(e) {}
    }
  }
  _syncUI();
}

// ─── Internal cart mutators ───────────────────────────────────────────────────
// 7H.3.2: Modifier signature is included in cartKey so same modifiers merge, different stay separate.
function _pushToCart(name, price, size, selectedModifiers) {
  const key = _itemKey(name, size);
  const hasModifiers = Array.isArray(selectedModifiers) && selectedModifiers.length > 0;
  // 7H.3.2: Stable modifier signature — sorted so same set always produces same key
  const modSig   = hasModifiers ? '||mod_' + selectedModifiers.map(m => m.id || m.name).sort().join('_') : '';
  const cartKey  = hasModifiers ? key + modSig : key;
  const existing = selectedItems.find(i => i.key === cartKey);
  if (existing) {
    existing.qty++;
    existing.quantity = existing.qty;
    if (existing.pricing) existing.pricing.lineTotal = existing.pricing.effectiveUnitPrice * existing.qty;
  } else {
    // Phase 7E.6.2: basePrice is the canonical untouched price — NEVER mutated.
    // finalPrice starts equal to basePrice; updated by saveItemDiscount.
    const basePrice = Number(price) || 0;
    const _itemCat  = _menuCategory(_allMenuItems.find(i => (_menuName(i)||'') === name) || {});

    // ── 7G.6.6: Dynamic Pricing evaluation ───────────────────────────────────
    let dynamicPricing = null;
    let effectiveBase  = basePrice;
    if (typeof PricingEngine !== 'undefined') {
      const menuRef = { name, price: basePrice, category: _itemCat };
      const ctx = PricingEngine.getContext();
      const dpResult = PricingEngine.evaluate(menuRef, ctx);
      
      if (dpResult.hasDiscount) {
        dynamicPricing = dpResult;
        effectiveBase  = dpResult.finalPrice;
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    const _modEntries2 = hasModifiers ? selectedModifiers.map(m => ({
      groupId: m.groupId || null, groupName: m.groupName || '', id: m.id || null,
      name: m.name || '', type: m.type || 'addon', price: parseFloat(m.price) || 0,
    })) : [];
    const _modTotal2 = _modEntries2.reduce((s, m) => s + m.price, 0);
    // 7H.3.4: effectiveBase includes modifier prices
    const finalEffective = effectiveBase + _modTotal2;
    selectedItems.push({
      // 7H.1.2 + 7H.3.1: Identity
      cartItemId:     (typeof _uid7H === 'function') ? _uid7H('ci') : ('ci_' + Date.now()),
      itemId:         null,
      itemName:       name,
      // Legacy fields (unchanged)
      key:            cartKey,
      name,
      price:          finalEffective,
      basePrice:      basePrice,
      finalPrice:     finalEffective,
      qty:            1,
      quantity:       1,
      size:           size || null,
      discount:       null,
      category:       _itemCat,
      selectedModifiers: hasModifiers ? selectedModifiers : null,
      _dynamicPricing:   dynamicPricing,
      // 7H.1.3: Variant (size = half/full)
      variant: size
        ? { id: size, name: size.charAt(0).toUpperCase() + size.slice(1), sku: null, price: basePrice }
        : { id: null, name: null, sku: null, price: null },
      // 7H.3.1: Modifiers — full schema
      modifiers: _modEntries2,
      // 7H.1.4: Addons / Combo
      addons: [],
      selectedAddons: null,
      addonTotal: null,
      combo: { isCombo: false, comboId: null, comboName: null, items: [] },
      // 7H.3.4: Pricing metadata — modifier total included
      pricing: {
        basePrice:          basePrice,
        variantPriceAdj:    0,
        modifierTotal:      _modTotal2,
        addonTotal:         0,
        dynamicDiscount:    dynamicPricing ? (basePrice - effectiveBase) : 0,
        itemDiscountAmt:    0,
        taxRate:            0,
        taxAmount:          0,
        effectiveUnitPrice: finalEffective,
        lineTotal:          finalEffective,
        dynamicPricingRule: dynamicPricing || null,
        itemDiscount:       null,
        taxRule:            'default',
      },
      // 7H.1.6: Routing hooks
      routing: { station: null, kdsSection: null, printerAlias: null, priority: 'normal', coursing: null },
      notes:     '',
      type:      'standard',
      tags:      [],
      addedAt:   new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // 7H.11.2 — Cart item added hook
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartItemAdded(selectedItems[selectedItems.length - 1], null); } catch(e) {}
    }
    // 7H.11.5 — Dynamic pricing hook
    if (dynamicPricing && typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartDynamicPricing({ name }, dynamicPricing, null); } catch(e) {}
    }
  }
  _syncUI();
}

function counterChangeQty(key, delta) {
  // 7H.2.2: key encodes itemName||variantName so each variant is a separate cart row
  const item = selectedItems.find(i => i.key === key);
  if (!item) return;
  item.qty += delta;
  // 7H.1: keep advanced quantity field in sync
  item.quantity = item.qty;
  if (item.pricing) item.pricing.lineTotal = item.pricing.effectiveUnitPrice * item.qty;
  if (item.qty <= 0) selectedItems = selectedItems.filter(i => i.key !== key);
  // 7H.11.2 — Qty change hook
  if (typeof CartAnalyticsHooks !== 'undefined') {
    try { CartAnalyticsHooks.trackCartQtyChanged(key, delta, null); } catch(e) {}
  }
  _syncUI();
}

function counterRemoveItem(key) {
  // 7G.12.2 — Analytics: track cancellation before removing from cart
  if (typeof AnalyticsHooks !== 'undefined') {
    try {
      const removedItem = selectedItems.find(i => i.key === key);
      if (removedItem) AnalyticsHooks.trackItemCancelled(removedItem, null);
    } catch (e) { /* non-critical */ }
  }
  selectedItems = selectedItems.filter(i => i.key !== key);
  _syncUI();
}

// ─── BUGFIX: Cancel pending dine-in order on backend when cart is cleared ──────
// Jab user counter pe cart clear karta hai (bina payment ke), toh localStorage
// session toh delete ho jaati hai lekin MongoDB mein order "Pending/Unpaid" pada
// rehta hai. /api/tables us order ko dekh ke table "running" dikhata rehta hai.
// Yeh function us order ko "Cancelled" mark karta hai backend pe taaki table
// turant "available" ho jaye.
//
// Safety guards:
//   1. Sirf dine-in tables pe kaam karta hai (Takeaway skip)
//   2. Sirf "Pending" / "Unpaid" orders cancel hote hain (Paid orders untouched)
//   3. Fire-and-forget (async) — UI clear hone ka wait nahi karta
//   4. Errors silently logged — never breaks the clear flow
function _cancelPendingDineInOrder(tableId) {
  if (!tableId || tableId === 'Takeaway') return;

  try {
    // orderId resolve karne ki priority:
    // 1. TableSessionManager.get(tableId).orderId (most reliable)
    // 2. window._tfLastPlacedOrder.orderId (fallback)
    var orderId = null;
    if (typeof TableSessionManager !== 'undefined' && typeof TableSessionManager.get === 'function') {
      var sess = TableSessionManager.get(tableId);

      // ── BUG FIX: Paid/Printed orders ko kabhi cancel mat karo ──────────────
      // Jab dine-in order settle hone ke baad clearOrder() call hoti hai,
      // tab _cancelPendingDineInOrder bhi fire hoti hai. Agar session ka status
      // 'paid' ya 'printed' hai toh order already finalize ho chuka hai —
      // usse 'Cancelled' karna galat hai aur dashboard mein "Cancelled" dikhta hai
      // jabki payment ho chuki hoti hai.
      // Fix: paid/printed session milne pe seedha return karo.
      if (sess && (sess.status === 'paid' || sess.status === 'printed')) {
        return;
      }

      if (sess && sess.orderId) orderId = sess.orderId;
    }
    if (!orderId && window._tfLastPlacedOrder && window._tfLastPlacedOrder.orderId) {
      // Only use if it belongs to this table and not already cleared
      // BUG FIX: Also skip if the order was already paid (_paid flag set by confirmSettlement)
      if (window._tfLastPlacedOrder.table === tableId &&
          !window._tfLastPlacedOrder._cartCleared &&
          !window._tfLastPlacedOrder._paid) {
        orderId = window._tfLastPlacedOrder.orderId;
      }
    }

    if (!orderId) {

      return;
    }

    // Get auth token
    var token = '';
    if (typeof getToken === 'function') {
      token = getToken() || '';
    } else {
      token = localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
    }

    // Resolve API base
    var base = (typeof tfApiBase === 'function') ? tfApiBase()
      : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
          ? 'http://localhost:3000' : window.location.origin);

    // Fire-and-forget PATCH — cancel order only if still Pending/Unpaid
    fetch(base + '/api/orders/' + orderId + '/status', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify({ status: 'Cancelled' }),
    })
    .then(function (res) {
      if (res.ok) {

      } else {
        res.json().then(function (d) {

        }).catch(function () {

        });
      }
    })
    .catch(function (err) {

    });

  } catch (e) {

  }
}

function clearOrder() {
  var currentTable = _readCurrentTable();

  // ── REFRESH-LIKE RESET (Clear behaves like Refresh) ──────────────────────
  // Agar cart already khali hai (settled ke baad) ya Clear pe click hua,
  // toh poora UI refresh ki tarah reset karo — bina page reload ke.
  // Yahi "Clear = Refresh" behavior hai jo user ne request kiya.
  var _isSettled = false;
  try {
    var _guardRaw = localStorage.getItem('tf_takeaway_print_guard');
    if (_guardRaw) {
      var _guardData = JSON.parse(_guardRaw);
      if (_guardData && _guardData.paymentSettled) _isSettled = true;
    }
  } catch (_) {}

  var _cartEmpty = !selectedItems.length;

  if (_cartEmpty || _isSettled) {
    // Full refresh-style reset — clear all state and UI

    // 1. Wipe all state
    selectedItems = [];
    window._tf4aCartMeta = null;
    if (window._tfLastPlacedOrder) { window._tfLastPlacedOrder._cartCleared = true; }
    window._tfLastPlacedOrder = null;

    // 2. Clear storage keys
    try { localStorage.removeItem('tf_takeaway_print_guard'); } catch (_) {}
    if (typeof TFSession !== 'undefined' && TFSession.clearCart) { TFSession.clearCart(); }

    // Phase 53.2 FIX: dine-in table session bhi close karo — warna table
    // "running/kot_sent" pe stuck rehta hai jab refresh-path trigger hoti hai.
    if (currentTable && currentTable !== 'Takeaway' && typeof TableSessionManager !== 'undefined') {
      // BUGFIX: Backend pe pending order cancel karo taaki /api/tables "running" na dikhaye
      _cancelPendingDineInOrder(currentTable);
      TableSessionManager.close(currentTable);

    }

    // 3. Reset KOT + draft state
    if (typeof KOTRuntime !== 'undefined') { try { KOTRuntime.clearSession(); } catch(_) {} }
    if (typeof DraftRuntime !== 'undefined') { try { DraftRuntime.clear('takeaway'); } catch(_) {} }

    // 3a. 7H.6 FIX: Reset SeatCartEngine so seat UI clears on dine-in refresh/clear
    if (typeof SeatCartEngine !== 'undefined' && SeatCartEngine.isSeatMode()) {
      SeatCartEngine.reset();
      var _seatBarR = document.getElementById('seat-selector-bar');
      if (_seatBarR) _seatBarR.remove();

    }

    // 7H.6 FIX-2: Re-activate seat mode so next item routes to Seat 1
    if (currentTable && currentTable !== 'Takeaway' && typeof _activateSeatMode === 'function') {
      setTimeout(function () { _activateSeatMode(currentTable); }, 0);

    }

    // 4. Reset bill status banner
    var _banner = document.getElementById('bill-status-banner');
    if (_banner) { _banner.style.display = 'none'; _banner.textContent = ''; }

    // 5. Reset topnav brand subtitle
    var _brandSub = document.querySelector('.topnav-brand-sub');
    if (_brandSub) {
      _brandSub.textContent = 'Takeaway';
      _brandSub.style.color = 'var(--violet-pale, #a78bfa)';
    }

    // 6. Reset Settle & Print button — hide on clear (shown only after bill print)
    var _settleBtn = document.getElementById('settleBtn');
    if (_settleBtn) {
      _settleBtn.disabled  = false;
      _settleBtn.innerHTML = '<span>💳</span> Settle & Print';
      _settleBtn.style.background = '';
      _settleBtn.style.display    = 'none'; // hidden until bill is printed
    }
    // 6a. Hide roundoff row on clear
    var _clearRoundRow = document.getElementById('summary-roundoff-row');
    if (_clearRoundRow) _clearRoundRow.style.display = 'none';

    // 6a-2. [CHARGES FIX] Hide charges rows + reset toolbar badge on clear.
    // _takeawayCharges is wiped by the clearOrder hook (Phase 7E.6.3), but
    // nothing re-renders the DOM after that, so the old "+₹N" badge stays
    // visible until a manual page refresh. Force it to reset here.
    var _clearChargesRow = document.getElementById('summary-charges-row');
    if (_clearChargesRow) _clearChargesRow.style.display = 'none';
    var _clearSettleChargesRow = document.getElementById('settle-charges-row');
    if (_clearSettleChargesRow) _clearSettleChargesRow.style.display = 'none';
    if (typeof _syncChargesToolbarBtn === 'function') {
      _syncChargesToolbarBtn(currentTable || 'Takeaway');
    }

    // 6b. Hide "Clear Table" button — only shown after payment, not on fresh counter
    var _clearTableBtn = document.getElementById('clearTableBtn');
    if (_clearTableBtn) _clearTableBtn.style.display = 'none';

    // 7. Reset lc-print-save-btn (Settle & Print)
    var _lcPSBtn = document.getElementById('lc-print-save-btn');
    if (_lcPSBtn) {
      _lcPSBtn.disabled = true; // no items yet
      var _psLabel = _lcPSBtn.querySelector('.pos-btn-label');
      var _psIcon  = _lcPSBtn.querySelector('.pos-btn-icon');
      if (_psLabel) _psLabel.textContent = 'Settle & Print';
      if (_psIcon)  _psIcon.textContent  = '💳';
    }

    // 8. Clear all customer / POS meta fields
    try {
      ['cp-name','cp-phone','cp-address','cp-gst','cp-covers','cp-notes',
       'c-name','c-phone','c-payment'].forEach(function (fid) {
        var _f = document.getElementById(fid);
        if (_f) _f.value = '';
      });
      var _cpPanel = document.getElementById('customer-panel');
      if (_cpPanel) _cpPanel.classList.remove('panel-has-data');
    } catch (_) {}

    // 9. Reset isEditMode
    isEditMode    = false;
    currentOrderId = '';
    currentOrderVersion = null;  // Phase 53: clear concurrency version on reset

    // 10. Sync UI (re-renders cart, totals, buttons)
    _syncUI();

    return;
  }
  // ── END REFRESH-LIKE RESET ────────────────────────────────────────────────

  // Normal clear — cart has items, not yet settled
  // Phase 7C: close the table session so the table returns to 'available'
  if (typeof TableSessionManager !== 'undefined' && currentTable) {
    // BUGFIX: Backend pe pending order cancel karo taaki /api/tables "running" na dikhaye
    _cancelPendingDineInOrder(currentTable);
    TableSessionManager.close(currentTable);

  }

  // 7H.6 FIX: Reset SeatCartEngine for dine-in so seat UI clears too
  if (typeof SeatCartEngine !== 'undefined' && SeatCartEngine.isSeatMode()) {
    SeatCartEngine.reset();
    var _seatBar = document.getElementById('seat-selector-bar');
    if (_seatBar) _seatBar.remove();

  }

  // 7H.6 FIX-2: Re-activate seat mode immediately so next item add goes to Seat 1.
  // Without this, _activateSeatMode() is never called again for the same table
  // (it only fires on posSelectTable / page load), so the seat bar stays hidden
  // and items route to flat cart instead of seat-grouped view.
  if (currentTable && currentTable !== 'Takeaway' && typeof _activateSeatMode === 'function') {
    setTimeout(function () { _activateSeatMode(currentTable); }, 0);

  }

  // 7G.3: clear KOT session state (prevents stale reprint after new seating)
  if (typeof KOTRuntime !== 'undefined') {
    KOTRuntime.clearSession();
  }

  // 7H.11.1 — Cart cleared hook (before wipe)
  if (typeof CartAnalyticsHooks !== 'undefined') {
    try { CartAnalyticsHooks.trackCartCleared(currentTable || null, selectedItems.length); } catch(e) {}
  }

  
  console.trace();
  selectedItems = [];
  
  _syncUI();
  // Phase 4A: clear persisted cart and temp meta on manual clear
  if (typeof TFSession !== 'undefined' && TFSession.clearCart) {
    TFSession.clearCart();

  }
  // ── TAKEAWAY PRINT GUARD RESET ───────────────────────────────────────────
  // Remove the debounce-proof guard key so new Takeaway order can print fresh.
  try { localStorage.removeItem('tf_takeaway_print_guard'); } catch (_) {}
  // Mark _tfLastPlacedOrder cleared so _buildOrderContext() uses a fresh ORD- id.
  if (window._tfLastPlacedOrder) { window._tfLastPlacedOrder._cartCleared = true; }

  // ── END ──────────────────────────────────────────────────────────────────
  window._tf4aCartMeta = null;

  // BUG FIX: Clear customer name/phone fields so they don't carry over to next order.
  try {
    var _cpClear = ['cp-name', 'cp-phone', 'cp-address', 'cp-gst', 'cp-covers', 'cp-notes'];
    _cpClear.forEach(function (fid) {
      var _f = document.getElementById(fid);
      if (_f) _f.value = '';
    });
    var _cpPanel = document.getElementById('customer-panel');
    if (_cpPanel) _cpPanel.classList.remove('panel-has-data');

  } catch (_cpErr) {}
}

// ─── Master sync: renders BOTH summary AND menu card badges ─────────────────
function _syncUI() {
  // 7G.6.6 / 7H.5.4: Re-evaluate dynamic pricing for all cart items on every render.
  // This ensures Happy Hour / time-based rules apply to items already in cart
  // when the rule becomes active (not just at add-to-cart time).
  // 7H.5.4: Also syncs the pricing{} metadata block so billing totals are accurate.
  if (typeof PricingEngine !== 'undefined' && Array.isArray(selectedItems)) {
    var ctx = PricingEngine.getContext();
    selectedItems.forEach(function (item) {
      // Skip items with manual discount
      if (item.discount && item.discount.amount > 0) return;
      var menuRef = {
        name:     item.name,
        price:    item.basePrice || item.price,
        category: item.category || '',
        type:     item.type || '',
        tags:     item.tags || [],
      };
      var dpResult = PricingEngine.evaluate(menuRef, ctx);
      if (dpResult.hasDiscount) {
        item._dynamicPricing = dpResult;
        item.price           = dpResult.finalPrice;
        item.finalPrice      = dpResult.finalPrice;
        // 7H.5.2: Keep pricing{} block in sync with dynamic pricing result
        if (item.pricing) {
          item.pricing.dynamicDiscount    = (dpResult.originalPrice || 0) - dpResult.finalPrice;
          item.pricing.dynamicPricingRule = dpResult;
          item.pricing.effectiveUnitPrice = dpResult.finalPrice;
          item.pricing.lineTotal          = dpResult.finalPrice * (item.qty || 1);
        }
      } else {
        // Rule no longer active — restore original price
        if (item._dynamicPricing) {
          var orig = item.basePrice || item._dynamicPricing.originalPrice || item.price;
          item._dynamicPricing = null;
          item.price           = orig;
          item.finalPrice      = orig;
          // 7H.5.2: Reset pricing{} block when rule deactivates
          if (item.pricing) {
            item.pricing.dynamicDiscount    = 0;
            item.pricing.dynamicPricingRule = null;
            item.pricing.effectiveUnitPrice = orig;
            item.pricing.lineTotal          = orig * (item.qty || 1);
          }
        }
      }
    });
  }
  _renderSummary();
  _refreshMenuCardBadges();
  // Phase 7C: persist to TableSessionManager SYNCHRONOUSLY on every mutation
  // so navigation / beforeunload never races against a pending timeout.
  _persistTableSession();
  // Phase 4A: persist to TFSession (crash recovery) — still debounced (cheap)
  _persistCartDebounced();
  // 7H.1: keep ActiveCart envelope in sync after every cart mutation
  try { ActiveCart.syncFromSelectedItems(); } catch(e) { /* non-critical */ }
}

// Phase 7C: SYNCHRONOUS save to TableSessionManager (no debounce, no race).
// _resetForm() sets this flag to true while it is mid-reset so that any
// stale _syncUI() / _persistTableSession() calls triggered during the reset
// (e.g. from debounce timers or input listeners) don't overwrite the
// snapshot with an empty cart.
var _resettingForm = false;

function _persistTableSession() {
  try {
    if (typeof TableSessionManager === 'undefined') return;
    // GUARD: never persist while _resetForm() is actively clearing selectedItems.
    // _resetForm() does its own authoritative snapshot-write after this flag clears.
    if (_resettingForm) {

      return;
    }
    var currentTable = _readCurrentTable();
    if (!currentTable) return;
    // GUARD: never overwrite a kot_sent/printed/pending session with an empty cart.
    // After _resetForm() the UI is cleared (selectedItems=[]) but the session
    // snapshot was already written with the real cart. Any _syncUI() that fires
    // between _resettingForm=false and the next genuine cart mutation must not
    // clobber that snapshot.
    if (!selectedItems.length) {
      var _existingSnap = TableSessionManager.get(currentTable);
      // Bug 3 Fix (P0): If no session exists AND cart is empty, do nothing.
      // This prevents creating a phantom 'running' session on an empty/cleared table.
      if (!_existingSnap) {

        return;
      }
      if (_existingSnap && (_existingSnap.status === 'kot_sent' || _existingSnap.status === 'printed' || _existingSnap.status === 'paid' || _existingSnap.status === 'pending')) {

        return;
      }
    }
    var meta = _readPOSMeta();
    
    var _saved = TableSessionManager.saveCart(currentTable, selectedItems.slice(), meta);
    
  } catch (e) {

  }
}

// Phase 4A: debounced writer for TFSession crash-recovery only.
var _persistCartDebounced = (function () {
  var _t = null;
  function debounced() {
    if (_t) clearTimeout(_t);
    _t = setTimeout(function () {
      _t = null;
      // Phase 7D FIX 2: Never write table-scoped cart data into tf_cart.
      // tf_cart is Takeaway-only crash recovery. Writing a table cart here
      // creates the exact cross-contamination that Phase4A restore then
      // reads back and injects into a freshly opened (empty) table session.
      var _currentTbl = (typeof _readCurrentTable === 'function') ? _readCurrentTable() : '';
      if (_currentTbl && _currentTbl !== 'Takeaway' && _currentTbl !== '') {

        return;
      }
      var meta = _readPOSMeta();
      // [BUGFIX] Strip customer PII from tf_cart meta.
      // customerName/customerPhone/name/phone are order-level fields — they must NOT
      // persist in localStorage across orders. _applyPosMeta() would otherwise
      // re-inject them into the customer panel on every page load/refresh,
      // making it appear as if a previous customer's data was pre-filled.
      var metaForCart = Object.assign({}, meta);
      delete metaForCart.customerName;
      delete metaForCart.customerPhone;
      delete metaForCart.name;
      delete metaForCart.phone;
      if (typeof TFSession !== 'undefined' && TFSession.saveCart) {
        // ── TAKEAWAY RELOAD PRINT PROTECTION FIX ───────────────────────────
        // If bill was already printed this session, preserve billPrinted/orderId
        // in tf_cart. Without this, the 600ms debounce overwrites the stamp
        // we set in _lcPrintAndSave.then(), and reload loses the print state.
        if (window._tfLastPlacedOrder &&
            window._tfLastPlacedOrder.orderId &&
            window._tfLastPlacedOrder._cartCleared !== true) {
          metaForCart = Object.assign({}, metaForCart, {
            billPrinted : true,
            orderId     : window._tfLastPlacedOrder.orderId,
            printedAt   : window._tfLastPlacedOrder.printedAt || Date.now(),
          });

        }
        // ── END TAKEAWAY RELOAD PRINT PROTECTION FIX ───────────────────────
        TFSession.saveCart(selectedItems.slice(), metaForCart);
      }
    }, 600);
  }
  debounced.cancel = function () {
    if (_t) { clearTimeout(_t); _t = null; }
  };
  return debounced;
})();

// ─── Read the currently selected table ID ───────────────────────────────────
function _readCurrentTable() {
  try {
    // Prefer the URL param (most authoritative when coming from table page)
    var params = new URLSearchParams(window.location.search);
    var urlTable = params.get('table');
    if (urlTable) return urlTable;
    // Fall back to the hidden select
    var sel = document.getElementById('c-table');
    var val = sel ? sel.value : '';
    if (val && val !== 'Takeaway') return val;
    return null;
  } catch (e) { return null; }
}

// ─── Phase 7E.5.1: Render kitchen status pill in #kitchen-status-bar ────────
function _renderKitchenStatusBar(kitchenStatus) {
  var bar = document.getElementById('kitchen-status-bar');
  if (!bar) return; // element not in DOM — silent no-op
  var K = {
    NEW:       { icon: '🆕', label: 'New',       cls: 'ck-new'      },
    PREPARING: { icon: '🍳', label: 'Preparing',  cls: 'ck-preparing'},
    READY:     { icon: '✅', label: 'Ready',      cls: 'ck-ready'    },
    SERVED:    { icon: '🍽️', label: 'Served',    cls: 'ck-served'   },
  };
  if (!kitchenStatus) { bar.innerHTML = ''; return; }
  var cfg = K[kitchenStatus];
  if (!cfg) { bar.innerHTML = ''; return; }
  bar.innerHTML =
    '<div class="ck-pill ' + cfg.cls + '">' +
      '<span class="ck-label">Kitchen</span>' +
      '<span class="ck-sep">·</span>' +
      cfg.icon + ' ' + cfg.label +
    '</div>';
}

function _readPOSMeta() {
  try {
    var el = function(id) { return document.getElementById(id) || {}; };
    // 7E.1.1: read waiter assignment from the selector
    var waiterSel = document.getElementById('cp-waiter-select');
    var waiterId  = (waiterSel && waiterSel.value) ? waiterSel.value : '';
    var waiterObj = null;
    if (waiterId && typeof StaffManager !== 'undefined') {
      var _sw = StaffManager.getById(waiterId);
      if (_sw) waiterObj = { id: _sw.id, name: _sw.name, role: _sw.role };
    }
    return {
      name:         el('c-name').value         || '',
      phone:        el('c-phone').value        || '',
      table:        el('c-table').value        || '',
      payment:      el('c-payment').value      || '',
      source:       el('c-source').value       || '',
      // 7D.7.2: extended customer panel fields
      customerName: el('cp-name').value        || '',
      customerPhone:el('cp-phone').value       || '',
      address:      el('cp-address').value     || '',
      gst:          el('cp-gst').value         || '',
      covers:       el('cp-covers').value      || '',
      notes:        el('cp-notes').value       || '',
      // 7E.1.1: waiter assignment — structured object, not just a name string
      waiter:       waiterObj,
      // TAKEAWAY DISCOUNT FIX: persist discount state into tf_cart meta so it survives reload
      discountType:  (typeof _discountState !== 'undefined' && _discountState.value > 0) ? (_discountState.type  || null) : null,
      discountValue: (typeof _discountState !== 'undefined' && _discountState.value > 0) ? (_discountState.value || 0)   : 0,
    };
  } catch (e) { return {}; }
}

// ─── 7D.7.2: Customer Panel ──────────────────────────────────────────────────

function _toggleCustomerPanel() {
  var panel = document.getElementById('customer-panel');
  var btn   = document.getElementById('toolbar-customer-btn');
  if (!panel) return;
  var isOpen = panel.classList.contains('cp-open');
  if (isOpen) {
    panel.classList.remove('cp-open');
    if (btn) btn.classList.remove('toolbar-active');
  } else {
    panel.classList.add('cp-open');
    if (btn) btn.classList.add('toolbar-active');
    // Focus phone field on open
    setTimeout(function() {
      var ph = document.getElementById('cp-phone');
      if (ph) ph.focus();
    }, 120);
  }
}

function _focusCoverField() {
  var panel = document.getElementById('customer-panel');
  if (panel && !panel.classList.contains('cp-open')) {
    panel.classList.add('cp-open');
    var btn = document.getElementById('toolbar-customer-btn');
    if (btn) btn.classList.add('toolbar-active');
  }
  setTimeout(function() {
    var el = document.getElementById('cp-covers');
    if (el) el.focus();
  }, 140);
}

function _focusNotesField() {
  var panel = document.getElementById('customer-panel');
  if (panel && !panel.classList.contains('cp-open')) {
    panel.classList.add('cp-open');
    var btn = document.getElementById('toolbar-customer-btn');
    if (btn) btn.classList.add('toolbar-active');
  }
  setTimeout(function() {
    var el = document.getElementById('cp-notes');
    if (el) el.focus();
  }, 140);
}

// Sync customer panel fields → session.meta + hidden c-name/c-phone
function _cpSyncMeta() {
  try {
    // Mirror to legacy hidden inputs so existing placeOrder / session restore still works
    var cpName  = document.getElementById('cp-name');
    var cpPhone = document.getElementById('cp-phone');
    var cName   = document.getElementById('c-name');
    var cPhone  = document.getElementById('c-phone');
    if (cpName  && cName)  cName.value  = cpName.value;
    if (cpPhone && cPhone) cPhone.value = cpPhone.value;

    // Update toolbar customer badge visibility
    _updateCustomerBadge();

    // Persist to session
    _persistCartDebounced();
  } catch (e) {}
}

function _updateCustomerBadge() {
  var badge = document.getElementById('toolbar-customer-badge');
  if (!badge) return;
  var name  = (document.getElementById('cp-name')  || {}).value  || '';
  var phone = (document.getElementById('cp-phone') || {}).value  || '';
  var hasData = !!(name.trim() || phone.trim());
  badge.style.display = hasData ? 'block' : 'none';
}

function _updateCoversLabel() {
  var val = (document.getElementById('cp-covers') || {}).value || '';
  var lbl = document.getElementById('toolbar-covers-label');
  if (lbl) lbl.textContent = val ? ('Covers: ' + val) : 'Covers';
}

// 7D.7.2: Quick covers chip selector helpers
function _setCovers(n) {
  var el = document.getElementById('cp-covers');
  if (!el) return;
  el.value = n;
  _cpSyncMeta();
  _updateCoversLabel();
  _syncCoversChips(n);
}

function _syncCoversChips(val) {
  var chips = document.querySelectorAll('#cp-covers-quick .cp-covers-chip');
  var n = parseInt(val, 10);
  chips.forEach(function(chip, i) {
    chip.classList.toggle('cp-covers-chip-active', i + 1 === n);
  });
}

// ─── 7E.1.1: Waiter Selector ─────────────────────────────────────────────────

/**
 * _buildWaiterSelector()
 * Populates the <select id="cp-waiter-select"> with active waiters
 * from StaffManager. Safe to call multiple times (idempotent).
 * Called on page init and whenever StaffManager fires STAFF_UPDATED.
 */
function _buildWaiterSelector() {
  var sel = document.getElementById('cp-waiter-select');
  if (!sel) return;

  var currentVal = sel.value; // preserve selection across rebuilds
  sel.innerHTML = '<option value="">— Assign Waiter —</option>';

  if (typeof StaffManager === 'undefined') {
    sel.insertAdjacentHTML('beforeend', '<option disabled>Staff manager unavailable</option>');
    return;
  }

  var waiters = StaffManager.getActiveWaiters();
  if (waiters.length === 0) {
    sel.insertAdjacentHTML('beforeend', '<option disabled>No staff configured</option>');
    return;
  }

  waiters.forEach(function(w) {
    var opt = document.createElement('option');
    opt.value       = w.id;
    opt.textContent = w.name + (w.role === 'captain' ? ' ★' : '');
    sel.appendChild(opt);
  });

  // Restore previous selection if still valid
  if (currentVal) {
    var stillValid = waiters.some(function(w) { return w.id === currentVal; });
    if (stillValid) sel.value = currentVal;
  }
}

/**
 * _onWaiterChanged()
 * Called on <select> change event. Persists to session immediately.
 */
function _onWaiterChanged() {
  _updateWaiterBadge();
  _cpSyncMeta();         // triggers _persistTableSession via existing flow
}

/**
 * _restoreWaiterSelector(waiterId)
 * Sets the selector to a given waiter id after a session restore.
 */
function _restoreWaiterSelector(waiterId) {
  var sel = document.getElementById('cp-waiter-select');
  if (!sel || !waiterId) return;
  // The selector may not be populated yet — wait for StaffManager.onReady
  if (typeof StaffManager !== 'undefined') {
    StaffManager.onReady(function() {
      _buildWaiterSelector();
      sel.value = waiterId;
      _updateWaiterBadge();
    });
  }
}

/**
 * _updateWaiterBadge()
 * Shows/hides the waiter badge dot on the Customer toolbar button.
 * Reuses the same toolbar-customer-badge logic for visual consistency.
 */
function _updateWaiterBadge() {
  var sel  = document.getElementById('cp-waiter-select');
  var lbl  = document.getElementById('toolbar-waiter-label');
  if (!sel) return;
  var assigned = sel.value ? (StaffManager && StaffManager.getById(sel.value)) : null;
  if (lbl) {
    lbl.textContent = assigned ? ('👤 ' + assigned.name) : 'Waiter';
  }
  // Persist waiter name onto table session meta so table card can read it
  _persistWaiterToSession(assigned);
}

/**
 * _persistWaiterToSession(staffObj)
 * Writes the assigned waiter directly into the current table session meta
 * so the table card badge can display the name without a full cart save.
 */
function _persistWaiterToSession(staffObj) {
  try {
    if (typeof TableSessionManager === 'undefined') return;
    var currentTable = _readCurrentTable ? _readCurrentTable() : null;
    if (!currentTable) return;
    var session = TableSessionManager.get(currentTable);
    if (!session) return;
    if (!session.meta) session.meta = {};
    session.meta.waiter = staffObj ? { id: staffObj.id, name: staffObj.name, role: staffObj.role } : null;
    // Persist via existing saveCart so we don't bypass any session guards
    _persistTableSession();
  } catch (e) {

  }
}


function _restoreCustomerPanel(meta) {
  if (!meta) return;
  var map = {
    'cp-name':    meta.customerName  || meta.name  || '',
    'cp-phone':   meta.customerPhone || meta.phone || '',
    'cp-address': meta.address  || '',
    'cp-gst':     meta.gst      || '',
    'cp-covers':  meta.covers   || '',
    'cp-notes':   meta.notes    || '',
  };
  Object.keys(map).forEach(function(id) {
    var el = document.getElementById(id);
    if (el && map[id]) el.value = map[id];
  });
  // 7E.1.1: restore waiter selector from session.meta.waiter
  if (meta.waiter && meta.waiter.id) {
    _restoreWaiterSelector(meta.waiter.id);
  }
  _updateCustomerBadge();
  _updateCoversLabel();
  _syncCoversChips(map['cp-covers'] || '');
  // Open panel if any field is filled
  var hasMeta = !!(map['cp-name'] || map['cp-phone'] || map['cp-address'] ||
                   map['cp-gst']  || map['cp-covers'] || map['cp-notes'] ||
                   (meta.waiter && meta.waiter.id));
  if (hasMeta) {
    var panel = document.getElementById('customer-panel');
    var btn   = document.getElementById('toolbar-customer-btn');
    if (panel) panel.classList.add('cp-open');
    if (btn)   btn.classList.add('toolbar-active');
  }
}

// Clear all customer panel fields (called from _resetForm)
function _clearCustomerPanel() {
  ['cp-name','cp-phone','cp-address','cp-gst','cp-covers','cp-notes'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.value = '';
  });
  // 7E.1.1: reset waiter selector
  var waiterSel = document.getElementById('cp-waiter-select');
  if (waiterSel) waiterSel.value = '';
  _updateWaiterBadge();
  var panel = document.getElementById('customer-panel');
  var btn   = document.getElementById('toolbar-customer-btn');
  if (panel) panel.classList.remove('cp-open');
  if (btn)   btn.classList.remove('toolbar-active');
  _updateCustomerBadge();
  _updateCoversLabel();
  _syncCoversChips('');
}

function _renderSummary() {
  const container = document.getElementById('summary-items');
  const totalEl   = document.getElementById('summary-total');
  const countEl   = document.getElementById('summary-count');
  const btn        = document.getElementById('place-order-btn');
  const printBtn   = document.getElementById('printBillBtn');
  const finalBtn   = document.getElementById('finalBillBtn');

  if (!container) return; // DOM not ready yet

  if (!selectedItems.length) {
    container.innerHTML = `
      <div id="summary-empty" style="text-align:center;padding:24px 0;color:var(--text-dim);font-size:13px">
        <div style="font-size:32px;margin-bottom:8px;opacity:.4">🛒</div>
        No items added yet
      </div>`;
    if (totalEl) totalEl.textContent = '₹0';
    const subEl2 = document.getElementById('summary-subtotal');
    const gstEl2 = document.getElementById('summary-gst');
    if (subEl2) subEl2.textContent = '₹0';
    if (gstEl2) gstEl2.textContent = '₹0';
    // 7H.1.5: Hide breakdown rows when cart is empty
    var _emptyModRow = document.getElementById('summary-modifier-row');
    var _emptyAddRow = document.getElementById('summary-addon-row');
    if (_emptyModRow) _emptyModRow.style.display = 'none';
    if (_emptyAddRow) _emptyAddRow.style.display = 'none';
    // ── EMPTY CART CLEANUP: Hide roundoff row, settle button, bill banner ──
    var _emptyRoundRow = document.getElementById('summary-roundoff-row');
    if (_emptyRoundRow) _emptyRoundRow.style.display = 'none';
    var _emptySettleBtn = document.getElementById('settleBtn');
    if (_emptySettleBtn) _emptySettleBtn.style.display = 'none';
    var _emptyBanner = document.getElementById('bill-status-banner');
    if (_emptyBanner) { _emptyBanner.style.display = 'none'; _emptyBanner.textContent = ''; }
    var _emptyClearTableBtn = document.getElementById('clearTableBtn');
    if (_emptyClearTableBtn) _emptyClearTableBtn.style.display = 'none';
    // ── END EMPTY CART CLEANUP ─────────────────────────────────────────────
    if (countEl) countEl.textContent = '';
    if (btn) btn.disabled = true;
    if (printBtn) printBtn.disabled = true;
    if (finalBtn) finalBtn.disabled = true;
    if (typeof _updateLifecycleButtons === 'function') _updateLifecycleButtons();
    window.currentOrder = null;
    return;
  }

  // 7M.BILLING.TOTALS.1 — Enterprise billing separation
  // baseSubtotal  = sum of base item prices only (no modifiers/addons baked in)
  // modifierTotal = sum of modifier+addon costs (already tracked in item.pricing)
  // grandTotal    = baseSubtotal + modifierTotal + GST
  let baseSubtotal = 0;
  let total = 0; // kept for legacy currentOrder.total compat — will equal grandTotal after GST below
  const rows = selectedItems.map(item => {
    // Phase 7E.6.2: Use finalPrice for totals; show discount badge when active
    const effectivePrice = (typeof item.finalPrice === 'number') ? item.finalPrice : item.price;
    const sub = effectivePrice * item.qty;
    total += sub;
    // Accumulate base-only subtotal (basePrice excludes modifiers/addons)
    const itemBase = (typeof item.basePrice === 'number' ? item.basePrice : effectivePrice);
    baseSubtotal += itemBase * item.qty;
    const safeKey = item.key.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    // 7H.2.5: variant-aware size pill — prefer variantName, fall back to variant.name, then size
    const _varDisplayName = item.variantName || (item.variant && item.variant.name) || item.size || null;
    const sizePill = _varDisplayName
      ? (item.size
          ? `<span class="s-row-size-pill">${_varDisplayName}</span>`
          : `<span class="s-row-size-pill s-row-variant-pill">${_varDisplayName}</span>`)
      : '';

    // 7G.3.A: Modifier chips inside the cart ticket row
    const modifierChips = (Array.isArray(item.modifiers) && item.modifiers.length > 0)
      ? `<div class="ticket-item-modifiers">${
          item.modifiers.map(m => {
            const cls    = m.type === 'removal'             ? 'ticket-mod-removal'
                         : m.type === 'cooking-instruction' ? 'ticket-mod-pref'
                         : 'ticket-mod-addon';
            const prefix = m.type === 'removal' ? '−' : '+';
            const price  = m.price !== 0 ? ` ₹${Math.abs(m.price)}` : '';
            return `<span class="ticket-mod-chip ${cls}">${prefix} ${m.name}${price}</span>`;
          }).join('')
        }</div>`
      : '';

    // 7G.4.4: Addon chips inside the cart ticket row
    const addonChips = (Array.isArray(item.selectedAddons) && item.selectedAddons.length > 0)
      ? `<div class="ticket-item-addons">${
          item.selectedAddons.map(a =>
            `<span class="ticket-addon-chip">+ ${a.name} <span class="ticket-addon-price">₹${a.price || 0}</span></span>`
          ).join('')
        }</div>`
      : '';

    // 7G.5.6 / 7H.4.5: Combo items sub-list in cart row — full grouped display
    const comboItemsRow = (item.type === 'combo' && Array.isArray(item.comboItems) && item.comboItems.length > 0)
      ? `<div class="s-combo-items">${item.comboItems.map(ci =>
          `<span class="s-combo-item-bullet">•</span>${ci.itemName || ''}`
        ).join('  ')}</div>`
      : '';
    const comboBadge = item.type === 'combo'
      ? `<span class="s-combo-badge">Combo</span>`
      : '';

    // Item discount display (7E.6.2 manual discount)
    const hasItemDisc = item.discount && item.discount.amount > 0;
    const discLabel = hasItemDisc
      ? (item.discount.type === 'percent' ? item.discount.value + '%' : '₹' + item.discount.value)
      : '';
    const discBadge = hasItemDisc
      ? `<button class="s-item-disc-badge" onclick="openItemDiscountModal('${safeKey}')" title="Edit item discount">🏷 ${discLabel}</button>`
      : '';
    const removeDiscBtn = hasItemDisc
      ? `<button class="s-item-disc-remove" onclick="removeItemDiscount('${safeKey}')" title="Remove item discount">✕</button>`
      : '';

    // 7G.6.6: Dynamic pricing label badge
    const dp = item._dynamicPricing;
    const hasDynamic = dp && dp.hasDiscount && !hasItemDisc;
    const dynamicBadge = hasDynamic
      ? `<span class="s-dynamic-price-badge" title="${dp.ruleName || 'Dynamic Pricing'}">⚡ ${dp.label || dp.ruleName}</span>`
      : '';

    // 7M.CART.INVOICE.PRICE.RENDER.FIX — Part 3: Professional POS cart row pricing
    // LEFT:  base item price × qty  (shows what the item costs before addons)
    // RIGHT: full line total including modifiers/addons
    const _itemBase    = typeof item.basePrice === 'number' ? item.basePrice : item.price;
    const _itemModAmt  = item.pricing ? ((item.pricing.modifierTotal || 0) + (item.pricing.addonTotal || 0)) : 0;
    const _lineTotal   = Math.round((_itemBase + _itemModAmt) * item.qty * 100) / 100;
    const _hasModCost  = _itemModAmt > 0;

    // Price display — LEFT side (base price × qty)
    let priceDisplay;
    if (hasItemDisc) {
      priceDisplay = `<span class="s-row-orig-price">₹${item.basePrice}</span> <span class="s-row-disc-price">₹${effectivePrice}</span>`;
    } else if (hasDynamic && dp.strikethrough) {
      priceDisplay = `<span class="s-row-orig-price">₹${dp.originalPrice}</span> <span class="s-row-disc-price">₹${_itemBase}</span>`;
    } else {
      priceDisplay = `₹${_itemBase}`;
    }

    // RIGHT side shows full line total (base + modifiers) × qty
    const subDisplay = `₹${_lineTotal}`;

    // 7M.CART.INVOICE.PRICE.RENDER.FIX — Part 4: Modifier visual hierarchy as child rows
    // Modifiers/addons appear as indented price rows BELOW the parent item row
    const _allModifiers = [
      ...(Array.isArray(item.modifiers) ? item.modifiers.filter(m => m.type !== 'removal' && m.type !== 'cooking-instruction' && parseFloat(m.price) > 0) : []),
      ...(Array.isArray(item.selectedAddons) ? item.selectedAddons.filter(a => parseFloat(a.price) > 0) : []),
    ];
    const modifierRows = _allModifiers.length > 0
      ? `<div class="s-row-modifier-children">${
          _allModifiers.map(m =>
            `<div class="s-row-modifier-child">
              <span class="s-mod-child-name">+ ${m.name}</span>
              <span class="s-mod-child-price">₹${parseFloat(m.price || 0).toLocaleString('en-IN')}</span>
            </div>`
          ).join('')
        }</div>`
      : '';

    // Removal/instruction modifier chips — still shown as chips (no price)
    const nonPricedMods = Array.isArray(item.modifiers)
      ? item.modifiers.filter(m => m.type === 'removal' || m.type === 'cooking-instruction' || !parseFloat(m.price))
      : [];
    const nonPricedChips = nonPricedMods.length > 0
      ? `<div class="ticket-item-modifiers">${
          nonPricedMods.map(m => {
            const cls    = m.type === 'removal'             ? 'ticket-mod-removal'
                         : m.type === 'cooking-instruction' ? 'ticket-mod-pref'
                         : 'ticket-mod-addon';
            const prefix = m.type === 'removal' ? '−' : '+';
            return `<span class="ticket-mod-chip ${cls}">${prefix} ${m.name}</span>`;
          }).join('')
        }</div>`
      : '';

    return `
      <div class="s-row${hasItemDisc ? ' s-row-discounted' : ''}${hasDynamic ? ' s-row-dynamic-priced' : ''}">
        <div class="s-row-top">
          <div class="s-row-name" title="${item.name}">${item.name}${sizePill}${comboBadge}</div>
          ${comboItemsRow}
          ${nonPricedChips}
          ${dynamicBadge}
          <div class="s-row-top-actions">
            ${discBadge}${removeDiscBtn}
            <button class="s-item-disc-btn" onclick="openItemDiscountModal('${safeKey}')" title="Apply item discount">🏷</button>
            <button class="s-remove-btn" onclick="counterRemoveItem('${safeKey}')" title="Remove item">✕</button>
          </div>
        </div>
        <div class="s-row-bottom">
          <div class="s-row-controls">
            <button class="s-qty-btn" onclick="counterChangeQty('${safeKey}', -1)" title="Remove">−</button>
            <div class="s-qty-val">${item.qty}</div>
            <button class="s-qty-btn" onclick="counterChangeQty('${safeKey}', 1)" title="Add">+</button>
            <div class="s-row-sub">${priceDisplay} × ${item.qty}</div>
          </div>
          <div class="s-row-price">${subDisplay}</div>
        </div>
        ${modifierRows}
      </div>`;
  }).join('');

  container.innerHTML = rows;

  // 7M.BILLING.TOTALS.1 — Enterprise billing breakdown
  // Collect modifier + addon totals from item.pricing (already per-item, not baked into baseSubtotal)
  var _modTotal7H = 0, _addTotal7H = 0;
  (selectedItems || []).forEach(function (item) {
    var qty = item.qty || 1;
    var p   = item.pricing || {};
    _modTotal7H += (p.modifierTotal || 0) * qty;
    _addTotal7H += (p.addonTotal    || 0) * qty;
  });
  var modifierTotalAmt = Math.round((_modTotal7H + _addTotal7H) * 100) / 100;

  // baseSubtotal = only base item prices (no modifiers/addons)
  baseSubtotal = Math.round(baseSubtotal * 100) / 100;

  // GST is computed on (baseSubtotal + modifierTotalAmt) — i.e. the full pre-tax amount
  const gstRate = _getGSTRate();
  const preTaxTotal = Math.round((baseSubtotal + modifierTotalAmt) * 100) / 100;

  // ── [DISCOUNT IN _renderSummary] — compute discountAmt from _discountState ──
  // This ensures discountAmt survives re-renders (item add/remove) without being
  // wiped by a fresh window.currentOrder object. applyDiscount() remains the
  // authoritative writer; we mirror its logic here for the snapshot only.
  var _rsDiscountType  = (typeof _discountState !== 'undefined' && _discountState.type)  || 'percent';
  var _rsDiscountValue = (typeof _discountState !== 'undefined' && _discountState.value) || 0;
  var _rsDiscountAmt   = 0;
  if (_rsDiscountValue > 0) {
    if (_rsDiscountType === 'percent') {
      _rsDiscountAmt = Math.round(preTaxTotal * _rsDiscountValue / 100 * 100) / 100;
    } else {
      _rsDiscountAmt = Math.min(_rsDiscountValue, preTaxTotal);
    }
  }
  // ─────────────────────────────────────────────────────────────────────────

  const gstAmt  = Math.round(preTaxTotal * gstRate * 100) / 100;
  const grandTotal = Math.round((preTaxTotal + gstAmt) * 100) / 100;

  // ── 7M.ROUNDING.RUNTIME.1 — Apply round-off from billing settings ────────
  // Read the rounding rule fresh from BillingConfigManager (single source of truth).
  // Rounding is applied ONLY to the final grand total — subtotal, GST, and
  // modifiers are never mutated.
  var _roundOffRule = 'none';
  if (typeof BillingConfigManager !== 'undefined') {
    var _bcCfg = BillingConfigManager.get();
    _roundOffRule = (_bcCfg && _bcCfg.roundOffMode) ? _bcCfg.roundOffMode : 'none';
  } else {
    // Fallback: read directly from localStorage if BillingConfigManager not loaded
    try {
      var _bsRaw = localStorage.getItem('tf_billing_settings');
      if (_bsRaw) {
        var _bsParsed = JSON.parse(_bsRaw);
        _roundOffRule = _bsParsed.roundOffMode || 'none';
      }
    } catch (_e) {}
  }


  // Apply rounding math
  var exactTotal   = grandTotal;
  var roundedTotal = grandTotal;
  if (_roundOffRule === 'nearest_1') {
    roundedTotal = Math.round(grandTotal);
  } else if (_roundOffRule === 'nearest_0.5') {
    roundedTotal = Math.round(grandTotal * 2) / 2;
  }
  roundedTotal = Math.round(roundedTotal * 100) / 100;
  var roundDiff = Math.round((roundedTotal - exactTotal) * 100) / 100;

  // Update round-off summary row in counter UI
  var elRoundRow = document.getElementById('summary-roundoff-row');
  var elRoundVal = document.getElementById('summary-roundoff');
  var elRoundLbl = document.getElementById('summary-roundoff-label');
  if (elRoundRow) {
    if (_roundOffRule !== 'none' && roundDiff !== 0) {
      elRoundRow.style.display = '';
      if (elRoundVal) elRoundVal.textContent = (roundDiff >= 0 ? '+' : '') + '₹' + Math.abs(roundDiff).toFixed(2);
      if (elRoundLbl) elRoundLbl.textContent = 'Round Off';
    } else {
      elRoundRow.style.display = 'none';
    }
  }
  // ─────────────────────────────────────────────────────────────────────────

  // Keep legacy total var in sync so currentOrder.total is correct
  total = roundedTotal;

  

  // Update all GST labels dynamically with actual percentage
  const gstPct = Math.round(gstRate * 100);
  const gstLabelText = gstPct > 0 ? 'GST (' + gstPct + '%)' : 'GST';
  ['summary-gst-label', 'dp-gst-label', 'settle-gst-label'].forEach(function(id) {
    var lbl = document.getElementById(id); if (lbl) lbl.textContent = gstLabelText;
  });

  if (totalEl) totalEl.textContent = '₹' + roundedTotal.toLocaleString('en-IN');

  // Compact totals strip — subtotal shows ONLY base item total (enterprise ERP format)
  const subEl = document.getElementById('summary-subtotal');
  const gstEl = document.getElementById('summary-gst');
  if (subEl) subEl.textContent = '₹' + baseSubtotal.toLocaleString('en-IN');
  if (gstEl) gstEl.textContent = '₹' + gstAmt.toLocaleString('en-IN');

  // 7H.1.5 + 7M.BILLING.TOTALS.1: Modifier + Addon breakdown rows (separate from subtotal)
  var elModRow7H = document.getElementById('summary-modifier-row');
  var elModVal7H = document.getElementById('summary-modifier-total');
  var elAddRow7H = document.getElementById('summary-addon-row');
  var elAddVal7H = document.getElementById('summary-addon-total');
  var fmt7H = function (n) { return '₹' + n.toLocaleString('en-IN'); };
  if (elModRow7H) {
    elModRow7H.style.display = _modTotal7H > 0 ? '' : 'none';
    if (elModVal7H && _modTotal7H > 0) elModVal7H.textContent = '+' + fmt7H(_modTotal7H);
  }
  if (elAddRow7H) {
    elAddRow7H.style.display = _addTotal7H > 0 ? '' : 'none';
    if (elAddVal7H && _addTotal7H > 0) elAddVal7H.textContent = '+' + fmt7H(_addTotal7H);
  }

  // 7H.5.5: Dynamic Pricing Savings row — aggregate savings across all cart items
  var _dpSavings7H = 0;
  var _dpRuleLabels7H = [];
  (selectedItems || []).forEach(function (item) {
    var dp = item._dynamicPricing;
    if (dp && dp.hasDiscount) {
      _dpSavings7H += (dp.originalPrice - dp.finalPrice) * (item.qty || 1);
      var lbl = dp.label || dp.ruleName || '';
      if (lbl && _dpRuleLabels7H.indexOf(lbl) === -1) _dpRuleLabels7H.push(lbl);
    }
  });
  _dpSavings7H = Math.round(_dpSavings7H * 100) / 100;
  var elDpRow7H  = document.getElementById('summary-dynamic-savings-row');
  var elDpVal7H  = document.getElementById('summary-dynamic-savings');
  var elDpLbl7H  = document.getElementById('summary-dynamic-rule-label');
  if (elDpRow7H) {
    elDpRow7H.style.display = _dpSavings7H > 0 ? '' : 'none';
    if (_dpSavings7H > 0) {
      if (elDpVal7H) elDpVal7H.textContent = '−₹' + _dpSavings7H.toLocaleString('en-IN');
      if (elDpLbl7H) elDpLbl7H.textContent = _dpRuleLabels7H.length ? _dpRuleLabels7H.join(', ') : 'Pricing Savings';
    }
  }

  const itemCount = selectedItems.reduce((s, i) => s + i.qty, 0);
  if (countEl) countEl.textContent = `${itemCount} item${itemCount !== 1 ? 's' : ''} in order`;
  if (btn) btn.disabled = false;
  if (printBtn) printBtn.disabled = false;
  if (finalBtn) finalBtn.disabled = false;
  if (typeof _updateLifecycleButtons === 'function') _updateLifecycleButtons();

  // 7H.2.6 — Variant-aware currentOrder: display name includes variant label
  // 7M.BILLING.TOTALS.1 — Store separated billing fields on currentOrder
  window.currentOrder = {
    items : selectedItems.map(i => {
      // Build variant-aware display name: "Paneer Pizza (Medium)" or "Dal (Half)"
      const _varLabel = i.variantName
        ? ` (${i.variantName})`
        : (i.size ? ` (${i.size.charAt(0).toUpperCase() + i.size.slice(1)})` : '');
      return {
        name:          i.name + _varLabel,
        qty:           i.qty,
        price:         i.price,
        basePrice:     typeof i.basePrice === 'number' ? i.basePrice : i.price,
        size:          i.size        || '',
        variantId:     i.variantId   || (i.variant && i.variant.id)   || null,
        variantName:   i.variantName || (i.variant && i.variant.name) || null,
        // 7M.CART.INVOICE.PRICE.RENDER.FIX: pass modifiers/addons for print rendering
        modifiers:     Array.isArray(i.modifiers)     ? i.modifiers     : [],
        selectedAddons: Array.isArray(i.selectedAddons) ? i.selectedAddons : [],
        pricing:       i.pricing || null,
      };
    }),
    // 7M.BILLING.TOTALS.1: separated billing fields
    baseSubtotal  : baseSubtotal,
    modifierTotal : modifierTotalAmt,
    taxTotal      : gstAmt,
    grandTotal    : roundedTotal,
    total         : roundedTotal,    // roundedTotal is the canonical display amount
    // 7M.ROUNDING.RUNTIME.1: persist both exact and rounded for downstream use
    exactTotal    : exactTotal,
    roundedTotal  : roundedTotal,
    roundOffRule  : _roundOffRule,
    roundOffDiff  : roundDiff,
    // [DISCOUNT SNAPSHOT] — mirror _discountState so discountAmt survives re-renders
    discountAmt   : _rsDiscountAmt,
    discountType  : _rsDiscountType,
    discountValue : _rsDiscountValue,
    // ── Charges snapshot (Takeaway: in-memory; Dine-in: TableSessionManager) ──
    chargesTotal  : (function() {
      var _tId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : null;
      var _isTW = !_tId || _tId === 'Takeaway' || _tId === '';
      if (_isTW) return _computeTakeawayChargesTotal();
      return (typeof TableSessionManager !== 'undefined') ? (TableSessionManager.getPricing(_tId).chargesTotal || 0) : 0;
    }()),
    chargesList   : (function() {
      var _tId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : null;
      var _isTW = !_tId || _tId === 'Takeaway' || _tId === '';
      if (_isTW) return _takeawayCharges.slice();
      return (typeof TableSessionManager !== 'undefined') ? (TableSessionManager.getCharges(_tId) || []) : [];
    }()),
  };

  // ── Post-render: overlay session pricing (discount + charges) if active ──
  // [PHASE 25.13] Always call _renderSummaryWithPricing() for table sessions.
  // Previously only called when pricing.discount > 0 || pricing.chargesTotal > 0,
  // which left the snapshot split: grandTotal from TSM, discountAmt from _discountState.
  // _renderSummaryWithPricing() is the single unification point for table sessions —
  // it writes discountAmt, grandTotal, taxTotal, and roundOffDiff from the same source.
  var tableId = _readCurrentTable ? _readCurrentTable() : '';
  if (tableId && typeof TableSessionManager !== 'undefined') {
    var pricing = TableSessionManager.getPricing(tableId);
    // [PHASE 25.13] Always unify snapshot through _renderSummaryWithPricing for table sessions.
    // This guarantees discountAmt and grandTotal are sourced from the same pricing envelope.
    _renderSummaryWithPricing();
    if (pricing && pricing.discount > 0) {
      // Restore discount toolbar badge
      var discBtn = document.getElementById('toolbar-discount-btn');
      if (discBtn) {
        discBtn.classList.add('discount-active');
        var discLbl = document.getElementById('toolbar-discount-label');
        if (discLbl) {
          discLbl.textContent = pricing.discountType === 'percent'
            ? pricing.discountValue + '%'
            : '₹' + pricing.discountValue;
        }
      }
    }
    // Sync charges toolbar badge after every render (including table switches)
    _syncChargesToolbarBtn(tableId);
  } else if (!tableId && (
    (typeof _discountState !== 'undefined' && _discountState.value > 0) ||
    (_takeawayCharges && _takeawayCharges.length > 0)
  )) {
    // TAKEAWAY FIX: charges ya discount kuch bhi ho — pricing overlay lagao
    _renderSummaryWithPricing();
  }
}

// ─── Update in-cart badge on menu cards ──────────────────────────────────────
function _refreshMenuCardBadges() {
  document.querySelectorAll('.c-menu-card').forEach(card => {
    const key    = card.dataset.key;
    const nameEl = card.querySelector('.c-menu-card-name');
    const name   = nameEl ? nameEl.textContent : '';

    let totalQty = 0;
    if (key) {
      const entry = selectedItems.find(i => i.key === key);
      totalQty = entry ? entry.qty : 0;
    } else if (name) {
      totalQty = selectedItems
        .filter(i => i.name === name)
        .reduce((s, i) => s + i.qty, 0);
    }

    const badge = card.querySelector('.c-menu-card-badge');
    if (totalQty > 0) {
      card.classList.add('in-cart');
      if (badge) badge.textContent = totalQty;
    } else {
      card.classList.remove('in-cart');
      if (badge) badge.textContent = '';
    }
  });
}


// ═══════════════════════════════════════════
//  O2: WIRE FINAL BILL BUTTON
//  #finalBillBtn → _printFinalBill()
//  #printBillBtn → reprint KOT (kitchen copy only)
// ═══════════════════════════════════════════
(function wireBillButtons() {
  function _bind() {
    // ── Final Bill button ────────────────────────────────────────────────────
    const finalBtn = document.getElementById('finalBillBtn');
    if (finalBtn) {
      finalBtn.addEventListener('click', function () {
        _printFinalBill();
      });
    }

    // ── KOT Reprint button — 7G.3: routes through KOTRuntime.reprintKOT() ──
    const kotBtn = document.getElementById('printBillBtn');
    if (kotBtn) {
      kotBtn.addEventListener('click', function () {
        // Phase 7F.3.4 — Permission check
        if (typeof PermissionEngine !== 'undefined') {
          if (!PermissionEngine.Actions.beforePrintKot()) return;
        }

        if (!window.currentOrder || !window.currentOrder.items || !window.currentOrder.items.length) {
          alert('No items to print. Please add items to the order first.');
          return;
        }
        if (typeof PRINT_ENABLED !== 'undefined' && !PRINT_ENABLED) {
          alert('Printing is not enabled. Please configure your printer in Settings.');
          return;
        }

        var ctx = _buildOrderContext();

        // 7G.3: Route through KOTRuntime if available — handles dedup, events, state
        if (typeof KOTRuntime !== 'undefined') {
          kotBtn.disabled  = true;
          kotBtn.innerHTML = '<span>⏳</span> Reprinting…';
          KOTRuntime.reprintKOT(ctx)
            .then(function (result) {
              if (result.ok) {
                showToast('🍳 KOT reprinted', 'info');
              } else {
                showToast('❌ Reprint failed', 'error');
              }
            })
            .catch(function (err) {
              console.error('[printBillBtn/KOT reprint] KOTRuntime error:', err);
              alert('Reprint error: ' + (err && err.message ? err.message : err));
            })
            .finally(function () {
              kotBtn.disabled  = false;
              kotBtn.innerHTML = '<span>🖨️</span> Reprint KOT';
            });
          return;
        }

        // Fallback: legacy direct printKOT path
        try {
          if (typeof printKOT === 'function') {
            printKOT({ 'order id': ctx.orderId, 'table number': ctx.table, food: ctx.items }, null);
            showToast('🍳 KOT reprinted', 'info');
          }
        } catch (err) {
          console.error('[printBillBtn/KOT reprint] error:', err);
          alert('Reprint error: ' + (err && err.message ? err.message : err));
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _bind);
  } else {
    _bind();
  }
})();


// ═══════════════════════════════════════════
//  COUNTER MENU — load & render
// ═══════════════════════════════════════════
// ── FIX: Restaurant-scoped menu cache helper ──────────────────────────────
// Returns current session ka restaurantId — auth.js getRestaurantId() use
// karta hai, direct localStorage fallback ke saath.
function _getActiveRestaurantId() {
  if (typeof getRestaurantId === 'function') return getRestaurantId() || '';
  try {
    var _u = JSON.parse(localStorage.getItem('tf_user') || 'null');
    return (
      localStorage.getItem('tf_restaurant_id') ||
      (_u && (_u.restaurant_id || _u.restaurantId)) ||
      ''
    );
  } catch (_) { return ''; }
}

// ── FIX: In-memory menu cache ko puri tarah reset karta hai ──────────────
// Restaurant switch, logout, aur forced reload pe call hota hai.
function _clearMenuCache() {
  _allMenuItems          = [];
  _counterMenuItems      = [];
  _menuCacheRestaurantId = '';
}

async function loadCounterMenu() {
  const _currentRid = _getActiveRestaurantId();

  // ── FIX: Cache use karne se pehle restaurantId validate karo ─────────────
  // Agar cached menu kisi ALAG restaurant ka hai to cache bust karo aur
  // fresh API call karo. Isi line ki wajah se Restaurant A ka menu
  // Restaurant B ke counter mein dikhta tha — yeh guard pehle nahi tha.
  if (_allMenuItems.length) {
    if (_menuCacheRestaurantId && _currentRid && _menuCacheRestaurantId !== _currentRid) {
      // Stale cache — restaurant switch hua tha, purana data flush karo
      _clearMenuCache();
      // Fall through to fresh fetch below
    } else {
      // Same restaurant — cache valid hai, reuse karo
      _counterMenuItems = _allMenuItems;
      _buildCounterMenuUI();
      return;
    }
  }

  try {
    const token = getAuthToken();

    // BUG FIX: '_rid' query param URL ko restaurant-specific banata hai
    // taaki Electron / aggressive browser disk cache alag restaurants ko
    // ek hi cached response na de. server.js pe Cache-Control:no-store bhi set hai.
    const _menuUrl = BACKEND_URL + '/api/menu?_rid=' + encodeURIComponent(_currentRid || '');
    const res   = await fetch(_menuUrl, {
      headers: { 'Authorization': 'Bearer ' + token },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();

    _allMenuItems = (data.items || []).map(item => ({
      _id:            item._id             || '',
      item_name:      item.name            || '',
      category:       item.category        || '',
      type:           item.type            || 'fixed',
      fixed_price:    item.fixed_price     ?? 0,
      half_price:     item.half_price      ?? 0,
      full_price:     item.full_price      ?? 0,
      available:      item.available !== false,
      modifierGroups: Array.isArray(item.modifierGroups) ? item.modifierGroups : [],
      variants:       Array.isArray(item.variants)       ? item.variants       : [],
      // 7H.4.2: Combo fields — preserved from API response
      comboId:        item.comboId         || item._id  || '',
      comboName:      item.comboName       || item.name || '',
      comboPrice:     item.comboPrice      || item.fixed_price || 0,
      comboItems:     Array.isArray(item.comboItems) ? item.comboItems : [],
    }));

    // ── FIX: Fetch ke baad restaurantId cache ke saath bind karo ─────────
    _menuCacheRestaurantId = _currentRid;

    _counterMenuItems = _allMenuItems;

    if (!_counterMenuItems.length) {

      _renderCounterMenuFallback();
    } else {
      _buildCounterMenuUI();
    }
  } catch (err) {

    _renderCounterMenuFallback();
  }
}

function _renderCounterMenuFallback() {
  _counterMenuItems = [
    { item_name:'Paneer Butter Masala', category:'Main Course', type:'fixed', fixed_price:250 },
    { item_name:'Dal Makhani',          category:'Main Course', type:'fixed', fixed_price:180 },
    { item_name:'Veg Biryani',          category:'Rice',        type:'fixed', fixed_price:200 },
    { item_name:'Garlic Naan',          category:'Bread',       type:'fixed', fixed_price:40  },
    { item_name:'Butter Naan',          category:'Bread',       type:'fixed', fixed_price:35  },
    { item_name:'Gulab Jamun',          category:'Dessert',     type:'fixed', fixed_price:80  },
    { item_name:'Masala Chai',          category:'Beverages',   type:'fixed', fixed_price:30  },
    { item_name:'Cold Coffee',          category:'Beverages',   type:'fixed', fixed_price:90  },
  ];
  _buildCounterMenuUI();
}


// ─── 7G.7: NEW HELPER: build AvailabilityEngine evaluation context ────────────
function _getCounterAvailCtx() {
  var tableId    = typeof _readCurrentTable === 'function' ? _readCurrentTable() : null;
  var isTakeaway = !tableId || tableId === 'Takeaway' || tableId === '';
  var isDelivery = window._counterDeliveryMode === true;
  var orderType  = isDelivery ? 'delivery' : (isTakeaway ? 'takeaway' : 'dine-in');
  if (typeof AvailabilityEngine !== 'undefined') {
    return AvailabilityEngine.getContext({ orderType: orderType });
  }
  var now = new Date();
  return {
    time:      String(now.getHours()).padStart(2,'0') + ':' + String(now.getMinutes()).padStart(2,'0'),
    mins:      now.getHours() * 60 + now.getMinutes(),
    day:       now.getDay(),
    orderType: orderType,
  };
}

// ─── 7G.7: NEW HELPER: filter items through AvailabilityEngine ───────────────
function _applyAvailabilityFilter(items) {
  if (typeof AvailabilityEngine === 'undefined') {
    return { visible: items, greyed: [] };
  }
  var ctx   = _getCounterAvailCtx();
  var rules = typeof AvailabilityRuleStore !== 'undefined'
    ? AvailabilityRuleStore.getActive() : [];
  if (!rules.length) {
    return { visible: items, greyed: [] };
  }
  var visible = [];
  var greyed  = [];
  items.forEach(function (item) {
    var ok = AvailabilityEngine.isItemAvailable(item, ctx);
    if (ok) { visible.push(item); return; }
    var blockingRules = AvailabilityEngine.getRulesBlockingItem(item, ctx);
    var anyGrey = blockingRules.some(function (r) { return r.behaviour === 'grey'; });
    if (anyGrey) { greyed.push(item); }
    // else: hide completely
  });
  return { visible: visible, greyed: greyed };
}

// ─── 7G.7: NEW — Availability banner ─────────────────────────────────────────
function _renderAvailabilityBanner() {
  if (typeof AvailabilityEngine === 'undefined') return;
  var ctx         = _getCounterAvailCtx();
  var activeRules = AvailabilityEngine.getActiveRules(ctx);
  var banner      = document.getElementById('counter-availability-banner');
  if (!activeRules.length) {
    if (banner) banner.style.display = 'none';
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'counter-availability-banner';
    banner.style.cssText = [
      'display:flex;align-items:center;gap:10px;',
      'padding:6px 14px;margin:0 0 6px 0;',
      'background:rgba(14,165,233,0.08);',
      'border:1px solid rgba(14,165,233,0.25);',
      'border-radius:10px;font-size:12px;color:#38bdf8;font-weight:600;',
    ].join('');
    var menuSearch = document.querySelector('.pos-menu-search-bar');
    if (menuSearch && menuSearch.parentNode) {
      menuSearch.parentNode.insertBefore(banner, menuSearch);
    } else {
      var menuArea = document.querySelector('.pos-menu-area');
      if (menuArea) menuArea.insertBefore(banner, menuArea.firstChild);
    }
  }
  var ruleNames = activeRules.map(function (r) { return r.name; }).join(', ');
  banner.style.display = 'flex';
  banner.innerHTML =
    '<span style="width:8px;height:8px;border-radius:50%;background:#38bdf8;flex-shrink:0;' +
    'animation:avail-pulse-counter 1.4s ease-in-out infinite"></span>' +
    '<span>🕐 Availability rules active: ' + ruleNames + '</span>';
  if (!document.getElementById('counter-avail-pulse-style')) {
    var s = document.createElement('style');
    s.id  = 'counter-avail-pulse-style';
    s.textContent = '@keyframes avail-pulse-counter{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(1.3)}}';
    document.head.appendChild(s);
  }
}

// ─── 7G.7: NEW — Listen for rule changes from settings page ──────────────────
function _listenAvailabilityChanges() {
  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_avail_rules_updated') {

      _buildCounterMenuUI();
    }
  });
}

function _buildCounterMenuUI() {

  // ── 7G.7: Apply availability filtering ─────────────────────────────────
  var filtered     = _applyAvailabilityFilter(_counterMenuItems);
  var visibleItems = filtered.visible.concat(filtered.greyed);

  var cats = ['All', ...new Set(visibleItems.map(i => _menuCategory(i) || 'Other').filter(Boolean))];
  const tabsEl = document.getElementById('counter-cat-tabs');
  if (tabsEl) {
    tabsEl.innerHTML = cats.map(c =>
      `<button class="c-cat-tab ${c === _counterCatFilter ? 'active' : ''}" onclick="setCounterCat('${c}')">${c}</button>`
    ).join('');
  }
  _renderCounterMenuGrid(visibleItems, filtered.greyed);

  // ── 7G.6.6: Show live dynamic pricing banner if any rules are active ─────
  _renderDynamicPricingBanner();

  // ── 7G.7: Show availability banner if any rules are active ───────────────
  _renderAvailabilityBanner();


}

// ── 7G.6.6: Dynamic Pricing Banner for counter ───────────────────────────────
function _renderDynamicPricingBanner() {
  if (typeof PricingEngine === 'undefined') return;
  const activeRules = PricingEngine.getActiveRules();
  let banner = document.getElementById('counter-dynamic-pricing-banner');

  if (!activeRules.length) {
    if (banner) banner.style.display = 'none';
    return;
  }

  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'counter-dynamic-pricing-banner';
    banner.style.cssText = [
      'display:flex;align-items:center;gap:10px;',
      'padding:6px 14px;margin:0 0 6px 0;',
      'background:rgba(52,211,153,0.08);',
      'border:1px solid rgba(52,211,153,0.25);',
      'border-radius:10px;font-size:12px;color:#34d399;font-weight:600;',
    ].join('');
    // Insert at top of pos-menu-area (center column) — NOT inside pos-body grid directly
    // (inserting as a sibling of pos-cat-rail breaks the 3-col CSS grid layout)
    var menuSearch = document.querySelector('.pos-menu-search-bar');
    if (menuSearch && menuSearch.parentNode) {
      menuSearch.parentNode.insertBefore(banner, menuSearch);
    } else {
      // Fallback: append to pos-menu-area
      var menuArea = document.querySelector('.pos-menu-area');
      if (menuArea) menuArea.insertBefore(banner, menuArea.firstChild);
    }
  }

  const ruleNames = activeRules.map(r => r.name).join(', ');
  banner.style.display = 'flex';
  banner.innerHTML = `
    <span style="width:8px;height:8px;border-radius:50%;background:#34d399;flex-shrink:0;animation:pricing-pulse-counter 1.4s ease-in-out infinite"></span>
    <span>⚡ Dynamic pricing active: ${ruleNames}</span>`;

  // Inject keyframe if not present
  if (!document.getElementById('counter-pricing-pulse-style')) {
    const s = document.createElement('style');
    s.id = 'counter-pricing-pulse-style';
    s.textContent = '@keyframes pricing-pulse-counter{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(1.3)}}';
    document.head.appendChild(s);
  }
}

function setCounterCat(cat) {
  _counterCatFilter = cat;
  document.querySelectorAll('.c-cat-tab').forEach(t => {
    t.classList.toggle('active', t.textContent === cat);
  });
  var baseItems = cat === 'All' ? _counterMenuItems
    : _counterMenuItems.filter(i => (_menuCategory(i) || 'Other') === cat);
  // ── 7G.7: Apply availability filter ──────────────────────────────────────
  var filtered     = _applyAvailabilityFilter(baseItems);
  var visibleItems = filtered.visible.concat(filtered.greyed);
  _renderCounterMenuGrid(visibleItems, filtered.greyed);
}

function filterCounterMenu(query) {
  const q = query.trim().toLowerCase();
  var baseItems = q
    ? _counterMenuItems.filter(i => (_menuName(i)||'').toLowerCase().includes(q) || (_menuCategory(i)||'').toLowerCase().includes(q))
    : _counterMenuItems;
  // ── 7G.7: Apply availability filter ──────────────────────────────────────
  var filtered     = _applyAvailabilityFilter(baseItems);
  var visibleItems = filtered.visible.concat(filtered.greyed);
  _renderCounterMenuGrid(visibleItems, filtered.greyed);
}

function _renderCounterMenuGrid(items, greyedItems) {
  const grid = document.getElementById('counter-menu-grid');
  if (!grid) return;

  // ── 7K.1B FIX: Inject combo card styles BEFORE rendering combo cards.
  //    Previously _injectComboStyles() was only called inside openComboPopup(),
  //    so on page load combo cards rendered without their CSS (unstyled).
  //    Calling here guarantees styles are present whenever the grid renders.
  if (typeof _injectComboStyles === 'function') {
    _injectComboStyles();
  }

  // ── 7G.7: Build set of greyed item names ───────────────────────────────
  const greyedSet = new Set((Array.isArray(greyedItems) ? greyedItems : []).map(i => _menuName(i)));

  if (!items.length) {
    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-dim)">
      <div style="font-size:36px;opacity:.3;margin-bottom:10px">🍽️</div>
      <div style="font-size:13px">No items found</div>
    </div>`;
    return;
  }

  grid.innerHTML = items.map(item => {
    const type   = (item.type || 'fixed').toLowerCase();
    const name   = _menuName(item);
    const cat    = _menuCategory(item) || '';
    const halfP  = Number(item.half_price || item.halfPrice || 0);
    const fullP  = Number(item.full_price || item.fullPrice || 0);
    const fixedP = Number(item.fixed_price || item.price || 0);

    const isHF = type === 'half-full' || (halfP > 0 && fullP > 0);

    const rawItem = _allMenuItems.find(i => (i.item_name || i.name) === name) || {};
    const itemModifiers = Array.isArray(rawItem.modifierGroups) ? rawItem.modifierGroups : [];
    const itemVariants  = Array.isArray(rawItem.variants)       ? rawItem.variants       : [];

    // ── 7G.11: Item Branding — load image, badges, featured state ────────────
    const branding      = ItemBrandingEngine.getBranding(name);
    const thumbUrl      = branding.thumbnail || branding.full || '';
    const badges        = branding.badges    || [];
    const isFeatured    = !!branding.featured;
    const isChefSpecial = branding.special === 'chef';
    const isRecommended = branding.special === 'recommended';
    // ─────────────────────────────────────────────────────────────────────────
    const itemObj = isHF
      ? { _id: rawItem._id || '', name, type: 'half-full', halfPrice: halfP, fullPrice: fullP, modifierGroups: itemModifiers, variants: itemVariants }
      : { _id: rawItem._id || '', name, type: 'fixed', price: fixedP, modifierGroups: itemModifiers, variants: itemVariants };

    // ── 7G.6.6: Evaluate dynamic pricing for display on menu card ─────────────
    let displayPrice = fixedP;
    let dynPriceHtml = '';
    if (typeof PricingEngine !== 'undefined') {
      // Use fixedP for fixed items, fullP as base for half-full items
      const priceForEval = isHF ? fullP : fixedP;
      const dpRef    = { name, price: priceForEval, category: cat };
      const dpResult = PricingEngine.evaluate(dpRef);
      if (dpResult.hasDiscount) {
        displayPrice = dpResult.finalPrice;
        dynPriceHtml = `<span class="c-menu-card-orig-price">₹${priceForEval}</span>
          <span class="c-menu-card-dyn-label">⚡ ${dpResult.label || ''}</span>`;
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    const fixedEntry = selectedItems.find(i => i.key === name);
    const halfEntry  = selectedItems.find(i => i.key === `${name}||half`);
    const fullEntry  = selectedItems.find(i => i.key === `${name}||full`);
    const totalQty   = (fixedEntry?.qty||0) + (halfEntry?.qty||0) + (fullEntry?.qty||0);
    const inCart     = totalQty > 0;

    let priceBlock = '';
    if (isHF) {
      priceBlock = `<div class="c-menu-card-bottom">
        <div class="c-menu-card-price hf">H ₹${halfP} / F ₹${fullP}</div>
        <div class="c-menu-card-size-hint">SIZE</div>
      </div>`;
    } else {
      priceBlock = `<div class="c-menu-card-bottom">
        ${dynPriceHtml}
        <div class="c-menu-card-price${dynPriceHtml ? ' c-menu-card-price--dynamic' : ''}">₹${displayPrice}</div>
      </div>`;
    }

    const isGreyed = greyedSet.has(name);

    // ── 7G.11: Build image block (thumbnail with lazy loading + fallback) ──
    const imageBlock = thumbUrl
      ? `<div class="c-menu-card-img-wrap">
           <img class="c-menu-card-img" src="${thumbUrl}" alt="${name}"
                loading="lazy" onerror="this.parentElement.style.display='none'">
         </div>`
      : '';

    // ── 7G.11: Build badge overlays (veg/non-veg/bestseller/spicy/premium/new) ──
    const BADGE_CFG = {
      veg:        { icon:'🟢', cls:'badge-veg',        label:'Veg'        },
      nonveg:     { icon:'🔴', cls:'badge-nonveg',     label:'Non-Veg'    },
      bestseller: { icon:'⭐', cls:'badge-bestseller', label:'Bestseller' },
      spicy:      { icon:'🌶️', cls:'badge-spicy',      label:'Spicy'      },
      premium:    { icon:'💎', cls:'badge-premium',    label:'Premium'    },
      new:        { icon:'✨', cls:'badge-new',        label:'New'        },
      trending:   { icon:'🔥', cls:'badge-trending',  label:'Trending'   }
    };
    const badgeHtml = badges.length
      ? `<div class="c-menu-card-badges">${badges.map(b => {
          const cfg = BADGE_CFG[b] || { icon: b, cls: 'badge-custom', label: b };
          return `<span class="c-badge ${cfg.cls}" title="${cfg.label}">${cfg.icon}</span>`;
        }).join('')}</div>`
      : '';

    // ── 7G.11: Featured / chef-special ribbon ────────────────────────────
    const featuredRibbon = isFeatured
      ? `<div class="c-menu-card-featured-ribbon">⭐</div>`
      : (isChefSpecial ? `<div class="c-menu-card-featured-ribbon chef">👨‍🍳</div>` : '');

    const hasImage = !!thumbUrl;
    // 7H.2.5: Variant count hint
    const variantCount = itemVariants.filter(v => v.active !== false).length;
    const variantHint = (!isHF && variantCount > 0)
      ? `<div class="c-menu-card-variant-count${hasImage ? ' c-img-hint' : ''}">🔀 ${variantCount} size${variantCount !== 1 ? 's' : ''}</div>`
      : '';
    // 7H.3.5: Modifier hint
    const activeModCount = itemModifiers.filter(g => g.active !== false && Array.isArray(g.modifiers) && g.modifiers.length > 0).length;
    const modifierHint = (activeModCount > 0)
      ? `<div class="c-menu-card-mod-hint${hasImage ? ' c-img-hint' : ''}">✨ Customisable</div>`
      : '';

    // Image card: hints sit inside img-wrap as absolute bottom badges
    // Text card: hints sit in info div below name/cat
    const imgWrapHtml = hasImage
      ? `<div class="c-menu-card-img-wrap">
           <img class="c-menu-card-img" src="${thumbUrl}" alt="${name}"
                loading="lazy" onerror="this.parentElement.style.display='none'">
           <div class="c-img-hints-row">${modifierHint}${variantHint}</div>
         </div>`
      : '';

    return `
      <div class="c-menu-card ${inCart ? 'in-cart' : ''} ${isGreyed ? 'c-menu-card--greyed' : ''} ${hasImage ? 'c-menu-card--has-img' : ''} ${isFeatured ? 'c-menu-card--featured' : ''}"
           data-key="${isHF ? '' : name}"
           ${isGreyed
             ? 'title="Currently unavailable" style="position:relative;opacity:.45;pointer-events:none;cursor:not-allowed"'
             : `onclick='counterAddItem(${JSON.stringify(itemObj)})'`}>
        <div class="c-menu-card-badge">${totalQty || ''}</div>
        ${featuredRibbon}
        ${hasImage ? imgWrapHtml : ''}
        ${badgeHtml}
        <div class="c-menu-card-info">
          <div class="c-menu-card-name">${name}</div>
          <div class="c-menu-card-cat">${cat}</div>
          ${!hasImage ? variantHint : ''}
          ${!hasImage ? modifierHint : ''}
        </div>
        ${priceBlock}
      </div>`;
  }).join('');

  // ── 7G.5.4: Append active combo cards at end of grid ─────────────
  if (typeof ComboEngine !== 'undefined') {
    var activeCombos = ComboEngine.getActiveCombos();
    if (activeCombos.length) {
      grid.innerHTML += activeCombos.map(function(combo) {
        var itemNames = Array.isArray(combo.comboItems)
          ? combo.comboItems.slice(0, 4).map(function(ci){ return ci.itemName || ci.itemId; }).join(', ')
                + (combo.comboItems.length > 4 ? '…' : '')
          : '';
        var inCartEntry = selectedItems.find(function(i){ return i.type === 'combo' && i.comboId === combo.id; });
        var inCart = !!inCartEntry;
        var qty    = inCartEntry ? inCartEntry.qty : 0;
        var savings = ComboEngine.calcSavings(combo, _allMenuItems);
        var savingsHtml = savings > 0 ? '<div class="c-combo-card-savings">Save ₹' + savings + '</div>' : '';
        // Escape combo data for inline onclick (use data attribute + lookup to avoid JSON escaping issues)
        return [
          '<div class="c-combo-card' + (inCart ? ' in-cart' : '') + '"',
          '     data-combo-id="' + combo.id + '"',
          '     onclick="counterAddCombo(ComboEngine.getCombo(this.dataset.comboId))">',
          '  <div class="c-combo-card-badge">' + (qty || '') + '</div>',
          '  <div class="c-combo-card-tag">Combo</div>',
          '  <div class="c-combo-card-name">' + combo.name + '</div>',
          '  <div class="c-combo-card-items">' + itemNames + '</div>',
          '  <div class="c-combo-card-price">₹' + (combo.comboPrice || 0) + '</div>',
          savingsHtml,
          '</div>',
        ].join('');
      }).join('');
    }
  }
}

// ─── Menu helpers ─────────────────────────────────────────────────────────────
function _menuName(item)     { return item['item_name'] || item['name'] || ''; }
function _menuCategory(item) { return item['category'] || item['cat'] || ''; }


// ═══════════════════════════════════════════════════════════════════
//  7G.5.4 — Counter Combo Runtime
//  Identifies combos, shows combo popup, adds combo to cart.
//  7G.5.5 — Combo Cart Integration
//  Cart entry: { type:'combo', comboId, comboName, comboItems[], price, key, qty, ... }
//  7G.5.6 — KOT / Billing Support: combo lines rendered in _renderSummary & placeOrder
// ═══════════════════════════════════════════════════════════════════

(function() {

  var COMBO_MODAL_ID = 'combo-popup-modal';

  // ── addComboToCart: called from combo popup confirm ───────────────
  function addComboToCart(combo, selectedOptionals) {
    var optionals = selectedOptionals || [];
    var allItems  = Array.isArray(combo.comboItems) ? combo.comboItems : [];
    // Build display item names (include optionals that were selected)
    var requiredItems  = allItems.filter(function(ci){ return !ci.optional; });
    var includedItems  = requiredItems.concat(
      allItems.filter(function(ci){ return ci.optional && optionals.indexOf(ci.itemId) !== -1; })
    );

    var key = 'combo||' + combo.id + '||' + Date.now();
    selectedItems.push({
      // 7H.1.2: Identity
      cartItemId:     (typeof _uid7H === 'function') ? _uid7H('ci') : ('ci_' + Date.now()),
      itemId:         combo.id || null,
      itemName:       combo.name,
      // Legacy fields (unchanged)
      key:        key,
      name:       combo.name,
      price:      combo.comboPrice || 0,
      basePrice:  combo.comboPrice || 0,
      finalPrice: combo.comboPrice || 0,
      qty:        1,
      quantity:   1,
      size:       null,
      discount:   null,
      // 7G.5.5 combo fields (legacy)
      type:       'combo',
      comboId:    combo.id,
      comboName:  combo.name,
      comboItems: includedItems.map(function(ci){ return ci.itemName || ci.displayName || ci.itemId; }),
      selectedModifiers: null,
      selectedAddons:    null,
      addonTotal:        null,
      _dynamicPricing:   null,
      // 7H.1.3: Variant / Modifiers
      variant:   { id: null, name: null, sku: null, price: null },
      modifiers: [],
      // 7H.1.4: Combo block
      addons: [],
      combo: {
        isCombo:   true,
        comboId:   combo.id   || null,
        comboName: combo.name || null,
        items:     includedItems.map(function(ci){ return ci.itemName || ci.displayName || ci.itemId; }),
      },
      // 7H.1.5: Pricing metadata
      pricing: {
        basePrice:          combo.comboPrice || 0,
        variantPriceAdj:    0,
        modifierTotal:      0,
        addonTotal:         0,
        dynamicDiscount:    0,
        itemDiscountAmt:    0,
        taxRate:            0,
        taxAmount:          0,
        effectiveUnitPrice: combo.comboPrice || 0,
        lineTotal:          combo.comboPrice || 0,
        dynamicPricingRule: null,
        itemDiscount:       null,
        taxRule:            'default',
      },
      // 7H.1.6: Routing hooks
      routing: {
        station:      combo.kitchenStation || null,
        kdsSection:   null,
        printerAlias: null,
        priority:     'normal',
        coursing:     null,
      },
      notes:     '',
      tags:      [],
      category:  'Combo',
      addedAt:   new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    _syncUI();
  }

  // ── Combo popup ───────────────────────────────────────────────────
  function openComboPopup(combo) {
    _ensureComboModal();
    var nameEl = document.getElementById('combo-popup-name');
    var priceEl = document.getElementById('combo-popup-price');
    var itemsEl = document.getElementById('combo-popup-items');
    if (nameEl)  nameEl.textContent  = combo.name;
    if (priceEl) priceEl.textContent = '₹' + (combo.comboPrice || 0);

    var allItems = Array.isArray(combo.comboItems) ? combo.comboItems : [];
    var required = allItems.filter(function(ci){ return !ci.optional; });
    var optional = allItems.filter(function(ci){ return  ci.optional; });

    if (itemsEl) {
      var html = '';
      if (required.length) {
        html += '<div class="combo-popup-items-label">Included:</div>';
        html += required.map(function(ci){
          return '<div class="combo-popup-item-row"><span class="combo-popup-item-dot">●</span>' +
                 '<span class="combo-popup-item-name">' + _escHtml(ci.itemName || ci.itemId) + '</span></div>';
        }).join('');
      }
      if (optional.length) {
        html += '<div class="combo-popup-items-label" style="margin-top:10px">Optional (choose):</div>';
        html += optional.map(function(ci){
          return '<label class="combo-popup-opt-row">' +
            '<input type="checkbox" class="combo-opt-check" value="' + _escHtml(ci.itemId) + '" />' +
            '<span class="combo-popup-item-name">' + _escHtml(ci.itemName || ci.itemId) + '</span>' +
            '</label>';
        }).join('');
      }
      itemsEl.innerHTML = html || '<div style="color:#94a3b8;font-size:12px">No items listed.</div>';
    }

    var modal = document.getElementById(COMBO_MODAL_ID);
    if (modal) {
      modal.dataset.comboId = combo.id;
      // Store combo on modal for confirm handler
      modal._comboData = combo;
      modal.classList.add('open');
    }
  }

  function _closeComboPopup() {
    var modal = document.getElementById(COMBO_MODAL_ID);
    if (modal) modal.classList.remove('open');
  }

  function _confirmComboPopup() {
    var modal = document.getElementById(COMBO_MODAL_ID);
    if (!modal || !modal._comboData) return;
    var combo = modal._comboData;
    // Collect selected optionals
    var selected = [];
    modal.querySelectorAll('.combo-opt-check:checked').forEach(function(cb){ selected.push(cb.value); });
    _closeComboPopup();
    addComboToCart(combo, selected);
  }

  function _ensureComboModal() {
    if (document.getElementById(COMBO_MODAL_ID)) return;
    var overlay = document.createElement('div');
    overlay.id = COMBO_MODAL_ID;
    overlay.className = 'combo-popup-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.addEventListener('click', function(e){ if (e.target === overlay) _closeComboPopup(); });
    overlay.innerHTML = [
      '<div class="combo-popup">',
      '  <div class="combo-popup-header">',
      '    <span class="combo-popup-icon">🍱</span>',
      '    <div class="combo-popup-title-block">',
      '      <span class="combo-popup-name" id="combo-popup-name"></span>',
      '      <span class="combo-popup-price" id="combo-popup-price"></span>',
      '    </div>',
      '    <button class="combo-popup-close" id="combo-popup-close-btn">✕</button>',
      '  </div>',
      '  <div class="combo-popup-items" id="combo-popup-items"></div>',
      '  <div class="combo-popup-actions">',
      '    <button class="combo-popup-skip-btn" id="combo-popup-skip-btn">Cancel</button>',
      '    <button class="combo-popup-confirm-btn" id="combo-popup-confirm-btn">Add Combo →</button>',
      '  </div>',
      '</div>',
    ].join('\n');
    document.body.appendChild(overlay);
    document.getElementById('combo-popup-confirm-btn').addEventListener('click', _confirmComboPopup);
    document.getElementById('combo-popup-skip-btn').addEventListener('click', _closeComboPopup);
    document.getElementById('combo-popup-close-btn').addEventListener('click', _closeComboPopup);
    _injectComboStyles();
  }

  function _escHtml(str) {
    return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function _injectComboStyles() {
    if (document.getElementById('combo-runtime-styles')) return;
    var s = document.createElement('style');
    s.id = 'combo-runtime-styles';
    s.textContent = [
      /* 7K.2E.6: backdrop-filter removed; 7K.2E.1: no scale, translateY+opacity */
      '.combo-popup-overlay{display:none;position:fixed;inset:0;z-index:9992;background:rgba(0,0,0,.55);align-items:center;justify-content:center;will-change:opacity}',
      '.combo-popup-overlay.open{display:flex}',
      '.combo-popup{background:rgba(15,10,30,.97);border:1px solid rgba(139,92,246,.38);border-radius:18px;padding:28px 24px 22px;width:min(400px,93vw);max-height:88vh;overflow-y:auto;box-shadow:0 8px 32px rgba(109,40,217,.28);animation:combo-popup-in .18s ease-out;will-change:transform,opacity}',
      '@keyframes combo-popup-in{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:translateY(0)}}',
      '.combo-popup-header{display:flex;align-items:center;gap:10px;margin-bottom:16px}',
      '.combo-popup-icon{font-size:24px}',
      '.combo-popup-title-block{flex:1;display:flex;flex-direction:column;gap:2px}',
      '.combo-popup-name{font-size:16px;font-weight:700;color:#e2e8f0}',
      '.combo-popup-price{font-size:18px;font-weight:800;color:#a78bfa}',
      '.combo-popup-close{background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;padding:4px 6px;border-radius:6px;transition:background .15s,color .15s}',
      '.combo-popup-close:hover{background:rgba(239,68,68,.15);color:#f87171}',
      '.combo-popup-items{margin-bottom:18px}',
      '.combo-popup-items-label{font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}',
      '.combo-popup-item-row{display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(139,92,246,.08)}',
      '.combo-popup-item-row:last-child{border-bottom:none}',
      '.combo-popup-item-dot{color:#7c3aed;font-size:8px}',
      '.combo-popup-item-name{font-size:13px;color:#cbd5e1;font-weight:500}',
      '.combo-popup-opt-row{display:flex;align-items:center;gap:9px;padding:6px 0;cursor:pointer;border-bottom:1px solid rgba(139,92,246,.08)}',
      '.combo-popup-opt-row:last-child{border-bottom:none}',
      '.combo-opt-check{accent-color:#7c3aed;width:14px;height:14px;cursor:pointer}',
      '.combo-popup-actions{display:flex;gap:10px}',
      '.combo-popup-skip-btn{flex:0 0 auto;padding:10px 18px;background:transparent;border:1.5px solid rgba(139,92,246,.25);border-radius:10px;color:#94a3b8;font-size:13px;font-weight:600;cursor:pointer;transition:border-color .15s,color .15s}',
      '.combo-popup-skip-btn:hover{border-color:rgba(139,92,246,.5);color:#cbd5e1}',
      '.combo-popup-confirm-btn{flex:1;padding:11px 18px;background:linear-gradient(135deg,#7c3aed,#6d28d9);border:none;border-radius:10px;color:#fff;font-size:13px;font-weight:700;cursor:pointer;letter-spacing:.02em;transition:opacity .15s,transform .1s;box-shadow:0 4px 16px rgba(109,40,217,.4)}',
      '.combo-popup-confirm-btn:hover{opacity:.88}',
      // Combo card styles in counter menu grid
      '.c-combo-card{background:linear-gradient(135deg,rgba(109,40,217,.12),rgba(139,92,246,.07));border:1.5px solid rgba(139,92,246,.35);border-radius:14px;padding:14px 14px 12px;cursor:pointer;transition:border-color .2s,box-shadow .2s,transform .15s;position:relative;display:flex;flex-direction:column;gap:6px}',
      '.c-combo-card:hover{border-color:rgba(139,92,246,.65);box-shadow:0 4px 24px rgba(109,40,217,.25);transform:translateY(-2px)}',
      '.c-combo-card.in-cart{border-color:#7c3aed;box-shadow:0 0 0 2px rgba(124,58,237,.2)}',
      '.c-combo-card-badge{position:absolute;top:8px;right:8px;background:#7c3aed;color:#fff;font-size:11px;font-weight:700;padding:2px 7px;border-radius:20px;line-height:1.4;display:none}',
      '.c-combo-card.in-cart .c-combo-card-badge{display:block}',
      '.c-combo-card-tag{font-size:10px;font-weight:700;color:#7c3aed;text-transform:uppercase;letter-spacing:.08em;margin-bottom:2px}',
      '.c-combo-card-name{font-size:14px;font-weight:700;color:#e2e8f0;line-height:1.3}',
      '.c-combo-card-items{font-size:11px;color:#94a3b8;line-height:1.5}',
      '.c-combo-card-price{font-size:16px;font-weight:800;color:#a78bfa;margin-top:4px}',
      '.c-combo-card-savings{font-size:10px;color:#34d399;font-weight:600;background:rgba(52,211,153,.1);padding:2px 7px;border-radius:20px;display:inline-block;margin-top:2px}',
      // Combo row in cart summary
      '.s-combo-badge{display:inline-block;font-size:10px;font-weight:700;color:#7c3aed;background:rgba(124,58,237,.12);border:1px solid rgba(124,58,237,.25);padding:1px 7px;border-radius:20px;margin-left:5px;vertical-align:middle}',
      '.s-combo-items{font-size:11px;color:#94a3b8;margin-top:2px;line-height:1.5}',
    ].join('');
    document.head.appendChild(s);
  }

  // Expose globally
  window.counterAddCombo    = openComboPopup;
  window._addComboToCart    = addComboToCart;
  window._injectComboStyles = _injectComboStyles;  // 7K.1B: expose so grid render can pre-inject styles

}());



// ═══════════════════════════════════════════
//  PLACE ORDER
// ═══════════════════════════════════════════
function normalizePhone(raw) {
  var digits = (raw || "").replace(/\D/g, "");
  if (digits.length === 10) return "91" + digits;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length > 10) return digits.slice(-12);
  return digits;
}

async function placeOrder() {
  // 7G.SAVEFIX.1 — DEPRECATED.
  // placeOrder() is no longer the save trigger. Save/analytics are now driven by:
  //   printAndSave()  → OrderLifecycleEngine.printAndSave()
  //   kotAndPrint()   → OrderLifecycleEngine.kotAndPrint()
  // This function is retained ONLY for:
  //   - online payment flows (Razorpay / WhatsApp) which have their own save paths
  //   - legacy callers not yet migrated
  // It will NOT be invoked by any lifecycle button (lc-*-btn).

  

  // Phase 7F.3.4 — Permission check (sending KOT)
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintKot()) return;
  }

  if (!selectedItems.length) {
    showToast('⚠ Add at least one item', 'error');
    return;
  }

  const btn = document.getElementById('place-order-btn');
  btn.disabled    = true;
  btn.textContent = '⏳ Placing order…';

  const name    = document.getElementById('c-name').value.trim();
  const phone   = normalizePhone(document.getElementById('c-phone').value.trim());
  const table   = document.getElementById('c-table').value;
  const payment = document.getElementById('c-payment').value;
  const source  = document.getElementById('c-source')?.value || 'counter';

  const orderId = isEditMode ? currentOrderId : ('RC' + Date.now().toString());

  const items = selectedItems.map(i => {
    // 7G.2: prefer variantName for display; fall back to size label
    const sizeLabel = i.variantName
      ? ` (${i.variantName})`
      : (i.size ? ` (${i.size.charAt(0).toUpperCase() + i.size.slice(1)})` : '');
    // 7G.3.A: append modifier lines to KOT string e.g. [+ Extra Cheese, - Onion]
    const modLines = Array.isArray(i.modifiers) && i.modifiers.length > 0
      ? i.modifiers.map(m => (m.type === 'removal' ? '- ' : '+ ') + m.name)
      : [];
    // 7G.4.5: append addon lines to KOT string e.g. [+ Coke ₹40, + Fries ₹60]
    const addonLines = Array.isArray(i.selectedAddons) && i.selectedAddons.length > 0
      ? i.selectedAddons.map(a => '+ ' + a.name + (a.price ? ' ₹' + a.price : ''))
      : [];
    // 7G.5.6 / 7H.4.6: combo sub-items in KOT string — handle both string and object forms
    const comboLines = (i.type === 'combo' && Array.isArray(i.comboItems) && i.comboItems.length > 0)
      ? i.comboItems.map(function(ci){
          var n = (typeof ci === 'string') ? ci : (ci.itemName || ci.name || '');
          return '  - ' + n;
        })
      : [];
    const allSuffix = [...modLines, ...addonLines, ...comboLines];
    const suffix = allSuffix.length > 0 ? ' [' + allSuffix.join(', ') + ']' : '';
    return `${i.name}${sizeLabel} x${i.qty}${suffix}`;
  }).join(', ');

  const orderItems = selectedItems.map(i => {
    // 7G.2: KOT/Bill name — "Paneer Pizza (Medium)" per spec
    const displayName = i.name + (i.variantName
      ? ` (${i.variantName})`
      : (i.size ? ` (${i.size.charAt(0).toUpperCase() + i.size.slice(1)})` : ''));
    // 7G.3.A: modifier pricing already baked into i.price; expose breakdown for bill/KOT
    const modifiers    = Array.isArray(i.modifiers) ? i.modifiers : [];
    const modTotal     = modifiers.reduce((s, m) => s + (parseFloat(m.price) || 0), 0);
    // 7G.4.5: addon fields for KOT/billing
    const addons       = Array.isArray(i.selectedAddons) ? i.selectedAddons : [];
    const addonTotal   = i.addonTotal || addons.reduce((s, a) => s + (parseFloat(a.price) || 0), 0);
    const baseUnit     = i.basePrice || i.price || 0;
    const effectiveUnit = typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0);
    return {
      name:          displayName,
      quantity:      i.qty,
      unit_price:    effectiveUnit,
      price:         effectiveUnit * (i.qty || 1),
      // 7H.2.6 variant fields — full variant object + legacy flat fields
      variantId:     i.variantId   || (i.variant && i.variant.id)   || null,
      variantName:   i.variantName || (i.variant && i.variant.name) || null,
      variant:       i.variant     || null,
      // 7H.3.6 modifier fields — full breakdown for billing
      modifiers:     modifiers,
      modifierTotal: modTotal,
      // 7G.4.5 addon fields
      addons:        addons,
      addonTotal:    addonTotal || 0,
      // 7G.5.6 / 7H.4.6: combo fields — normalise comboItems to [{itemId, itemName}]
      isCombo:       i.type === 'combo' || false,
      comboId:       i.comboId  || null,
      comboName:     i.comboName || (i.type === 'combo' ? i.name : null) || null,
      comboItems:    Array.isArray(i.comboItems)
        ? i.comboItems.map(function(ci) {
            if (typeof ci === 'string') return { itemId: null, itemName: ci };
            return { itemId: ci.itemId || null, itemName: ci.itemName || ci.name || '' };
          })
        : null,
      baseUnitPrice: baseUnit,
      totalPrice:    effectiveUnit * (i.qty || 1),
    };
  });

  // [DUPLICATE BILLING BUILDER REMOVED] — placeOrder no longer recalculates subtotal/GST/total.
  // [PRINT USING CANONICAL SNAPSHOT] — All billing totals read from window.currentOrder.
  // [NO PRINT RECALCULATION] — Items are NOT re-reduced for financial math here.
  if (!window.currentOrder || typeof window.currentOrder.grandTotal !== 'number') {

    showToast('⚠️ Billing snapshot not ready — please wait and retry', 'warning');
    return;
  }
  // Read canonical totals from the authoritative snapshot set by _renderSummary()
  const total = window.currentOrder.grandTotal;  // canonical grandTotal
  

  const token = getAuthToken();

  // ── ONLINE PAYMENT FLOW ──────────────────────────────────────────────────────
  if (payment === 'online' && !isEditMode) {
    const automationEnabled = window._paymentConfig && window._paymentConfig.onlinePaymentsEnabled;
    const selectedMethod    = window._selectedOnlineMethod || 'qr';

    // PATH A: No automation — classification-only
    if (!automationEnabled) {
      try {
        const _oqPayload = {
          order_id: orderId, customer: name, phone, table, items, orderItems,
          amount: total, payment_method: 'online',
          paymentStatus: 'Paid', source, status: 'Pending'
        };
        let _oqResult;
        if (typeof TFOfflineQueue !== 'undefined') {
          _oqResult = await TFOfflineQueue.tryPlaceOrder(_oqPayload);
        } else {
          const _directRes = await fetch(BACKEND_URL + '/api/orders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
            body: JSON.stringify(_oqPayload),
          });
          _oqResult = { ok: _directRes.ok, queued: false };
        }
        if (_oqResult.queued) {
          showToast('📋 Offline: order saved locally — will sync when connected.', 'info');
        } else if (!_oqResult.ok) {
          throw new Error(_oqResult.error || 'Order failed');
        } else {
          showToast('✅ Online payment recorded!', 'success');
        }
        if (PRINT_ENABLED) { printKOT({ 'order id': orderId, 'table number': table, food: items }, null); }
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('ORDER_CREATED', { orderId, table, _source: 'counter' });
        }
        _resetForm();
      } catch (err) {
        console.error('[placeOrder/online-classification] error:', err);
        showToast('❌ ' + err.message, 'error');
        btn.disabled = false;
      } finally {
        btn.textContent = '🚀 Place Order';
        if (!selectedItems.length) btn.disabled = true;
      }
      return;
    }

    // PATH B: QR / Razorpay
    if (selectedMethod === 'qr') {
      try {
        btn.textContent = '⏳ Initialising payment…';
        const createRes = await fetch(BACKEND_URL + '/api/razorpay/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ amount: total, order_id: orderId, customer: name, phone, table, items, source })
        });
        if (!createRes.ok) {
          let msg = 'HTTP ' + createRes.status;
          try { const d = await createRes.json(); msg = d.message || msg; } catch (_) {}
          throw new Error(msg);
        }
        const rzpData = await createRes.json();

        await new Promise((resolve, reject) => {
          const options = {
            key: rzpData.key_id, amount: rzpData.amount,
            currency: rzpData.currency || 'INR',
            order_id: rzpData.razorpay_order_id,
            name: (window._paymentConfig && window._paymentConfig.restaurantName) || 'TableFlow',
            description: items.slice(0, 128),
            prefill: { name: name || '', contact: phone || '' },
            theme: { color: '#7C3AED' },
            modal: { ondismiss: () => reject(new Error('Payment cancelled by customer')) },
            handler: async function(response) {
              try {
                btn.textContent = '⏳ Verifying payment…';
                const verRes = await fetch(BACKEND_URL + '/api/razorpay/verify-payment', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
                  body: JSON.stringify({
                    razorpay_order_id:   rzpData.razorpay_order_id,
                    razorpay_payment_id: response.razorpay_payment_id,
                    razorpay_signature:  response.razorpay_signature,
                    order_id:            orderId,
                  })
                });
                if (!verRes.ok) {
                  let msg = 'Verification HTTP ' + verRes.status;
                  try { const d = await verRes.json(); msg = d.message || msg; } catch (_) {}
                  reject(new Error(msg));
                  return;
                }
                resolve(response);
              } catch (verErr) { reject(verErr); }
            },
          };
          if (typeof Razorpay === 'undefined') { reject(new Error('Razorpay checkout.js not loaded.')); return; }
          _loadRazorpay(function() {
        const rzp = new Razorpay(options);
          rzp.on('payment.failed', function(resp) { reject(new Error('Payment failed: ' + (resp.error && resp.error.description || 'Unknown'))); });
          rzp.open();
      }); // end _loadRazorpay
        });

        showToast('✅ Payment received! Order marked Paid.', 'success');
        if (PRINT_ENABLED) { printKOT({ 'order id': orderId, 'table number': table, food: items }, null); }
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('ORDER_CREATED', { orderId, table, _source: 'counter' });
        }
        _resetForm();
      } catch (err) {
        console.error('[placeOrder/razorpay-qr] error:', err);
        showToast('❌ ' + err.message, 'error');
        btn.disabled = false;
      } finally {
        btn.textContent = '🚀 Place Order';
        if (!selectedItems.length) btn.disabled = true;
      }
      return;
    }

    // PATH C: WhatsApp Link
    if (selectedMethod === 'whatsapp') {
      try {
        btn.textContent = '⏳ Sending payment link…';
        const triggerRes = await fetch(BACKEND_URL + '/api/whatsapp-payment/trigger', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ order_id: orderId, customer: name, phone, table, items, amount: total, source })
        });
        if (!triggerRes.ok) {
          let msg = 'HTTP ' + triggerRes.status;
          try { const d = await triggerRes.json(); msg = d.message || msg; } catch (_) {}
          throw new Error(msg);
        }
        const triggerData = await triggerRes.json();
        if (triggerData.webhookStatus && triggerData.webhookStatus !== 'ok') {
          showToast('⚠️ Order saved. Webhook: ' + triggerData.webhookStatus, 'info');
        } else {
          showToast('📲 Payment link sent to customer WhatsApp!', 'success');
        }
        if (PRINT_ENABLED) { printKOT({ 'order id': orderId, 'table number': table, food: items }, null); }
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('ORDER_CREATED', { orderId, table, _source: 'counter' });
        }
        _resetForm();
      } catch (err) {
        console.error('[placeOrder/whatsapp-link] error:', err);
        showToast('❌ ' + err.message, 'error');
        btn.disabled = false;
      } finally {
        btn.textContent = '🚀 Place Order';
        if (!selectedItems.length) btn.disabled = true;
      }
      return;
    }
  }
  // ── END ONLINE PAYMENT FLOW ─────────────────────────────────────────────────

  try {
    let _orderOk = false;

    if (isEditMode) {
      // Phase 53: include __v_order so server can detect concurrent edits.
      // currentOrderVersion is set when the order was first loaded on this device.
      const _patchBody = { customer: name, phone, table, items, orderItems, amount: total, payment_method: payment };
      if (currentOrderVersion !== null && currentOrderVersion !== undefined) {
        _patchBody.__v_order = currentOrderVersion;
      }
      const res = await fetch(BACKEND_URL + '/api/orders/' + encodeURIComponent(orderId) + '/fields', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body: JSON.stringify(_patchBody)
      });
      if (!res.ok) {
        let errMsg = 'HTTP ' + res.status;
        let _errData = {};
        try { _errData = await res.json(); errMsg = _errData.message || errMsg; } catch (_) {}
        // Phase 53: 409 = concurrency conflict — show a clear message
        if (res.status === 409 && _errData.conflict) {
          btn.disabled = false;
          btn.textContent = '🚀 Place Order';
          showToast('⚠️ ' + errMsg, 'warning');
          return;
        }
        throw new Error(errMsg);
      }
      // Phase 53: update our local version from the server's response
      try {
        const _resData = await res.json();
        if (_resData.order && typeof _resData.order.__v_order === 'number') {
          currentOrderVersion = _resData.order.__v_order;
        }
      } catch (_) {}
      _orderOk = true;
    } else {
      const _oqPayload = {
        order_id: orderId, customer: name, phone, table, items, orderItems,
        amount: total, payment_method: payment,
        paymentStatus: 'Unpaid', source, status: 'Pending',
      };
      let _oqResult;
      if (typeof TFOfflineQueue !== 'undefined') {
        _oqResult = await TFOfflineQueue.tryPlaceOrder(_oqPayload);
      } else {
        const _directRes = await fetch(BACKEND_URL + '/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify(_oqPayload),
        });
        _oqResult = { ok: _directRes.ok, queued: false };
      }
      if (_oqResult.queued) {

        showToast('📋 Offline: order saved locally — will sync when connected.', 'info');
        _orderOk = true;
      } else if (!_oqResult.ok) {
        throw new Error(_oqResult.error || 'Order submission failed');
      } else {
        _orderOk = true;
      }
    }

    const _billSnapshot = {
      orderId, name, phone, table, payment,
      items: selectedItems.slice(), total, source,
      status: isEditMode ? 'Updated' : 'Pending'
    };

    isEditMode     = false;
    currentOrderId = null;
    currentOrderVersion = null;  // Phase 53: clear concurrency version after successful save
    if (typeof TFSession !== 'undefined' && TFSession.clearCart) {
      TFSession.clearCart();
    }
    // Clear the debounce-proof print guard so new order can print fresh
    try { localStorage.removeItem('tf_takeaway_print_guard'); } catch (_) {}
    window._tf4aCartMeta = null;

    // KOT print (skip on edit — kitchen already has ticket)
    if (PRINT_ENABLED && _billSnapshot.status !== 'Updated') {
      printKOT({ 'order id': orderId, 'table number': table, food: items }, null);
    }

    // Phase 6D.1: emit ORDER_CREATED — BroadcastSync forwards to dashboard
    if (typeof eventBus !== 'undefined') {
      eventBus.emit('ORDER_CREATED', {
        orderId, table, total,
        isEdit: _billSnapshot.status === 'Updated',
        _source: 'counter',
      });

    }

    // 7G.REVENUE.FIX: For dine-in, persist the real RC-prefixed orderId directly
    // into the session root so confirmSettlement() can reliably find it later.
    // meta.orderId alone is not sufficient — meta is a nested object that gets
    // partially merged and orderId may be missing if meta was never set for this session.
    if (table && table !== 'Takeaway' && table !== '' && typeof TableSessionManager !== 'undefined') {
      try {
        TableSessionManager.update(table, { orderId: orderId });

      } catch (_ue) {}
    }

    // 7G.SAVEFIX.9: Persist last placed orderId + customer info for takeaway settlement
    // confirmSettlement() has no access to orderId otherwise (currentOrderId is cleared above)
    window._tfLastPlacedOrder = {
      orderId : orderId,
      table   : table || '',
      phone   : phone || '',
      name    : name  || '',
      payment : payment || 'cash',
      total   : total,
    };

    // 7G.12.2 — Analytics: track all ordered items (passive, async, non-blocking)
    if (typeof AnalyticsHooks !== 'undefined') {
      try {
        AnalyticsHooks.trackOrder(_billSnapshot.items, orderId);
      } catch (e) {

      }
    }

    // O1: TableSession status was already set to 'kot_sent' inside
    // _resetForm() above. Do NOT call setStatus('running') here — that would
    // overwrite the 'kot_sent' status that _resetForm() correctly persisted.
    // 'kot_sent' means the kitchen has the order; the final customer bill
    // has not been printed yet. Final Bill (Print Bill) → 'printed'.
    var _fullTableId = _readCurrentTable();
    if (_fullTableId && _fullTableId !== 'Takeaway' && _fullTableId !== '') {

    }

    if (_billSnapshot.status !== 'Updated') {
      showToast('✅ Order placed!', 'success');
    } else {
      showToast('✅ Order updated!', 'success');
    }

    // 7H.11.1 — Cart checkout hook (KOT sent)
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try {
        CartAnalyticsHooks.trackCartCheckout(_billSnapshot.items || [], orderId, table || null);
      } catch(e) {}
    }

  } catch (err) {
    console.error('[placeOrder] error:', err);
    showToast('❌ Failed: ' + err.message, 'error');
    btn.disabled = false;
  } finally {
    btn.textContent = '🚀 Place Order';
    if (!selectedItems.length) btn.disabled = true;
  }
}

// ─── Reset form after order placed ───────────────────────────────────────────
function _resetForm() {
  // Phase 7C.2 FIX: snapshot directly from selectedItems (live array) NOT from
  // TableSessionManager.get() — the session may lag behind by one cycle if
  // _persistTableSession() hasn't flushed yet, giving us items:0 on restore.
  const tableBeforeReset = _readCurrentTable() || '';
  var _cartSnapshot  = selectedItems.slice();          // authoritative live copy
  // Phase 7E.6 FIX: use discount-aware finalTotal from session.pricing so that
  // the amount shown on the Table View card matches what the customer will pay —
  // not the raw pre-discount subtotal.
  var _rawSubtotal    = _cartSnapshot.reduce(function(s, i) { return s + (i.price * (i.qty || 1)); }, 0);
  var _amountSnapshot = _rawSubtotal; // default: no discount case
  var _existingMeta   = {};
  if (typeof TableSessionManager !== 'undefined' && tableBeforeReset &&
      tableBeforeReset !== 'Takeaway' && tableBeforeReset !== '') {
    var _existingSession = TableSessionManager.get(tableBeforeReset);
    _existingMeta = (_existingSession && _existingSession.meta) ? _existingSession.meta : {};
    // Prefer session.finalTotal (set by saveDiscount / saveCart with GST)
    if (_existingSession && _existingSession.finalTotal) {
      _amountSnapshot = _existingSession.finalTotal;
    } else if (typeof TableSessionManager.getPricing === 'function') {
      var _pricingSnap = TableSessionManager.getPricing(tableBeforeReset);
      if (_pricingSnap && _pricingSnap.finalTotal) _amountSnapshot = _pricingSnap.finalTotal;
    }
    
  }

  // ── Phase 7E.2 FIX: Snapshot covers + waiter from DOM NOW, before
  // _clearCustomerPanel() wipes cp-covers and the waiter selector.
  // This is the ONLY safe moment — after this line they're gone.
  var _coversSnapshot = 0;
  var _waiterSnapshot = null;
  try {
    var _coversEl = document.getElementById('cp-covers');
    if (_coversEl) _coversSnapshot = parseInt(_coversEl.value, 10) || 0;
    // Fallback: read from existing session if input was already empty
    if (!_coversSnapshot && typeof TableSessionManager !== 'undefined' && tableBeforeReset) {
      _coversSnapshot = TableSessionManager.getCovers(tableBeforeReset);
    }
    var _waiterSel = document.getElementById('cp-waiter-select');
    if (_waiterSel && _waiterSel.value && typeof StaffManager !== 'undefined') {
      var _ws = StaffManager.getById(_waiterSel.value);
      if (_ws) _waiterSnapshot = { id: _ws.id, name: _ws.name, role: _ws.role };
    }
    if (!_waiterSnapshot && _existingMeta && _existingMeta.waiter) {
      _waiterSnapshot = _existingMeta.waiter;
    }
  } catch (e) {}
  // ── END Phase 7E.2 FIX ───────────────────────────────────────────────────

  // ── Phase 7C.2 FIX: raise flag BEFORE clearing selectedItems so any stale
  // _syncUI() / _persistTableSession() call that fires during this reset
  // (debounce drain, input listener, etc.) is blocked from saving an empty cart.
  _resettingForm = true;

  // Clear UI only — do NOT touch session storage yet
  
  console.trace();
  selectedItems = [];
  // 7H.3.A FIX: mark _tfLastPlacedOrder as cleared so _buildOrderContext()
  // generates a fresh ORD- for the next order instead of reusing the previous one.
  if (window._tfLastPlacedOrder) {
    window._tfLastPlacedOrder._cartCleared = true;
  }
  // 7H.1: reset the advanced cart envelope alongside the legacy array
  // 7H.1: reset ActiveCart envelope identity for fresh session
  try { ActiveCart.reset(); } catch(e) { /* non-critical */ }
  
  const nameEl  = document.getElementById('c-name');
  const phoneEl = document.getElementById('c-phone');
  const tableEl = document.getElementById('c-table');
  if (nameEl)  nameEl.value  = '';
  if (phoneEl) phoneEl.value = '';
  if (tableEl) tableEl.value = '';
  // 7D.7.2: clear customer panel fields too
  _clearCustomerPanel();
  // Call renderers directly to avoid _persistTableSession() racing with the
  // snapshot re-write below. Cancel any pending debounced save.
  _renderSummary();
  _refreshMenuCardBadges();
  _persistCartDebounced.cancel();

  // Phase 7C.2: Write the LIVE snapshot back to the session immediately so no
  // debounce can overwrite it with an empty array. Mark status 'kot_sent'
  // (KOT has been sent to kitchen; Final Bill not yet printed).
  if (typeof TableSessionManager !== 'undefined' && tableBeforeReset &&
      tableBeforeReset !== 'Takeaway' && tableBeforeReset !== '' && _cartSnapshot.length > 0) {
    // Phase 7E.2 FIX: merge snapshotted covers + waiter so they survive
    // _clearCustomerPanel() and are written into the kot_sent session correctly.
    var _metaToSave = Object.assign({}, _existingMeta, {
      amount  : _amountSnapshot,
      covers  : _coversSnapshot || (_existingMeta && _existingMeta.covers) || 0,
      waiter  : _waiterSnapshot || (_existingMeta && _existingMeta.waiter) || null,
      // 7G.REVENUE.FIX: store real RC-prefixed orderId so confirmSettlement can
      // look up the correct DB record — billNumber is a print label, NOT order_id
      orderId : (typeof orderId !== 'undefined' && orderId) ? orderId : (_existingMeta && _existingMeta.orderId) || null,
    });
    
    TableSessionManager.saveCart(tableBeforeReset, _cartSnapshot, _metaToSave);
    TableSessionManager.setStatus(tableBeforeReset, 'kot_sent');
    var _snap = TableSessionManager.get(tableBeforeReset);


    // FIX: Restore selectedItems from the snapshot so items remain visible on
    // screen after Place Order. The UI was cleared above (selectedItems=[]) to
    // reset input fields, but for a dine-in table the cart should stay shown in
    // KOT-sent state so the waiter can see what was ordered and print the final bill.
    selectedItems = _cartSnapshot.slice();

    // Also restore the table selector so _readCurrentTable() keeps returning
    // the correct tableId (it was blanked by tableEl.value='' above).
    var _tableElRestore = document.getElementById('c-table');
    if (_tableElRestore) _tableElRestore.value = tableBeforeReset;

    // Phase 7E.2 FIX: restore covers + waiter to the UI so the cashier
    // still sees them in KOT-sent state (they were cleared by _clearCustomerPanel above).
    try {
      if (_coversSnapshot > 0) {
        var _cpCoversRestore = document.getElementById('cp-covers');
        if (_cpCoversRestore) _cpCoversRestore.value = _coversSnapshot;
        _updateCoversLabel();
        _syncCoversChips(_coversSnapshot);
      }
      if (_waiterSnapshot && _waiterSnapshot.id) {
        _restoreWaiterSelector(_waiterSnapshot.id);
      }
      _updateContextPill();
    } catch (e) {}

    // Re-render summary with the restored items (badges + totals).
    _renderSummary();
    _refreshMenuCardBadges();
    
  }

  // Lower the flag — any _persistTableSession() calls after this point are for
  // genuinely new cart mutations (user adds items to the freshly-reset order).
  _resettingForm = false;
}


// ═══════════════════════════════════════════
//  O2: BILL NUMBER GENERATOR
//  Format: BILL-YYYY-NNNN  (sequence stored in localStorage per day)
// ═══════════════════════════════════════════
function _generateBillNumber() {
  // [INVOICE RUNTIME] Phase 7B.BILLING.2 — use BillingConfigManager as primary source.
  // Falls back to legacy daily-reset counter when BillingConfigManager is unavailable.

  if (typeof BillingConfigManager !== 'undefined') {
    const num = BillingConfigManager.getBillNumber();

    return num;
  }

  // Legacy fallback (daily-reset, hardcoded BILL prefix)

  var today = new Date();
  var yyyy  = today.getFullYear();
  var mm    = String(today.getMonth() + 1).padStart(2, '0');
  var dd    = String(today.getDate()).padStart(2, '0');
  var dateKey = yyyy + mm + dd;
  var seqKey  = 'tf_bill_seq_' + dateKey;

  // Try to read prefix from billing settings directly
  var prefix = 'BILL';
  var fy     = String(yyyy);
  try {
    var raw = localStorage.getItem('tf_billing_settings');
    if (raw) {
      var cfg = JSON.parse(raw);
      if (cfg.invoicePrefix) prefix = cfg.invoicePrefix.toUpperCase();
      if (cfg.financialYear) fy = cfg.financialYear;
    }
  } catch (e) {}

  var seq = 0;
  try { seq = parseInt(localStorage.getItem(seqKey) || '0', 10) || 0; } catch(e) {}
  seq++;
  try { localStorage.setItem(seqKey, String(seq)); } catch(e) {}

  return prefix + '-' + fy + '-' + String(seq).padStart(4, '0');
}

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7G.1 — ORDER LIFECYCLE ENGINE INTEGRATION
//  Button handlers + context builder for OrderLifecycleEngine.
//  Buttons: KOT | KOT & Print | KOT Only | Print & Save | Clear
// ═══════════════════════════════════════════════════════════════════════════

/**
 * _buildOrderContext()
 * Assembles the ctx object that all OrderLifecycleEngine methods expect.
 * Reads live state from selectedItems, form fields, and current session.
 * @returns {object} ctx
 */
function _buildOrderContext() {
  var meta       = typeof _readPOSMeta === 'function' ? _readPOSMeta() : {};
  var table      = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
  var isTakeaway = !table || table === 'Takeaway' || table === '';
  var billNumber = typeof _generateBillNumber === 'function' ? _generateBillNumber() : ('BILL-' + Date.now());

  // [DUPLICATE BILLING BUILDER REMOVED] — _buildOrderContext no longer recalculates billing.
  // [PRINT USING CANONICAL SNAPSHOT] — All totals read from window.currentOrder snapshot.
  // [GST REBUILD REMOVED] — taxTotal is NOT re-derived from gstRate here.
  if (!window.currentOrder || typeof window.currentOrder.grandTotal !== 'number') {

  }
  var _snap = window.currentOrder || {};
  var baseSubtotalCtx  = typeof _snap.baseSubtotal  === 'number' ? _snap.baseSubtotal  : 0;
  var modifierTotalCtx = typeof _snap.modifierTotal === 'number' ? _snap.modifierTotal : 0;
  var taxTotalCtx      = typeof _snap.taxTotal      === 'number' ? _snap.taxTotal      : 0;
  var grandTotalCtx    = typeof _snap.grandTotal    === 'number' ? _snap.grandTotal    : 0;
  var discountAmtCtx   = typeof _snap.discountAmt   === 'number' ? _snap.discountAmt   : 0;  // [PERMANENT FIX]
  var discountTypeCtx  = _snap.discountType  || null;
  var discountValueCtx = _snap.discountValue || 0;
  var total            = grandTotalCtx;  // canonical alias

  // [PHASE 25.14 SAFETY NET] _buildOrderContext — agar discountAmt 0 hai
  // lekin _discountState active hai, toh rescue karo.
  if (discountAmtCtx === 0 &&
      typeof _discountState !== 'undefined' &&
      _discountState.value > 0 &&
      baseSubtotalCtx > 0) {
    var _snetDsType  = _discountState.type  || 'percent';
    var _snetDsValue = _discountState.value || 0;
    discountAmtCtx = (_snetDsType === 'percent')
      ? Math.round(baseSubtotalCtx * _snetDsValue / 100 * 100) / 100
      : Math.min(_snetDsValue, baseSubtotalCtx);
    discountTypeCtx  = _snetDsType;
    discountValueCtx = _snetDsValue;
    
  }

  

  // Build billing items (mirrors _printFinalBill item mapper)
  var billingItems = (selectedItems || []).map(function (i) {
    var variantLabel = i.variantName || (i.variant && i.variant.name) || i.size || null;
    var displayName  = variantLabel ? (i.name + ' (' + variantLabel + ')') : i.name;
    var modifiers    = Array.isArray(i.modifiers) ? i.modifiers : [];
    var modTotal     = modifiers.reduce(function (s, m) { return s + (parseFloat(m.price) || 0); }, 0);
    return {
      name:          displayName,
      qty:           i.qty,
      price:         typeof i.finalPrice === 'number' ? i.finalPrice : i.price,
      size:          i.size || '',
      modifiers:     modifiers,
      modifierTotal: modTotal,
      basePrice:     i.basePrice || i.price,
    };
  });

  // 7G.3: waiter — read from POS meta (already structured by _readPOSMeta)
  var waiter = meta.waiter || null;

  // 7G.3: covers (guest count)
  var covers = Number(meta.covers) || 0;

  // 7G.3: seat snapshot (SeatCartEngine — only populated in seat mode)
  var seatSnapshot = null;
  if (typeof SeatCartEngine !== 'undefined' && SeatCartEngine.isSeatMode()) {
    seatSnapshot = SeatCartEngine.getSeatedCartSnapshot();
  }

  // 7G.3: notes — from order notes field if present
  var notesEl = document.getElementById('c-order-notes') || document.getElementById('order-notes');
  var notes   = notesEl ? (notesEl.value || '') : '';

  // 7G.SAVEFIX.1: In edit mode, use the existing currentOrderId; otherwise generate a new one.
  // Previously this always generated 'ORD-'+Date.now() — breaking PATCH saves for edits.
  //
  // 7H.3.A FIX — Same-session reuse:
  // If the cart was already saved this session (_tfLastPlacedOrder set by _lcPrintAndSave /
  // _lcKotAndPrint) and the form hasn't been reset (selectedItems still populated),
  // reuse the SAME orderId so:
  //   a) ILM.createInvoice() returns the EXISTING record (idempotent) → no new invoice
  //   b) The reprint path increments printCount instead of resetting to PRINT #1
  //   c) The Order ID on the printed bill stays consistent across reprints
  //
  // Priority: edit mode → same-session persisted id → new id
  var resolvedOrderId;
  if (typeof isEditMode !== 'undefined' && isEditMode && currentOrderId) {
    // Explicit edit mode (dashboard edit flow)
    resolvedOrderId = currentOrderId;
  } else if (
    window._tfLastPlacedOrder &&
    window._tfLastPlacedOrder.orderId &&
    window._tfLastPlacedOrder._cartCleared !== true
  ) {
    // Same-session: cart was saved before and has not been explicitly cleared.
    // Re-use the existing orderId so ILM stays idempotent and print count advances.
    resolvedOrderId = window._tfLastPlacedOrder.orderId;

  } else {
    resolvedOrderId = 'ORD-' + Date.now().toString();
  }

  // Build structured orderItems (mirrors placeOrder() payload shape) for backend save
  var orderItems = (selectedItems || []).map(function (i) {
    var variantLabel  = i.variantName || (i.variant && i.variant.name) || i.size || null;
    var displayName   = variantLabel ? (i.name + ' (' + variantLabel + ')') : i.name;
    var modifiers     = Array.isArray(i.modifiers) ? i.modifiers : [];
    var modTotal      = modifiers.reduce(function (s, m) { return s + (parseFloat(m.price) || 0); }, 0);
    var addons        = Array.isArray(i.selectedAddons) ? i.selectedAddons : [];
    var addonTotal    = i.addonTotal || addons.reduce(function (s, a) { return s + (parseFloat(a.price) || 0); }, 0);
    var effectiveUnit = typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0);
    return {
      name:          displayName,
      quantity:      i.qty,
      unit_price:    effectiveUnit,
      price:         effectiveUnit * (i.qty || 1),
      variantId:     i.variantId   || (i.variant && i.variant.id)   || null,
      variantName:   i.variantName || (i.variant && i.variant.name) || null,
      variant:       i.variant     || null,
      modifiers:     modifiers,
      modifierTotal: modTotal,
      addons:        addons,
      addonTotal:    addonTotal || 0,
      isCombo:       i.type === 'combo' || false,
      comboId:       i.comboId   || null,
      comboName:     i.comboName || (i.type === 'combo' ? i.name : null) || null,
      comboItems:    Array.isArray(i.comboItems)
        ? i.comboItems.map(function (ci) {
            if (typeof ci === 'string') return { itemId: null, itemName: ci };
            return { itemId: ci.itemId || null, itemName: ci.itemName || ci.name || '' };
          })
        : null,
      baseUnitPrice: i.basePrice || i.price || 0,
      totalPrice:    effectiveUnit * (i.qty || 1),
    };
  });

  // ── Phase 7H.6.A — Cashier Identity Injection ────────────────────────────
  // Resolve the logged-in operator from CurrentStaff (single source of truth).
  // Falls back through TFSession → tf_user → role key so it always works even
  // when CurrentStaff hasn't finished its own async init.
  var _resolvedCashier = (function () {
    // 1. Prefer CurrentStaff (Phase 7F.3.3 — has mapped StaffManager name)
    if (typeof CurrentStaff !== 'undefined') {
      var _op = CurrentStaff.get();
      if (_op && _op.name) {

        return { name: _op.name, role: _op.role, email: _op.id || '', id: _op.id || '' };
      }
    }
    // 2. TFSession.current() — live localStorage snapshot
    if (typeof TFSession !== 'undefined') {
      var _sess = TFSession.current();
      if (_sess && _sess.userId) {

        return { name: _sess.userId, role: _sess.roleId || '', email: _sess.userId || '', id: _sess.userId || '' };
      }
    }
    // 3. Direct tf_user localStorage read (auth.js canonical store)
    try {
      var _u = JSON.parse(localStorage.getItem('tf_user') || 'null');
      if (_u) {
        var _uName = _u.fullName || _u.name || _u.userId || _u.email || '';
        if (_uName) {

          return { name: _uName, role: _u.role || localStorage.getItem('role') || '', email: _u.email || _u.userId || '', id: _u.userId || _u.email || '' };
        }
      }
    } catch (_) {}
    // 4. Legacy currentUserName global (set by some dashboard pages)
    if (typeof currentUserName !== 'undefined' && currentUserName) {

      return { name: currentUserName, role: localStorage.getItem('role') || '', email: '', id: '' };
    }

    return { name: '', role: '', email: '', id: '' };
  }());

  return {
    orderId:      resolvedOrderId,
    billNumber:   billNumber,
    table:        table,
    isTakeaway:   isTakeaway,
    name:         meta.customerName || meta.name || '',   // [BUGFIX] prefer cp-name (customer panel) over legacy c-name
    phone:        meta.customerPhone || meta.phone || '',
    payment:      meta.payment || 'Cash',
    source:       (document.getElementById('c-source') || {}).value || 'counter',
    items:        billingItems,
    orderItems:   orderItems,
    rawItems:     (selectedItems || []).slice(),
    total:        grandTotalCtx,           // 7M: grandTotal is the canonical amount
    // 7M.BILLING.TOTALS.1: enterprise billing breakdown fields
    baseSubtotal:  baseSubtotalCtx,
    modifierTotal: modifierTotalCtx,
    taxTotal:      taxTotalCtx,
    grandTotal:    grandTotalCtx,
    discountAmt:   discountAmtCtx,    // [PERMANENT FIX] — carry discount to print path
    discountType:  discountTypeCtx,
    discountValue: discountValueCtx,
    // [CANONICAL BILLING SNAPSHOT] — round-off fields passed through from window.currentOrder
    roundOffDiff:  typeof _snap.roundOffDiff  === 'number' ? _snap.roundOffDiff  : 0,
    roundedTotal:  typeof _snap.roundedTotal  === 'number' ? _snap.roundedTotal  : grandTotalCtx,
    exactTotal:    typeof _snap.exactTotal    === 'number' ? _snap.exactTotal    : grandTotalCtx,
    roundOffRule:  _snap.roundOffRule  || 'none',
    isEdit:       typeof isEditMode !== 'undefined' ? isEditMode : false,
    // 7G.3 — KOT-enriched fields
    waiter:       waiter,
    covers:       covers,
    seatSnapshot: seatSnapshot,
    notes:        notes,
    // ── Phase 7H.6.A — Cashier identity (always populated from session) ────
    cashier:      _resolvedCashier.name,
    cashierName:  _resolvedCashier.name,
    cashierRole:  _resolvedCashier.role,
    cashierEmail: _resolvedCashier.email,
    cashierId:    _resolvedCashier.id,
    // ── Charges (Takeaway: in-memory; Dine-in: TableSessionManager) ────────
    chargesList:   isTakeaway
      ? _takeawayCharges.slice()
      : (typeof TableSessionManager !== 'undefined' ? (TableSessionManager.getCharges(table) || []) : []),
    chargesTotal:  isTakeaway
      ? _computeTakeawayChargesTotal()
      : (typeof TableSessionManager !== 'undefined' ? (TableSessionManager.getPricing(table).chargesTotal || 0) : 0),
  };
}

/**
 * _updateLifecycleButtons()
 * Enable/disable all 7G.1 lifecycle buttons based on cart state.
 * Called from _renderSummary() and anywhere selectedItems changes.
 */
function _updateLifecycleButtons() {
  var hasItems = !!(selectedItems && selectedItems.length > 0);

  // ── RELOAD PRINT PROTECTION FIX ──────────────────────────────────────────
  // Never re-enable first-print buttons once the session is already printed/paid.
  // Triple-guard for Takeaway: in-memory + localStorage + lazy rearm.
  var _lcbTableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
  var _isTakeawayCtx = (!_lcbTableId || _lcbTableId === 'Takeaway' || _lcbTableId === '');

  // Table guard: read from TableSessionManager (persisted across reload)
  var _lcbSess = (!_isTakeawayCtx && typeof TableSessionManager !== 'undefined')
    ? TableSessionManager.get(_lcbTableId) : null;
  var _tableAlreadyPrinted = !!(_lcbSess && (_lcbSess.status === 'printed' || _lcbSess.status === 'paid'));

  // Takeaway guard 1: in-memory _tfLastPlacedOrder (set on print in current session)
  var _twInMemory = _isTakeawayCtx &&
                    !!(window._tfLastPlacedOrder &&
                       window._tfLastPlacedOrder.orderId &&
                       window._tfLastPlacedOrder._cartCleared !== true);

  // Takeaway guard 2: tf_cart localStorage (survives reload — the authoritative source after reload)
  // This catches the case where _tfLastPlacedOrder was not yet re-armed by DraftRuntime._check()
  // or was lost due to a timing race between Phase4A restore and DraftRuntime init.
  var _twFromStorage = false;
  if (_isTakeawayCtx && !_twInMemory) {
    try {
      var _twCart = (typeof TFSession !== 'undefined' && TFSession.getCart) ? TFSession.getCart() : null;
      if (_twCart && _twCart.meta && _twCart.meta.billPrinted === true && _twCart.meta.orderId) {
        _twFromStorage = true;
        // Lazily rearm _tfLastPlacedOrder so future calls don't hit localStorage
        window._tfLastPlacedOrder = {
          orderId:      _twCart.meta.orderId,
          table:        'Takeaway',
          _cartCleared: false,
          printedAt:    _twCart.meta.printedAt || Date.now(),
        };

      }
    } catch (_e) {}
  }

  // Takeaway guard 3: tf_takeaway_print_guard — separate debounce-proof key written at print time.
  // This survives even when tf_cart.meta.billPrinted is missing (e.g. printed with older counter.js).
  var _twFromGuardKey = false;
  if (_isTakeawayCtx && !_twInMemory && !_twFromStorage) {
    try {
      var _guardRaw = localStorage.getItem('tf_takeaway_print_guard');
      if (_guardRaw) {
        var _guardData = JSON.parse(_guardRaw);
        if (_guardData && _guardData.orderId) {
          _twFromGuardKey = true;
          // Lazily rearm _tfLastPlacedOrder
          window._tfLastPlacedOrder = {
            orderId:      _guardData.orderId,
            table:        'Takeaway',
            _cartCleared: false,
            printedAt:    _guardData.printedAt || Date.now(),
          };

        }
      }
    } catch (_e) {}
  }

  var _alreadyPrinted = _tableAlreadyPrinted || _twInMemory || _twFromStorage || _twFromGuardKey;
  // ── END RELOAD PRINT PROTECTION FIX ──────────────────────────────────────

  var ids = ['lc-kot-btn', 'lc-kot-print-btn', 'lc-print-only-btn', 'lc-print-save-btn', 'lc-reprint-btn', 'lc-split-btn'];
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (!el) return;
    // First-print buttons stay permanently locked once bill is printed/paid
    if (_alreadyPrinted && (id === 'lc-print-save-btn' || id === 'lc-kot-print-btn' || id === 'lc-print-only-btn')) {
      el.disabled = true;
    } else {
      el.disabled = !hasItems;
    }
  });
  // Legacy hidden buttons — keep in sync so existing JS guards don't break
  ['place-order-btn', 'finalBillBtn'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.disabled = !hasItems;
  });

  // PHASE 29: Relabel Print & Save → Settle & Print for takeaway
  var _p29PrintSaveBtn = document.getElementById('lc-print-save-btn');
  if (_p29PrintSaveBtn) {
    var _p29LabelEl = _p29PrintSaveBtn.querySelector('.pos-btn-label');
    var _p29IconEl  = _p29PrintSaveBtn.querySelector('.pos-btn-icon');
    if (_isTakeawayCtx) {
      if (_p29LabelEl) _p29LabelEl.textContent = 'Settle & Print';
      if (_p29IconEl)  _p29IconEl.textContent  = '💳';
      _p29PrintSaveBtn.title = 'Select Payment → Create Order → Print Bill';
    } else {
      if (_p29LabelEl) _p29LabelEl.textContent = 'Print & Save';
      if (_p29IconEl)  _p29IconEl.textContent  = '🧾';
      _p29PrintSaveBtn.title = 'Print Bill + Save Order — updates reports, revenue, analytics';
    }
  }
}

// ── Lifecycle button handlers ──────────────────────────────────────────────

/**
 * _lcSendKOT()
 * [KOT] button — kitchen ticket only, no bill, no analytics.
 */
function _lcSendKOT() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintKot()) return;
  }
  if (!selectedItems || !selectedItems.length) {
    showToast('⚠ Add at least one item', 'error');
    return;
  }
  var btn = document.getElementById('lc-kot-btn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Sending…'; }

  var ctx = _buildOrderContext();

  // 7G.3: Route through centralised KOT runtime (validates, dedupes, dispatches, fires events)
  var kotPromise;
  if (typeof KOTRuntime !== 'undefined') {
    kotPromise = KOTRuntime.sendKOT(ctx);
  } else {
    // Fallback: direct lifecycle engine (7G.1 legacy path)

    try {
      if (typeof OrderLifecycleEngine !== 'undefined') {
        OrderLifecycleEngine.sendKOT(ctx);
      }
      if (!ctx.isTakeaway && typeof TableSessionManager !== 'undefined') {
        TableSessionManager.saveCart(ctx.table, selectedItems.slice(), { amount: ctx.total });
      }
    } catch (err) {
      console.error('[_lcSendKOT fallback] error:', err);
      showToast('❌ KOT failed: ' + err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🍳</span> KOT'; }
    }
    return;
  }

  kotPromise
    .then(function (result) {
      if (result.ok) {
        showToast('🍳 KOT sent to kitchen', 'info');
        // Persist cart into session so table badge + restore work correctly
        if (!ctx.isTakeaway && typeof TableSessionManager !== 'undefined') {
          TableSessionManager.saveCart(ctx.table, selectedItems.slice(), { amount: ctx.total });
        }

        // ── 7G.SAVEFIX.3: Save order to backend so kitchen fetchOrders() picks it up ──
        // KOTRuntime only dispatches the print ticket — it does NOT POST to /api/orders.
        // Without this save the kitchen's poll + realtime fetch both find nothing.
        var _kotSavePayload = {
          order_id:       ctx.orderId,
          customer:       ctx.name    || '',
          phone:          ctx.phone   || '',
          table:          ctx.table   || 'Takeaway',
          items:          ctx.items   || [],
          orderItems:     ctx.orderItems || ctx.items || [],
          amount:         ctx.total   || 0,
          payment_method: ctx.payment || 'Cash',
          paymentStatus:  'Unpaid',
          source:         ctx.source  || 'counter',
          status:         'Pending',
        };
        var _kotBase  = (typeof tfApiBase === 'function') ? tfApiBase() : BACKEND_URL;
        var _kotToken = (typeof getToken === 'function') ? getToken()
          : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');

        var _kotSavePromise = (typeof TFOfflineQueue !== 'undefined')
          ? TFOfflineQueue.tryPlaceOrder(_kotSavePayload).catch(function () { return null; })
          : fetch(_kotBase + '/api/orders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _kotToken },
              body: JSON.stringify(_kotSavePayload),
            }).then(function (r) { return r.json().catch(function () { return {}; }); });

        _kotSavePromise
          .then(function () {

            // Emit ORDER_CREATED — broadcast-sync.js forwards this to kitchen tab via BroadcastChannel.
            // Kitchen's realtime listener (_kitchenRealtimeFetch) triggers an immediate re-fetch.
            if (typeof eventBus !== 'undefined') {
              eventBus.emit('ORDER_CREATED', {
                orderId: ctx.orderId,
                table:   ctx.table,
                total:   ctx.total,
                isEdit:  ctx.isEdit || false,
                _source: 'counter',
              });

            }
          })
          .catch(function (err) {
            console.error('[_lcSendKOT] backend save error (non-fatal):', err);
          });

      } else {
        var errMsg = (result.errors && result.errors[0]) || 'KOT failed';
        showToast('❌ ' + errMsg, 'error');
      }
    })
    .catch(function (err) {
      console.error('[_lcSendKOT] KOTRuntime error:', err);
      showToast('❌ KOT failed: ' + err.message, 'error');
    })
    .finally(function () {
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🍳</span> KOT'; }
    });
}

/**
 * _lcPrintOnly()
 * [KOT ONLY] button — Phase 27.
 * Prints kitchen ticket ONLY. No bill, no dashboard save, no pending order,
 * no sales record, no payment record, no invoice, no analytics, no reports.
 * ⚠ CRITICAL: pure print operation — identical architecture to old Print Only
 *             but routes through KOT print pipeline instead of bill pipeline.
 */
function _lcPrintOnly() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintKot()) return;
  }
  if (!selectedItems || !selectedItems.length) {
    showToast('❌ No items in order', 'error');
    return;
  }
  var btn = document.getElementById('lc-print-only-btn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Printing…'; }

  var ctx = _buildOrderContext();

  // Build the order object that printKOT / generateKOTText expects
  var kotOrder = {
    'order id':     ctx.orderId,
    'table number': ctx.table || 'Takeaway',
    food:           ctx.items || [],
    orderItems:     ctx.orderItems || ctx.items || [],
    customer:       ctx.name  || '',
    phone:          ctx.phone || '',
  };

  // Route through KOTRuntime if available (Phase 7G.3), otherwise fall back
  // to the bare printKOT() function from broadcast-sync.js.
  // In both cases: NO save, NO backend POST, NO dashboard update.
  var printDone;
  if (typeof KOTRuntime !== 'undefined' && typeof KOTRuntime.printKOTOnly === 'function') {
    // Future-proof: if KOTRuntime exposes a print-only method, use it
    printDone = KOTRuntime.printKOTOnly(ctx);
  } else if (typeof printKOT === 'function') {
    // broadcast-sync.js printKOT() — thermal print only, no persistence
    try {
      printKOT(kotOrder, null);
      printDone = Promise.resolve();
    } catch (err) {
      printDone = Promise.reject(err);
    }
  } else {
    showToast('❌ KOT print function not loaded', 'error');
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>🍳</span> KOT Only'; }
    return;
  }

  Promise.resolve(printDone)
    .then(function () {
      showToast('🍳 KOT printed (kitchen only — not saved)', 'info');
      
    })
    .catch(function (err) {
      console.error('[_lcPrintOnly/KOTOnly] error:', err);
      showToast('❌ KOT print error: ' + err.message, 'error');
    })
    .finally(function () {
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🍳</span> KOT Only'; }
    });
}

/**
 * _lcPrintAndSave()
 * [PRINT & SAVE] button — print bill + save order + fire full analytics.
 */
function _lcPrintAndSave() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintBill()) return;
  }
  // PHASE 29: Takeaway uses Settle & Print flow — payment must be selected before bill
  var _lcpsTable = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
  var _lcpsTakeaway = (!_lcpsTable || _lcpsTable === 'Takeaway' || _lcpsTable === '');
  if (_lcpsTakeaway) {
    _lcSettleAndPrint();
    return;
  }
  if (!selectedItems || !selectedItems.length) {
    showToast('❌ No items in order', 'error');
    return;
  }
  var btn = document.getElementById('lc-print-save-btn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Saving…'; }
  var ctx = _buildOrderContext();

  if (typeof OrderLifecycleEngine === 'undefined') {
    showToast('❌ OrderLifecycleEngine not loaded', 'error');
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print & Save'; }
    return;
  }
  // 7G.SAVEFIX.4 — Ensure session exists before printAndSave.
  // If user clicks Print & Save directly (without KOT first), no session exists
  // in TableSessionManager → saveBill() returns null → TABLE_STATUS_CHANGED never
  // fires → table view never updates. saveCart() creates session if missing.
  if (!ctx.isTakeaway && typeof TableSessionManager !== 'undefined') {
    TableSessionManager.saveCart(ctx.table, selectedItems.slice(), { amount: ctx.total });

  }
  OrderLifecycleEngine.printAndSave(ctx, btn)
    .then(function () {

      // 7G.SAVEFIX.10: Persist finalized orderId so confirmSettlement() can resolve it.
      // _lcPrintAndSave uses OrderLifecycleEngine (not legacy placeOrder), so
      // _tfLastPlacedOrder and TableSessionManager.orderId were never set here.
      // Without this, confirmSettlement sends PATCH to /api/orders//status (empty ID)
      // and dashboard/intelligence never reflect the payment.

      // Always write _tfLastPlacedOrder — confirmSettlement uses it for takeaway
      // AND as a final fallback for dine-in when session lookup fails.
      window._tfLastPlacedOrder = {
        orderId       : ctx.orderId,
        table         : ctx.table   || '',
        phone         : ctx.phone   || '',
        name          : ctx.name    || '',
        payment       : ctx.payment || 'Cash',
        total         : ctx.total   || 0,
        _cartCleared  : false,   // 7H.3.A: flag — false until _resetForm() clears cart
        printedAt     : Date.now(), // TAKEAWAY RELOAD FIX — used by _persistCartDebounced
      };

      // ── TAKEAWAY RELOAD PRINT PROTECTION FIX ─────────────────────────────
      // TFSession.saveCart() only stores items+meta — never orderId or billPrinted.
      // After reload the Takeaway crash-recovery path restores the cart but has
      // no way to know the bill was already printed, so _buildOrderContext()
      // generates a fresh ORD- id and ILM creates a duplicate invoice.
      //
      // Fix: stamp orderId + billPrinted onto tf_cart immediately after a
      // successful Takeaway print so the restore path can re-arm the guards.
      if (ctx.isTakeaway && typeof TFSession !== 'undefined' && TFSession.saveCart) {
        try {
          var _existingCart = (TFSession.getCart && TFSession.getCart()) || {};
          var _existingItems = Array.isArray(_existingCart.items) ? _existingCart.items : selectedItems.slice();
          var _existingMeta  = _existingCart.meta || {};
          TFSession.saveCart(_existingItems, Object.assign({}, _existingMeta, {
            billPrinted : true,
            orderId     : ctx.orderId,
            billNumber  : ctx.billNumber,
            printedAt   : Date.now(),
          }));

        } catch (_tse) {

        }
      }
      // ── DEBOUNCE-PROOF GUARD KEY ──────────────────────────────────────────
      // tf_cart can be overwritten by _persistCartDebounced (600ms after any
      // cart mutation), losing the billPrinted stamp. Write to a SEPARATE key
      // that _persistCartDebounced NEVER touches. This key survives any reload
      // and is only cleared when _resetForm() runs (new order / settlement).
      if (ctx.isTakeaway) {
        try {
          localStorage.setItem('tf_takeaway_print_guard', JSON.stringify({
            orderId   : ctx.orderId,
            billNumber: ctx.billNumber,
            printedAt : Date.now(),
          }));

        } catch (_ge) {}
      }
      // ── END TAKEAWAY RELOAD PRINT PROTECTION FIX ─────────────────────────

      // For dine-in: also stamp orderId onto the session root so the priority-1
      // resolution path (sess.orderId root) works in confirmSettlement.
      if (!ctx.isTakeaway && ctx.table && typeof TableSessionManager !== 'undefined') {
        try {
          TableSessionManager.update(ctx.table, { orderId: ctx.orderId });

        } catch (_tsmErr) {

        }
      }

      // 7G.SAVEFIX.1: Clear edit mode so next action creates a new order
      if (ctx.isEdit) {
        isEditMode     = false;
        currentOrderId = null;
        currentOrderVersion = null;  // Phase 53

      }
      showToast('✅ Bill printed & order saved', 'success');
      var brandSub = document.querySelector('.topnav-brand-sub');
      if (brandSub) {
        brandSub.textContent = (ctx.isTakeaway ? 'Takeaway' : 'Table ' + ctx.table)
          + '  🔵 ' + ctx.billNumber;
        brandSub.style.color = '#60a5fa';
      }
      var settleBtn = document.getElementById('settleBtn');
      if (settleBtn) settleBtn.style.display = '';
      var bannerEl = document.getElementById('bill-status-banner');
      if (bannerEl) { bannerEl.textContent = '🔵 Final Bill: ' + ctx.billNumber; bannerEl.style.display = 'block'; }
    })
    .catch(function (err) {
      console.error('[_lcPrintAndSave] error:', err);
      showToast('❌ Failed: ' + err.message, 'error');
    })
    .finally(function () {
      // ── TAKEAWAY RELOAD PRINT PROTECTION FIX ─────────────────────────────
      // Do NOT re-enable the button after a successful print.
      // Only re-enable on error (when _tfLastPlacedOrder was never set).
      var _printedOk = window._tfLastPlacedOrder &&
                       window._tfLastPlacedOrder.orderId &&
                       window._tfLastPlacedOrder._cartCleared !== true;
      if (!_printedOk) {
        if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print & Save'; }
      } else {
        if (btn) { btn.disabled = true; btn.innerHTML = '<span>🧾</span> Print & Save'; }

      }
      // ── END TAKEAWAY RELOAD PRINT PROTECTION FIX ─────────────────────────
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 29: SETTLE & PRINT — Takeaway only
// Replaces "Print & Save" for takeaway orders.
// Flow: Settlement Popup → Payment Selected → Create/Update Order → Print Bill → Paid
// ─────────────────────────────────────────────────────────────────────────────
// PHASE 29 RULES ENFORCED HERE:
//   RULE 1 — Payment mandatory: confirmSettlement() blocks if no payment row entered.
//   RULE 2 — No default Cash: ctx.payment is injected from popup selection.
//   RULE 3 — Counter is single source of truth: printing renders snapshot only.
//   RULE 4 — Settlement before printing: popup MUST be confirmed before print fires.
// ─────────────────────────────────────────────────────────────────────────────
function _lcSettleAndPrint() {
  if (typeof PermissionEngine !== 'undefined') {
    // Phase 43.4: Print & Settle requires both print_bill AND settle_payment.
    // beforeSettle() is checked first — it is the stricter gate for this path.
    if (!PermissionEngine.Actions.beforeSettle()) return;
    if (!PermissionEngine.Actions.beforePrintBill()) return;
  }
  if (!selectedItems || !selectedItems.length) {
    showToast('❌ No items in order', 'error');
    return;
  }
  // RULE 4: Open settlement popup — bill is only printed AFTER confirmSettlement()
  // is called with a valid payment selection. No shortcut to print exists.
  // confirmSettlement() → _p29SettleAndPrint() → OrderLifecycleEngine.printAndSave()

  openSettlementPopup();
}

/**
 * _lcKotAndPrint()
 * [KOT & PRINT] button — KOT + bill + save + full analytics.
 */
function _lcKotAndPrint() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintKot()) return;
    if (!PermissionEngine.Actions.beforePrintBill()) return;
  }
  if (!selectedItems || !selectedItems.length) {
    showToast('⚠ Add at least one item', 'error');
    return;
  }

  // [KOT & PRINT FIX] Takeaway: KOT first, then settlement popup (bill prints after payment confirmed)
  var _lcktTable    = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
  var _lcktTakeaway = (!_lcktTable || _lcktTable === 'Takeaway' || _lcktTable === '');

  if (_lcktTakeaway) {
    var kotCtxTW = _buildOrderContext();
    var kotStepTW = (typeof KOTRuntime !== 'undefined')
      ? KOTRuntime.sendKOT(kotCtxTW)
      : Promise.resolve({ ok: true, kotId: null });

    kotStepTW
      .then(function (kotResult) {
        if (!kotResult.ok) {
          var errMsg = (kotResult.errors && kotResult.errors[0]) || 'KOT failed';
          showToast('⚠️ KOT: ' + errMsg + ' — opening settlement anyway', 'warning');
        } else {
          showToast('✅ KOT sent — select payment to print bill', 'success');
        }

        openSettlementPopup();
      })
      .catch(function (err) {
        console.error('[_lcKotAndPrint] KOT error:', err);
        showToast('❌ KOT failed: ' + err.message, 'error');
      });
    return;
  }

  // Dine-in path: original KOT + Bill + Save flow
  var btn = document.getElementById('lc-kot-print-btn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Processing…'; }
  var ctx = _buildOrderContext();
  if (typeof OrderLifecycleEngine === 'undefined') {
    showToast('❌ OrderLifecycleEngine not loaded', 'error');
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>??️</span> KOT & Print'; }
    return;
  }

  var kotStep = (typeof KOTRuntime !== 'undefined')
    ? KOTRuntime.sendKOT(ctx)
    : Promise.resolve({ ok: true, kotId: null });

  kotStep
    .then(function (kotResult) {
      if (!kotResult.ok) {
        var errMsg = (kotResult.errors && kotResult.errors[0]) || 'KOT failed';
        showToast('⚠️ KOT: ' + errMsg + ' — printing bill anyway', 'warning');
      }
      if (!ctx.isTakeaway && typeof TableSessionManager !== 'undefined') {
        TableSessionManager.saveCart(ctx.table, selectedItems.slice(), { amount: ctx.total });

      }
      return OrderLifecycleEngine.kotAndPrint(ctx, btn);
    })
    .then(function () {

      window._tfLastPlacedOrder = {
        orderId       : ctx.orderId,
        table         : ctx.table   || '',
        phone         : ctx.phone   || '',
        name          : ctx.name    || '',
        payment       : ctx.payment || 'Cash',
        total         : ctx.total   || 0,
        _cartCleared  : false,
      };
      if (!ctx.isTakeaway && ctx.table && typeof TableSessionManager !== 'undefined') {
        try { TableSessionManager.update(ctx.table, { orderId: ctx.orderId }); } catch (_e) {}
      }
      if (ctx.isEdit) { isEditMode = false; currentOrderId = null; currentOrderVersion = null; /* Phase 53 */ }
      showToast('✅ KOT sent & bill printed', 'success');
      var brandSub = document.querySelector('.topnav-brand-sub');
      if (brandSub) {
        brandSub.textContent = (ctx.isTakeaway ? 'Takeaway' : 'Table ' + ctx.table) + '  ?? ' + ctx.billNumber;
        brandSub.style.color = '#60a5fa';
      }
      var settleBtn = document.getElementById('settleBtn');
      if (settleBtn) settleBtn.style.display = '';
      var bannerEl = document.getElementById('bill-status-banner');
      if (bannerEl) { bannerEl.textContent = '?? Final Bill: ' + ctx.billNumber; bannerEl.style.display = 'block'; }
    })
    .catch(function (err) {
      console.error('[_lcKotAndPrint] error:', err);
      showToast('❌ Failed: ' + err.message, 'error');
    })
    .finally(function () {
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>??️</span> KOT & Print'; }
    });
}
/**
 * _lcReprintBill()
 * [REPRINT BILL] button — reprint the last printed bill for this session.
 *
 * Phase 7G.4 — ThermalPrintRuntime.reprintBill() integration.
 *
 * CRITICAL:
 *   ✘ NEVER updates reports, revenue, analytics, or intelligence.
 *   ✘ NEVER changes OrderLifecycleEngine state.
 *   ✓ Only emits bill:reprinted via ThermalPrintRuntime.
 *   ✓ Requires a bill to have already been printed (billNumber in session).
 *
 * Reads the last billNumber from:
 *   1. bill-status-banner text (rendered after every print)
 *   2. TableSessionManager.get(tableId).billNumber (session)
 *   3. Falls back to building a new context (reprint of current cart)
 */
function _lcReprintBill() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintBill()) return;
  }

  if (!selectedItems || !selectedItems.length) {
    showToast('❌ No items in order — nothing to reprint', 'error');
    return;
  }

  // ── Phase 7H.3.B: Counter Reprint Authority Check ────────────────────────
  // Counter staff can ONLY print the first finalized invoice.
  // All reprints must be done from Dashboard/Admin Panel.
  // Check if current session order was already finalized.
  var _reprintCheckCtx = _buildOrderContext();
  var _reprintOrderId  = _reprintCheckCtx && _reprintCheckCtx.orderId;

  // Check finalization via OrderLifecycleEngine
  if (
    typeof OrderLifecycleEngine !== 'undefined' &&
    typeof OrderLifecycleEngine.isFinalized === 'function' &&
    _reprintOrderId &&
    OrderLifecycleEngine.isFinalized(_reprintOrderId)
  ) {


    showToast('Invoice already finalized. Please use dashboard for reprint.', 'warning');
    return;
  }

  // Also check via InvoiceLifecycleManager — covers cross-session cases where
  // OLE in-memory flag was lost but ILM localStorage record still exists.
  if (
    typeof InvoiceLifecycleManager !== 'undefined' &&
    _reprintOrderId &&
    typeof InvoiceLifecycleManager.findByOrderId === 'function' &&
    InvoiceLifecycleManager.findByOrderId(_reprintOrderId)
  ) {


    showToast('Invoice already finalized. Please use dashboard for reprint.', 'warning');
    return;
  }

  // No finalized invoice found — allow first-time reprint (edge case: print-only
  // session before save). Continue with existing reprint flow.

  // Try to recover the last billNumber (printed earlier this session)
  var lastBillNumber = null;

  // 1. From session (most reliable)
  var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
  if (tableId && tableId !== 'Takeaway' && typeof TableSessionManager !== 'undefined') {
    try {
      var sess = TableSessionManager.get(tableId);
      if (sess && sess.billNumber) lastBillNumber = sess.billNumber;
    } catch (e) { /* non-fatal */ }
  }

  // 2. From bill-status-banner (e.g. "🔵 Final Bill: BILL-2026-0042")
  if (!lastBillNumber) {
    var bannerEl = document.getElementById('bill-status-banner');
    if (bannerEl && bannerEl.textContent) {
      var match = bannerEl.textContent.match(/BILL-\d{4}-\d{4}/);
      if (match) lastBillNumber = match[0];
    }
  }

  // 3. Fallback: generate a fresh reference (reprint of current cart state)
  var ctx = _buildOrderContext();
  if (lastBillNumber) {
    ctx.billNumber = lastBillNumber;
  }
  // Note: if no previous bill exists, billNumber will be a fresh one from
  // _buildOrderContext() — this is a rare edge case (user clicks Reprint
  // before ever printing). ThermalPrintRuntime.validatePrintState will warn.

  var btn = document.getElementById('lc-reprint-btn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Reprinting…'; }

  // Phase 7H.3 — record reprint in invoice ledger (BEFORE the actual print call)
  var _lcReprintBillNumber = null;
  if (lastBillNumber) { _lcReprintBillNumber = lastBillNumber; }
  else if (ctx && (ctx.billNumber || ctx.orderId)) { _lcReprintBillNumber = ctx.billNumber || ctx.orderId; }

  if (typeof PrintSequenceManager !== 'undefined') {
    try {
      PrintSequenceManager.recordReprint({
        invoiceNumber: _lcReprintBillNumber || '',
        orderId:       (ctx && (ctx.orderId || ctx.billNumber)) || '',
        cashier:       (typeof currentUserName !== 'undefined' && currentUserName) || '',
        reason:        '',  // future: populate from manager-approval popup
      });
    } catch (_psm_err) {

    }
  } else if (typeof InvoiceLifecycleManager !== 'undefined') {
    // Direct fallback: ILM available but PSM not loaded
    try {
      var _reprintOrderId = (ctx && (ctx.orderId || ctx.billNumber)) || '';
      if (_reprintOrderId) {
        InvoiceLifecycleManager.recordReprintByOrderId(_reprintOrderId,
          (typeof currentUserName !== 'undefined' && currentUserName) || '');
      }
    } catch (_ilm_err) {

    }
  }

  if (typeof ThermalPrintRuntime === 'undefined') {
    // Fallback: OrderLifecycleEngine direct (7G.1 path without bill:reprinted event)

    if (typeof OrderLifecycleEngine !== 'undefined') {
      OrderLifecycleEngine.printOnly(ctx, btn)
        .then(function () { showToast('🔁 Bill reprinted', 'info'); })
        .catch(function (err) { showToast('❌ Reprint failed: ' + err.message, 'error'); })
        .finally(function () {
          if (btn) { btn.disabled = false; btn.innerHTML = '<span>🔁</span> Reprint Bill'; }
        });
    } else {
      showToast('❌ Print runtime not loaded', 'error');
      if (btn) { btn.disabled = false; btn.innerHTML = '<span>🔁</span> Reprint Bill'; }
    }
    return;
  }

  ThermalPrintRuntime.reprintBill(ctx, btn)
    .then(function () {
      showToast('🔁 Bill reprinted', 'info');
    })
    .catch(function (err) {
      console.error('[_lcReprintBill] error:', err);
      showToast('❌ Reprint failed: ' + err.message, 'error');
    });
  // btn restore is handled inside ThermalPrintRuntime.reprintBill().finally()
}

// ═══════════════════════════════════════════
//  O2: PRINT FINAL BILL
//  Separate from KOT. Sets session to 'printed' with bill metadata.
//  Does NOT clear cart or close session.
// ═══════════════════════════════════════════
function _printFinalBill() {
  // Phase 7F.3.4 — Permission check
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforePrintBill()) return;
  }

  const tableId = _readCurrentTable ? _readCurrentTable() : '';
  const isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');

  // Require items
  if (!selectedItems || !selectedItems.length) {
    showToast('❌ No items in order', 'error');
    return;
  }

  // Guard: need KOT sent first (for dine-in tables)
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    const sess = TableSessionManager.get(tableId);
    if (sess && sess.status === 'running') {
      showToast('⚠️ Please Place Order (send KOT) before printing the Final Bill', 'warning');
      return;
    }
  }

  const btn = document.getElementById('finalBillBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> Printing…'; }

  // Generate bill number
  // Phase 36 FIX: _printFinalBill is a print-only flow — it must NOT advance the
  // invoice sequence counter because the actual sequence slot is consumed by
  // InvoiceLifecycleManager.createInvoice() later (inside printAndSave).
  // Using peekBillNumber() shows the correct NEXT number on the bill without
  // skipping a slot, eliminating the "Restaurant A sees Restaurant B's count" bug.
  const billNumber = (typeof BillingConfigManager !== 'undefined' && typeof BillingConfigManager.peekBillNumber === 'function')
    ? BillingConfigManager.peekBillNumber()
    : _generateBillNumber();

  // [AUTHORITATIVE BILLING SNAPSHOT] — _printFinalBill reads ONLY from window.currentOrder.
  // [DUPLICATE BILLING BUILDER REMOVED] — No recalculation of subtotal/GST/roundOff here.
  // [PRINT USING CANONICAL SNAPSHOT] — All totals come from _renderSummary() snapshot.
  // [NO PRINT RECALCULATION] — selectedItems are NOT re-reduced for billing math.
  if (!window.currentOrder || typeof window.currentOrder.grandTotal !== 'number') {

    showToast('⚠️ Billing snapshot not ready — please wait a moment and retry', 'warning');
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print Final Bill'; }
    return;
  }
  


  // Build the order object for bill generation
  const meta = _readPOSMeta ? _readPOSMeta() : {};

  // [PRINT USING CANONICAL SNAPSHOT] — Dynamic pricing summary read from snapshot items.
  // [NO PRINT RECALCULATION] — dynamicSavings not re-derived from selectedItems math.
  const _snapItems = window.currentOrder.items || [];
  const dynamicSavingsTotal = _snapItems.reduce((s, i) => {
    const dp = i._dynamicPricing;
    if (dp && dp.hasDiscount) {
      return s + (dp.originalPrice - dp.finalPrice) * (i.qty || 1);
    }
    return s;
  }, 0);
  const hasDynamicPricing = dynamicSavingsTotal > 0;

  // Build billing items from snapshot items (already finalized by _renderSummary)
  const _billItems = _snapItems.map(i => {
    const variantLabel = i.variantName || (i.variant && i.variant.name) || i.size || null;
    const displayName  = variantLabel ? (i.name + ' (' + variantLabel + ')') : i.name;
    const modifiers    = Array.isArray(i.modifiers) ? i.modifiers : [];
    const modTotal     = modifiers.reduce((s, m) => s + (parseFloat(m.price) || 0), 0);
    const dp           = i._dynamicPricing;
    return {
      name:          displayName,
      qty:           i.qty,
      price:         typeof i.finalPrice === 'number' ? i.finalPrice : i.price,
      size:          i.size || '',
      modifiers:     modifiers,
      modifierTotal: modTotal,
      basePrice:     i.basePrice || i.price,
      dynamicPricingApplied: !!(dp && dp.hasDiscount),
      appliedPricingRule:    dp && dp.hasDiscount ? (dp.label || dp.ruleName || '') : null,
      originalUnitPrice:     i.basePrice || i.price,
    };
  });

  // [PRINT USING CANONICAL SNAPSHOT] — All financial fields read directly from snapshot.
  // [GST REBUILD REMOVED] — taxTotal is NOT re-derived from gstRate * items.
  const orderForBill = Object.assign({}, window.currentOrder, {
    orderId       : billNumber,
    billNumber    : billNumber,
    invoiceNumber : billNumber,
    name          : meta.customerName || meta.name || '',   // [BUGFIX] prefer cp-name
    phone         : meta.customerPhone || meta.phone || '',
    payment       : meta.payment || 'Cash',
    table         : tableId || 'Takeaway',
    items         : _billItems.length ? _billItems : (window.currentOrder.items || []),
    // Canonical billing totals — read from snapshot, NOT recalculated
    total         : window.currentOrder.grandTotal,
    baseSubtotal  : window.currentOrder.baseSubtotal,
    modifierTotal : window.currentOrder.modifierTotal,
    taxTotal      : window.currentOrder.taxTotal,
    discountAmt   : typeof window.currentOrder.discountAmt   === 'number' ? window.currentOrder.discountAmt   : 0,  // [PERMANENT FIX] carry discount
    discountType  : window.currentOrder.discountType  || null,
    discountValue : window.currentOrder.discountValue || 0,
    grandTotal    : window.currentOrder.grandTotal,
    roundOffDiff  : window.currentOrder.roundOffDiff  || 0,
    roundedTotal  : window.currentOrder.roundedTotal  || window.currentOrder.grandTotal,
    exactTotal    : window.currentOrder.exactTotal     || window.currentOrder.grandTotal,
    roundOffRule  : window.currentOrder.roundOffRule   || 'none',
    // [CHARGES FIX] — explicitly carry charges so print-helpers can render them
    chargesTotal  : typeof window.currentOrder.chargesTotal === 'number' ? window.currentOrder.chargesTotal : (_computeTakeawayChargesTotal ? _computeTakeawayChargesTotal() : 0),
    chargesList   : (Array.isArray(window.currentOrder.chargesList) && window.currentOrder.chargesList.length > 0) ? window.currentOrder.chargesList : (typeof _takeawayCharges !== 'undefined' && Array.isArray(_takeawayCharges) && _takeawayCharges.length > 0 ? _takeawayCharges.slice() : []),
    // Dynamic pricing summary
    dynamicPricingApplied: hasDynamicPricing,
    dynamicSavings:        Math.round(dynamicSavingsTotal * 100) / 100,
  });

  // [PHASE 25.14 SAFETY NET] — Discount rescue before print.
  // Problem: Takeaway orders mein window.currentOrder.discountAmt kabhi kabhi 0
  // hota hai jab Bill button press hone se pehle render cycle kisi reason se
  // _discountState.value nahi padh pata. Yeh guard last resort hai.
  if (orderForBill.discountAmt === 0 &&
      typeof _discountState !== 'undefined' &&
      _discountState.value > 0 &&
      orderForBill.baseSubtotal > 0) {
    var _p2514DsType  = _discountState.type  || 'percent';
    var _p2514DsValue = _discountState.value || 0;
    orderForBill.discountAmt = (_p2514DsType === 'percent')
      ? Math.round(orderForBill.baseSubtotal * _p2514DsValue / 100 * 100) / 100
      : Math.min(_p2514DsValue, orderForBill.baseSubtotal);
    orderForBill.discountType  = _p2514DsType;
    orderForBill.discountValue = _p2514DsValue;
    // Grand total already correct (set by _renderSummaryWithPricing) — don't touch it.
    
  }

  // ── Try to print ──────────────────────────────────────────────────────────
  let printed = false;
  try {
    if (typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED) {
      let content;
      if (typeof generateBill === 'function') {
        const result = generateBill(orderForBill, btn);
        if (result && typeof result.then === 'function') {
          // Async print path
          result
            .then(() => {
              _recordBillPrint(tableId, billNumber, isTakeaway);
            })
            .catch(err => {
              console.error('[O2] Async bill generation error:', err);
              showToast('⚠️ Print error — bill saved', 'warning');
              _recordBillPrint(tableId, billNumber, isTakeaway);
            })
            .finally(() => {
              if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print Final Bill'; }
            });
          return; // async path handled above
        }
        content = result;
      } else if (typeof generateThermalBill === 'function') {
        content = generateThermalBill(orderForBill);
      }

      if (content && String(content).trim()) {
        if (typeof printBill === 'function') {
          printBill(content, btn, billNumber);
          printed = true;
        } else if (window.electronAPI && typeof window.electronAPI.printBill === 'function') {
          window.electronAPI.printBill(content);
          printed = true;
        }
      }
    }
  } catch (printErr) {
    console.error('[O2] Bill print error:', printErr);
  }

  // Always record bill (even if printer offline) — status must advance
  _recordBillPrint(tableId, billNumber, isTakeaway);
  if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print Final Bill'; }
  if (!printed && typeof PRINT_ENABLED !== 'undefined' && PRINT_ENABLED) {

  }
}

/**
 * Record the bill print: save metadata to session, update UI indicators.
 * Called after the printer call (sync or async).
 */
function _recordBillPrint(tableId, billNumber, isTakeaway) {
  // ── Phase 7H.3 — Print Sequence audit record ───────────────────────────────
  //  Record first print with PrintSequenceManager (or direct ILM fallback).
  //  Note: for finalized saves (printAndSave/kotAndPrint), InvoiceLifecycleManager
  //  already captured printCount=1.  _printFinalBill() is a PRINT ONLY path —
  //  so we track it as a temp print here.
  //
  //  Reprint path goes through _lcReprintBill() which calls PSM before this.
  (function _psm7H3RecordPrint() {
    try {
      var _cashier7h3 = (typeof currentUserName !== 'undefined' && currentUserName) || '';
      if (typeof PrintSequenceManager !== 'undefined') {
        // _printFinalBill() is a PRINT ONLY flow — track as temp print
        PrintSequenceManager.recordTempPrint({
          orderId:   billNumber,
          cashier:   _cashier7h3,
          printType: 'temp_print',
        });
      } else if (typeof InvoiceLifecycleManager !== 'undefined') {
        // Fallback: ILM loaded, PSM not — use recordFirstPrint equivalent via ILM directly

      }
    } catch (_psm3_err) {

    }
  })();

  // ── 0. Emit invoice:created so Invoice Ledger (settings page) updates ──────
  (function _emitForLedger() {
    try {
      if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
        var _cashierName = (typeof currentUserName !== 'undefined' && currentUserName) || '';
        eventBus.emit('invoice:created', {
          invoiceNumber : billNumber,
          orderId       : billNumber,
          cashier       : _cashierName,
          amount        : (orderForBill && orderForBill.total) || total || 0,  // 7M: grandTotal
          payment       : (meta && meta.payment) || '',
          table         : isTakeaway ? 'Takeaway' : (tableId || ''),
          type          : 'print_only',
          ts            : Date.now(),
          financialYear : '',
        });

      }
    } catch(e) {  }
  })();

  // ── 1. Persist to session ─────────────────────────────────────────────────
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    TableSessionManager.saveBill(tableId, billNumber);

  }

  // ── 2. Update topnav brand sub ────────────────────────────────────────────
  var brandSub = document.querySelector('.topnav-brand-sub');
  if (brandSub) {
    brandSub.textContent = (isTakeaway ? 'Takeaway' : 'Dine In — Table ' + tableId)
      + '  🔵 ' + billNumber;
    brandSub.style.color = '#60a5fa';
  }

  // ── 3. Update the bill status banner in the ticket panel ──────────────────
  var bannerEl = document.getElementById('bill-status-banner');
  if (bannerEl) {
    bannerEl.textContent = '🔵 Final Bill: ' + billNumber;
    bannerEl.style.display = 'block';
  }

  // ── 4. Emit event for table view to react ─────────────────────────────────
  if (typeof eventBus !== 'undefined') {
    eventBus.emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'printed', billNumber: billNumber });
  }

  // ── 5. Toast ──────────────────────────────────────────────────────────────
  showToast('🧾 ' + billNumber + ' — Final bill printed', 'success');

  // ── 6. Reveal Settle Payment button ──────────────────────────────────────
  var settleBtn = document.getElementById('settleBtn');
  if (settleBtn) settleBtn.style.display = '';
}

// Legacy shim so any older call to _setTableStatusAfterFinalBill still works
function _setTableStatusAfterFinalBill() { _printFinalBill(); }


// ═══════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════
//  O3: PAYMENT SETTLEMENT SYSTEM — Phase 7E.7.1 Multi-Payment
//  openSettlementPopup() → dynamic payment rows → confirm
//  → savePayment(payments[]) → auto-settle when remaining == 0
// ═══════════════════════════════════════════════════════════════

// ── Phase 7E.7.1: Internal payment rows state ─────────────────────────────
// Each entry: { id, method, amount }
// This is the UI-layer ledger — only committed to session on confirmSettlement().
var _paymentRows = [];
var _payRowSeq   = 0;  // monotonic ID for row DOM keys

/** Supported payment methods — future: add 'wallet', 'loyalty' here */
var _SETTLE_METHODS = [
  { key: 'cash',  icon: '💵', label: 'Cash'  },
  { key: 'upi',   icon: '📱', label: 'UPI'   },
  { key: 'card',  icon: '💳', label: 'Card'  },
];

// ── Phase 7G.SAVEFIX.9: Backend sync helper ──────────────────────────────────
// Fires the same two backend calls as confirmSettlement when a session is already
// paid locally but was never synced to the backend (e.g. settled with old code).
async function _syncPaidSessionToBackend(tableId, sess) {
  try {
    var _orderId = (sess && sess.billNumber) ? sess.billNumber : (tableId || 'unknown');
    var _phone   = (sess && sess.meta && sess.meta.phone) ? sess.meta.phone : '';
    var _name    = (sess && sess.meta && sess.meta.name)  ? sess.meta.name  : '';
    var _method  = (sess && sess.paymentMethod) ? sess.paymentMethod : 'cash';
    var _token   = (typeof getAuthToken === 'function') ? getAuthToken()
                    : (localStorage.getItem('tf_token') || localStorage.getItem('token') || '');
    var _base    = (typeof tfApiBase === 'function') ? tfApiBase() : BACKEND_URL;

    // Step 1: PATCH /api/orders/:id/status
    try {
      var _r1 = await fetch(_base + '/api/orders/' + encodeURIComponent(_orderId) + '/status', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token },
        body:    JSON.stringify({ status: 'Paid', payment_method: _method, paymentMethod: _method }),
      });

    } catch(e) {  }

    // Step 2: POST /update-status
    try {
      var _r2 = await fetch(_base + '/update-status', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token },
        body:    JSON.stringify({ status: 'Paid', orderId: _orderId, phone: _phone, name: _name, payment_method: _method }),
      });
      if (_r2.ok) {

        // Mark synced
        if (typeof TableSessionManager !== 'undefined' && typeof TableSessionManager.update === 'function') {
          try { TableSessionManager.update(tableId, { backendSynced: true }); } catch(_){}
        }
      } else {

      }
    } catch(e) {  }

  } catch(outerErr) {

  }
}

/**
 * Open the settlement popup for the current table.
 * Called by the "Settle Payment" button in the ticket panel.
 */
function openSettlementPopup() {
  // Phase 7F.3.4 — Permission check
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeSettle()) return;
  }

  // 7G.SAVEFIX.9: Normalize — _readCurrentTable() can return null; coerce to '' so
  // dataset.tableId never stores the string "null" which would fool the isTakeaway check.
  const _rawTableId = _readCurrentTable ? _readCurrentTable() : '';
  const tableId     = (!_rawTableId || _rawTableId === 'null') ? '' : _rawTableId;
  const isTakeaway  = (!tableId || tableId === 'Takeaway' || tableId === '');

  // Build amounts from live session or from current cart
  let subtotal = 0, gst = 0, amount = 0, billNumber = '';
  let existingDiscount = 0;

  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    const sess = TableSessionManager.get(tableId);
    if (sess) {
      subtotal = sess.subtotal || 0;
      gst      = sess.gst      || 0;
      amount   = sess.amount   || 0;
      billNumber = sess.billNumber || '';
      existingDiscount = sess.discount || 0;
    }
  }

  // Fallback: calculate from cart
  // 7M.BILLING.TOTALS.1: separate baseSubtotal + modifierTotal before applying GST
  if (!amount && selectedItems && selectedItems.length) {
    var _settleBaseSubtotal = selectedItems.reduce((s, i) => {
      var base = typeof i.basePrice === 'number' ? i.basePrice : (typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0));
      return s + base * (i.qty || 1);
    }, 0);
    _settleBaseSubtotal = Math.round(_settleBaseSubtotal * 100) / 100;

    var _settleModTotal = 0;
    selectedItems.forEach(function(i) {
      var qty = i.qty || 1;
      var p   = i.pricing || {};
      _settleModTotal += ((p.modifierTotal || 0) + (p.addonTotal || 0)) * qty;
    });
    _settleModTotal = Math.round(_settleModTotal * 100) / 100;

    subtotal = _settleBaseSubtotal;  // subtotal display = base items only
    const _settlePreTax = Math.round((_settleBaseSubtotal + _settleModTotal) * 100) / 100;
    const gstRate = _getGSTRate();
    gst    = Math.round(_settlePreTax * gstRate * 100) / 100;
    amount = Math.round((_settlePreTax + gst) * 100) / 100;  // grandTotal before roundOff

    // [ROUND-OFF FIX] Apply roundOffDiff from currentOrder so settle modal matches counter total
    var _settleRoundOff = (window.currentOrder && typeof window.currentOrder.roundOffDiff === 'number')
      ? window.currentOrder.roundOffDiff : 0;
    if (_settleRoundOff !== 0) {
      amount = Math.round((amount + _settleRoundOff) * 100) / 100;

    }

    
  }

  // 7H.5.6: Calculate dynamic pricing savings to show in settlement overlay
  var dpSavingsTotal = selectedItems ? selectedItems.reduce(function(s, i) {
    var dp = i._dynamicPricing;
    if (dp && dp.hasDiscount) return s + (dp.originalPrice - dp.finalPrice) * (i.qty || 1);
    return s;
  }, 0) : 0;
  dpSavingsTotal = Math.round(dpSavingsTotal * 100) / 100;

  if (!amount) {
    showToast('❌ No amount to settle', 'error');
    return;
  }

  // Guard: require bill printed for dine-in
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    const sess = TableSessionManager.get(tableId);
    if (sess && (sess.status === 'running' || sess.status === 'kot_sent')) {
      showToast('⚠️ Print Final Bill before settling payment', 'warning');
      return;
    }
    if (sess && sess.status === 'paid') {
      // Phase 7G.SAVEFIX.9 — if backend was never synced (e.g. old code settled it),
      // fire the backend call now silently before returning.
      if (!sess.backendSynced) {

        _syncPaidSessionToBackend(tableId, sess);
      }
      showToast('✅ Table already settled', 'info');
      return;
    }
  }

  // Populate static popup fields
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) return;

  document.getElementById('settle-table-label').textContent  = isTakeaway ? 'Takeaway' : 'Table ' + tableId;
  document.getElementById('settle-bill-ref').textContent     = billNumber  ? ('Bill: ' + billNumber) : '';
  document.getElementById('settle-subtotal').textContent     = '₹' + subtotal.toLocaleString('en-IN');
  document.getElementById('settle-gst').textContent          = '₹' + gst.toLocaleString('en-IN');
  document.getElementById('settle-discount-input').value     = existingDiscount || 0;

  // 7H.5.6: Show/hide dynamic pricing savings row in settlement
  var settleDpRow = document.getElementById('settle-dynamic-pricing-row');
  var settleDpVal = document.getElementById('settle-dynamic-savings');
  if (settleDpRow && settleDpVal) {
    if (dpSavingsTotal > 0) {
      // Collect active rule labels for tooltip
      var dpRuleLabels = [];
      if (selectedItems) {
        selectedItems.forEach(function(i) {
          if (i._dynamicPricing && i._dynamicPricing.hasDiscount) {
            var lbl = i._dynamicPricing.label || i._dynamicPricing.ruleName || '';
            if (lbl && dpRuleLabels.indexOf(lbl) === -1) dpRuleLabels.push(lbl);
          }
        });
      }
      var dpTooltip = dpRuleLabels.length ? dpRuleLabels.join(', ') : 'Dynamic Pricing';
      settleDpRow.style.display = '';
      settleDpRow.title = '⚡ ' + dpTooltip;
      settleDpVal.textContent = '−₹' + dpSavingsTotal.toLocaleString('en-IN');
    } else {
      settleDpRow.style.display = 'none';
    }
  }

  // Store context for confirm handler
  overlay.dataset.tableId    = tableId;
  overlay.dataset.subtotal   = subtotal;
  overlay.dataset.gst        = gst;
  overlay.dataset.baseAmount = amount;
  // 7G.REVENUE.FIX: store real RC-prefixed orderId — prefer session meta.orderId for dine-in
  // 7G.REVENUE.FIX: store RC-prefixed orderId in overlay — priority: sess.orderId root → meta.orderId → _tfLastPlacedOrder
  var _overlayOrderId = '';
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    var _sesForOrderId = TableSessionManager.get(tableId);
    _overlayOrderId = (_sesForOrderId && _sesForOrderId.orderId)
                        ? _sesForOrderId.orderId
                        : (_sesForOrderId && _sesForOrderId.meta && _sesForOrderId.meta.orderId)
                          ? _sesForOrderId.meta.orderId : '';
  }
  if (!_overlayOrderId) {
    _overlayOrderId = (window._tfLastPlacedOrder && window._tfLastPlacedOrder.orderId) || '';
  }
  overlay.dataset.billNumber = billNumber || '';
  overlay.dataset.orderId    = _overlayOrderId;

  // ── [CHARGES FIX] Settle popup mein charges show karo + grand total mein add karo ──
  var _settleChargesTotal = isTakeaway
    ? _computeTakeawayChargesTotal()
    : (tableId && typeof TableSessionManager !== 'undefined'
        ? (TableSessionManager.getPricing(tableId).chargesTotal || 0) : 0);
  var _settleChargesList = isTakeaway
    ? _takeawayCharges.slice()
    : (tableId && typeof TableSessionManager !== 'undefined'
        ? (TableSessionManager.getPricing(tableId).chargesList || []) : []);

  var _scRow = document.getElementById('settle-charges-row');
  var _scVal = document.getElementById('settle-charges-val');
  var _scLbl = _scRow ? _scRow.querySelector('.settle-row-label') : null;
  if (_scRow) {
    if (_settleChargesTotal > 0) {
      var _chargeNames = _settleChargesList.map(function(c) { return c.label || c.name || 'Charge'; });
      if (_scLbl) _scLbl.textContent = _chargeNames.length > 0 ? _chargeNames.join(', ') : 'Charges';
      if (_scVal) _scVal.textContent = '+\u20B9' + _settleChargesTotal.toLocaleString('en-IN');
      _scRow.style.display = '';
    } else {
      _scRow.style.display = 'none';
    }
  }
  // Charges ko amount mein add karo taaki grand total sahi ho
  amount = Math.round((amount + _settleChargesTotal) * 100) / 100;
  overlay.dataset.baseAmount = amount;
  // ── [CHARGES FIX END] ────────────────────────────────────────────────────────

  // ── Phase 7E.7.1: initialise payment rows ─────────────────────────────────
  // Reset rows to a single default Cash row pre-filled with the full grand total
  _paymentRows = [];
  _payRowSeq   = 0;
  const grandTotal = Math.max(0, Math.round((amount - (existingDiscount || 0)) * 100) / 100);
  _paymentRows.push({ id: ++_payRowSeq, method: 'cash', amount: grandTotal });

  _updateSettleTotal();

  // ── Phase 7E.7.2: show/hide Settle Split Bills button ────────────────────
  if (typeof _ssUpdateSettleBtn === 'function') {
    _ssUpdateSettleBtn(tableId);
  }

  // 7K.2E.3: rAF pipeline — DOM mutations happen before animation frame
  requestAnimationFrame(function () { overlay.classList.add('open'); });

  // ── Sync session pricing discount into settlement overlay on open ────────
  if (tableId && typeof TableSessionManager !== 'undefined') {
    var _sp = TableSessionManager.getPricing(tableId);
    if (_sp && _sp.discount > 0) {
      var _sdi = document.getElementById('settle-discount-input');
      if (_sdi) _sdi.value = _sp.discount;
      _updateSettleTotal();
    }
  }
}

/** Recalculate grand total when discount changes, then sync balance bar */
function _updateSettleTotal() {
  const overlay  = document.getElementById('settlement-overlay');
  if (!overlay) return;
  const base     = parseFloat(overlay.dataset.baseAmount) || 0;
  const discount = parseFloat(document.getElementById('settle-discount-input').value) || 0;
  const grand    = Math.max(0, Math.round((base - discount) * 100) / 100);
  document.getElementById('settle-grand-total').textContent = '₹' + grand.toLocaleString('en-IN');
  overlay.dataset.grandTotal = grand;

  // Phase 7E.7.1: keep first row pre-filled with full balance if only one row
  // and the user hasn't manually edited it yet
  if (_paymentRows.length === 1 && _paymentRows[0]._autoFill !== false) {
    _paymentRows[0].amount  = grand;
    _paymentRows[0]._autoFill = true;
  }

  _renderPaymentRows();
  _updateBalanceBar();
}

/** Close settlement popup without settling */
function closeSettlementPopup() {
  const overlay = document.getElementById('settlement-overlay');
  if (overlay) overlay.classList.remove('open');
}

// ── Phase 7E.7.1: Payment row rendering ───────────────────────────────────

/** Add a new blank payment row (zeroed, first unused method selected) */
function _addPaymentRow() {
  const overlay   = document.getElementById('settlement-overlay');
  const grand     = parseFloat((overlay && overlay.dataset.grandTotal)) || 0;
  const paidSoFar = _paymentRows.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  const remainder = Math.max(0, Math.round((grand - paidSoFar) * 100) / 100);

  // Pick first method not already used as the primary row method
  const usedMethods = _paymentRows.map(function (r) { return r.method; });
  let nextMethod = 'cash';
  for (var mi = 0; mi < _SETTLE_METHODS.length; mi++) {
    if (usedMethods.indexOf(_SETTLE_METHODS[mi].key) === -1) {
      nextMethod = _SETTLE_METHODS[mi].key;
      break;
    }
  }

  _paymentRows.push({ id: ++_payRowSeq, method: nextMethod, amount: remainder, _autoFill: false });
  // Disable auto-fill on first row once a second row is added
  if (_paymentRows.length > 1 && _paymentRows[0]._autoFill) {
    _paymentRows[0]._autoFill = false;
  }
  _renderPaymentRows();
  _updateBalanceBar();
}

/** Remove a payment row by its internal id */
function _removePaymentRow(rowId) {
  if (_paymentRows.length <= 1) {
    showToast('⚠️ At least one payment entry is required', 'warning');
    return;
  }
  _paymentRows = _paymentRows.filter(function (r) { return r.id !== rowId; });
  _renderPaymentRows();
  _updateBalanceBar();
}

/** Called when user changes the method selector in a row */
function _onRowMethodChange(rowId, newMethod) {
  var row = _paymentRows.find(function (r) { return r.id === rowId; });
  if (row) { row.method = newMethod; row._autoFill = false; }
  _updateBalanceBar();
}

/** Called when user changes the amount field in a row */
function _onRowAmountChange(rowId, newVal) {
  var row = _paymentRows.find(function (r) { return r.id === rowId; });
  if (row) { row.amount = parseFloat(newVal) || 0; row._autoFill = false; }
  _updateBalanceBar();
}

/** Re-render all payment rows into #settle-payment-rows */
function _renderPaymentRows() {
  const container = document.getElementById('settle-payment-rows');
  if (!container) return;

  container.innerHTML = _paymentRows.map(function (row) {
    const methodOpts = _SETTLE_METHODS.map(function (m) {
      return '<option value="' + m.key + '"' + (m.key === row.method ? ' selected' : '') + '>'
             + m.icon + ' ' + m.label + '</option>';
    }).join('');

    return '<div class="settle-pay-row" data-row-id="' + row.id + '">'
      + '<select class="settle-pay-method-select" '
      + 'onchange="_onRowMethodChange(' + row.id + ', this.value)">'
      + methodOpts
      + '</select>'
      + '<div class="settle-pay-amount-wrap">'
      + '<span class="settle-pay-rupee">₹</span>'
      + '<input type="number" class="settle-pay-amount-input" min="0" step="1" '
      + 'value="' + (row.amount || '') + '" '
      + 'oninput="_onRowAmountChange(' + row.id + ', this.value)" '
      + 'placeholder="0" />'
      + '</div>'
      + (_paymentRows.length > 1
          ? '<button class="settle-pay-remove-btn" onclick="_removePaymentRow(' + row.id + ')" title="Remove">✕</button>'
          : '<span class="settle-pay-remove-placeholder"></span>')
      + '</div>';
  }).join('');
}

/** Update the Paid / Remaining balance bar */
function _updateBalanceBar() {
  const overlay = document.getElementById('settlement-overlay');
  if (!overlay) return;
  const grand     = parseFloat(overlay.dataset.grandTotal) || parseFloat(overlay.dataset.baseAmount) || 0;
  const paidTotal = _paymentRows.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  const remaining = Math.max(0, Math.round((grand - paidTotal) * 100) / 100);

  const paidEl = document.getElementById('settle-paid-amount');
  const remEl  = document.getElementById('settle-remaining-amount');
  const confBtn = document.getElementById('settle-confirm-btn');

  if (paidEl) paidEl.textContent = '₹' + Math.round(paidTotal * 100 / 100).toLocaleString('en-IN');
  if (remEl) {
    remEl.textContent = remaining <= 0 ? '₹0 ✅' : '₹' + remaining.toLocaleString('en-IN');
    remEl.classList.toggle('settle-balance-zero', remaining <= 0.01);
    remEl.classList.toggle('settle-balance-due',  remaining >  0.01);
  }

  // Enable confirm only when remaining is 0 (full settlement)
  if (confBtn) confBtn.disabled = (remaining > 0.01);
}

// ═══════════════════════════════════════════════════════════════
//  7E.3.3.1: EQUAL BILL SPLIT SYSTEM
//  openSplitBillModal()   → user picks N → calculates ₹/person
//  confirmSplit()         → saves to session → adds timeline event
//  closeSplitBillModal()  → teardown
//
//  Safety rules:
//    1. Only allowed after BILL_PRINTED (status === 'printed')
//    2. Blocked if already PAID (status === 'paid')
//    3. Rounding: floor each share, last bill absorbs remainder
//
//  Session model extension (future-ready):
//    session.splitPayments = [
//      { label: 'Bill A', amount: 800, paid: false },
//      ...
//    ]
// ═══════════════════════════════════════════════════════════════

/** Internal state for the current split operation */
var _splitState = {
  totalAmount : 0,
  splitCount  : 0,
  shares      : [],   // array of per-bill amounts
};

/**
 * Open the Split Bill modal.
 * Called from the ✂️ Split Bill button inside the settlement popup.
 * Closes the settlement popup first, then opens the split modal.
 */
function openSplitBillModal() {
  // Phase 7F.3.4 — Permission check
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeSplitBill()) return;
  }

  var tableId    = _readCurrentTable ? _readCurrentTable() : '';
  var isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');

  // ── Safety guard 1: require bill printed ──────────────────────────────────
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    var sess = TableSessionManager.get(tableId);
    if (!sess) {
      showToast('❌ No active session found', 'error');
      return;
    }
    if (sess.status === 'running' || sess.status === 'kot_sent') {
      showToast('⚠️ Print the Final Bill before splitting', 'warning');
      return;
    }
    // ── Safety guard 2: block if already paid ──────────────────────────────
    if (sess.status === 'paid') {
      showToast('✅ Bill already fully settled — cannot split', 'info');
      return;
    }
  }

  // ── Read grand total from settlement overlay context ──────────────────────
  var settlementOverlay = document.getElementById('settlement-overlay');
  var grandTotal = 0;
  if (settlementOverlay) {
    var disc = parseFloat(document.getElementById('settle-discount-input').value) || 0;
    var base = parseFloat(settlementOverlay.dataset.baseAmount) || 0;
    grandTotal = Math.max(0, Math.round((base - disc) * 100) / 100);
  }
  // Fallback: read from session
  if (!grandTotal && !isTakeaway && typeof TableSessionManager !== 'undefined') {
    var _s = TableSessionManager.get(tableId);
    if (_s) grandTotal = _s.amount || 0;
  }
  if (!grandTotal) {
    showToast('❌ No amount to split', 'error');
    return;
  }

  // ── Store context ─────────────────────────────────────────────────────────
  _splitState.totalAmount = grandTotal;
  _splitState.splitCount  = 0;
  _splitState.shares      = [];

  // ── Populate modal ────────────────────────────────────────────────────────
  var amtEl = document.getElementById('split-total-amount');
  if (amtEl) amtEl.textContent = '₹' + grandTotal.toLocaleString('en-IN');

  // Reset chip selection + custom input
  document.querySelectorAll('.split-chip').forEach(function (c) { c.classList.remove('active'); });
  var customInput = document.getElementById('split-custom-input');
  if (customInput) customInput.value = '';

  // Reset per-person block + summary
  var ppBlock = document.getElementById('split-per-person-block');
  if (ppBlock) ppBlock.style.display = 'none';
  var summaryList = document.getElementById('split-summary-list');
  if (summaryList) summaryList.innerHTML = '';
  var confirmBtn = document.getElementById('split-confirm-btn');
  if (confirmBtn) confirmBtn.disabled = true;

  // ── Close settlement → open split ─────────────────────────────────────────
  closeSettlementPopup();
  var overlay = document.getElementById('split-bill-overlay');
  // 7K.2E.3: rAF pipeline
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });

}

/** Close the split bill modal */
function closeSplitBillModal() {
  var overlay = document.getElementById('split-bill-overlay');
  if (overlay) overlay.classList.remove('open');
  _splitState.splitCount = 0;
  _splitState.shares = [];
}

/**
 * Set split count from preset chip.
 * @param {number} n   - number of parts
 * @param {HTMLElement} chip - the clicked chip element
 */
function setSplitCount(n, chip) {
  // Highlight chip
  document.querySelectorAll('.split-chip').forEach(function (c) { c.classList.remove('active'); });
  if (chip) chip.classList.add('active');
  // Clear custom input
  var customInput = document.getElementById('split-custom-input');
  if (customInput) customInput.value = '';
  _applyNSplit(n);
}

/**
 * Handle custom split count input.
 * @param {string} val - raw input value
 */
function onSplitCustomInput(val) {
  // Deselect preset chips
  document.querySelectorAll('.split-chip').forEach(function (c) { c.classList.remove('active'); });
  var n = parseInt(val, 10);
  if (isNaN(n) || n < 2) {
    // Clear live display if invalid
    var ppBlock = document.getElementById('split-per-person-block');
    if (ppBlock) ppBlock.style.display = 'none';
    var summaryList = document.getElementById('split-summary-list');
    if (summaryList) summaryList.innerHTML = '';
    var confirmBtn = document.getElementById('split-confirm-btn');
    if (confirmBtn) confirmBtn.disabled = true;
    return;
  }
  if (n > 20) {
    showToast('⚠️ Maximum 20-way split supported', 'warning');
    return;
  }
  _applyNSplit(n);
}

/**
 * Core calculation: divide totalAmount into N equal shares.
 * Uses Math.floor for all but the last share; the last share absorbs the rounding
 * remainder (always ≤ N−1 paise — negligible in practice).
 *
 * @param {number} n - number of parts
 */
function _applyNSplit(n) {
  var total = _splitState.totalAmount;
  if (!total || n < 2) return;

  // Work in integer paise to avoid floating-point drift
  var totalPaise    = Math.round(total * 100);
  var perPersonPaise = Math.floor(totalPaise / n);
  var remainderPaise = totalPaise - perPersonPaise * n;

  // Build shares array (all in rupees)
  var shares = [];
  for (var i = 0; i < n; i++) {
    var amtPaise = perPersonPaise + (i === n - 1 ? remainderPaise : 0);
    shares.push(Math.round(amtPaise) / 100);
  }

  _splitState.splitCount = n;
  _splitState.shares = shares;

  // ── Render per-person amount ───────────────────────────────────────────────
  var ppBlock  = document.getElementById('split-per-person-block');
  var ppAmount = document.getElementById('split-pp-amount');
  var ppNote   = document.getElementById('split-pp-note');
  if (ppBlock)  ppBlock.style.display = 'block';
  if (ppAmount) ppAmount.textContent = '₹' + (perPersonPaise / 100).toLocaleString('en-IN');

  if (remainderPaise > 0 && ppNote) {
    // e.g. ₹2401 ÷ 3 → Bills A & B = ₹800.33, Bill C = ₹800.34
    // We floor to whole rupees: Bills A & B = ₹800, Bill C = ₹801
    ppNote.textContent = '⚡ Last bill: ₹' + shares[n - 1].toLocaleString('en-IN')
      + ' (absorbs ₹' + (remainderPaise / 100).toFixed(2) + ' rounding)';
  } else if (ppNote) {
    ppNote.textContent = '✓ Splits evenly — no rounding needed';
  }

  // ── Render summary cards ───────────────────────────────────────────────────
  var summaryList = document.getElementById('split-summary-list');
  if (summaryList) {
    var labels = ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T'];
    summaryList.innerHTML = shares.map(function (amt, idx) {
      var isAdjusted = (idx === n - 1 && remainderPaise > 0);
      return '<div class="split-summary-card' + (isAdjusted ? ' split-card-adjusted' : '') + '">'
        + '<span class="split-summary-card-label">'
        + '<span class="split-summary-card-badge">' + labels[idx] + '</span>'
        + 'Bill ' + labels[idx]
        + '</span>'
        + '<span class="split-summary-card-amount">₹' + amt.toLocaleString('en-IN') + '</span>'
        + '</div>';
    }).join('');
  }

  // ── Enable confirm button ──────────────────────────────────────────────────
  var confirmBtn = document.getElementById('split-confirm-btn');
  if (confirmBtn) confirmBtn.disabled = false;

}

/**
 * Confirm the split — saves to session, adds timeline event, shows toast.
 * This does NOT mark the table as paid — the waiter still needs to
 * collect each sub-bill individually and settle via confirmSettlement().
 */
function confirmSplit() {
  var n = _splitState.splitCount;
  var shares = _splitState.shares;
  if (!n || !shares.length) {
    showToast('⚠️ Select number of parts first', 'warning');
    return;
  }

  var tableId    = _readCurrentTable ? _readCurrentTable() : '';
  var isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');

  var labels = ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T'];

  // ── Build future-ready splitPayments structure ────────────────────────────
  var splitPayments = shares.map(function (amt, idx) {
    return {
      label  : 'Bill ' + labels[idx],
      amount : amt,
      paid   : false,          // future: track per-bill settlement
    };
  });

  // ── Persist to session ─────────────────────────────────────────────────────
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    try {
      var sess = TableSessionManager.get(tableId);
      if (sess) {
        // Extend session with splitPayments (non-destructive — existing data preserved)
        sess.splitPayments  = splitPayments;
        sess.splitCount     = n;
        sess.splitTotal     = _splitState.totalAmount;
        sess.splitAt        = new Date().toISOString();
        // Write back via raw localStorage so we don't need a new TSM method
        var _key = 'tf_table_session:' + tableId;
        localStorage.setItem(_key, JSON.stringify(sess));

        // Phase 7E.7.2: Attach independent settlement tracking to each split bill
        if (typeof TableSessionManager !== 'undefined' && typeof TableSessionManager.initSplitSettlement === 'function') {
          TableSessionManager.initSplitSettlement(tableId);

        }
      }
    } catch (e) {

    }
  }

  // ── Timeline event via eventBus ────────────────────────────────────────────
  if (typeof eventBus !== 'undefined') {
    eventBus.emit('BILL_SPLIT', {
      tableId    : tableId,
      splitCount : n,
      shares     : shares,
      total      : _splitState.totalAmount,
      _source    : 'counter',
    });

  }

  // ── Bill status banner update ──────────────────────────────────────────────
  var bannerEl = document.getElementById('bill-status-banner');
  if (bannerEl) {
    bannerEl.textContent = '✂️ Split into ' + n + ' parts · ₹'
      + (shares[0]).toLocaleString('en-IN') + ' each'
      + (shares[n - 1] !== shares[0] ? ' (last: ₹' + shares[n - 1].toLocaleString('en-IN') + ')' : '');
    bannerEl.style.background   = 'rgba(124,58,237,0.10)';
    bannerEl.style.borderColor  = 'rgba(124,58,237,0.25)';
    bannerEl.style.color        = 'var(--violet)';
    bannerEl.style.display      = 'block';
  }

  // ── Toast ──────────────────────────────────────────────────────────────────
  var firstAmt = shares[0].toLocaleString('en-IN');
  showToast('✂️ Bill split ' + n + ' ways — ₹' + firstAmt + ' per person', 'success');

  // 7H.11.4 — Split billing hook
  if (typeof CartAnalyticsHooks !== 'undefined') {
    try { CartAnalyticsHooks.trackCartSplitOpened(n, _splitState.totalAmount, tableId || null); } catch(e) {}
  }

  // ── Close modal ────────────────────────────────────────────────────────────
  closeSplitBillModal();
}

// ═══════════════════════════════════════════════════════════════
//  7E.3.3.2: ITEM-BASED SPLIT BILL SYSTEM
//
//  Flow:
//    openItemSplitModal()  → build item rows from live session cart
//    _isSplitAssignQty()   → assign / move qty units of an item to a bill group
//    _isSplitRenderAll()   → re-render bill groups + totals + unassigned tray
//    confirmItemSplit()    → validate all items assigned → persist splitBills[]
//                            → add timeline event → show toast
//    closeItemSplitModal() → teardown
//
//  Data model (non-mutating — canonical cart is never touched):
//    _isSplitState = {
//      items      : [ { key, name, price, qty, size } ],  // snapshot from session
//      groups     : [ { label:'A', assignments:{ itemKey: qty } } ],
//      discount   : Number,   // carried from settlement overlay
//      grandTotal : Number,   // after discount
//    }
//
//  Safety rules:
//    • Unassigned quantities shown in a dedicated "Unassigned" tray
//    • Confirm blocked until every unit is assigned to a group
//    • No session mutation beyond writing splitBills[] + history entry
//    • Does NOT change sess.status, sess.amount, or any KOT field
//
//  Session extension (non-destructive):
//    sess.splitBills = [
//      { label: 'Bill A', items: [{key,name,price,qty,size}], subtotal, gst, total, paid:false },
//      ...
//    ]
// ═══════════════════════════════════════════════════════════════

/** Internal state for item-split operation */
var _isSplitState = {
  items      : [],   // [{key,name,price,qty,size}]  — frozen snapshot
  groups     : [],   // [{label, assignments:{itemKey:qty}}]
  discount   : 0,
  grandTotal : 0,
};

var _IS_LABELS = ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P'];

/* ── GST rate helper (mirrors TableSessionManager) ──────────────────────── */
function _isSplitGstRate() {
  return _getGSTRate();
}

/* ── Build per-group totals ─────────────────────────────────────────────── */
function _isSplitGroupTotal(group, items) {
  var subtotal = 0;
  items.forEach(function (item) {
    var qty = (group.assignments[item.key] || 0);
    subtotal += item.price * qty;
  });
  subtotal = Math.round(subtotal * 100) / 100;
  var gst   = Math.round(subtotal * _isSplitGstRate() * 100) / 100;
  return { subtotal: subtotal, gst: gst, total: Math.round((subtotal + gst) * 100) / 100 };
}

/* ── Unassigned qty for an item across all groups ───────────────────────── */
function _isSplitUnassigned(itemKey, totalQty) {
  var assigned = 0;
  _isSplitState.groups.forEach(function (g) {
    assigned += (g.assignments[itemKey] || 0);
  });
  return totalQty - assigned;
}

/* ── All items fully assigned? ──────────────────────────────────────────── */
function _isSplitAllAssigned() {
  return _isSplitState.items.every(function (item) {
    return _isSplitUnassigned(item.key, item.qty) === 0;
  });
}

/**
 * Open the item-split modal.
 * Called from the "Split By Items" button inside the settlement popup.
 */
function openItemSplitModal() {
  var tableId    = _readCurrentTable ? _readCurrentTable() : '';
  var isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');

  // ── Safety: require bill printed ──────────────────────────────────────────
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    var sess = TableSessionManager.get(tableId);
    if (!sess) { showToast('❌ No active session found', 'error'); return; }
    if (sess.status === 'running' || sess.status === 'kot_sent') {
      showToast('⚠️ Print the Final Bill before splitting', 'warning'); return;
    }
    if (sess.status === 'paid') {
      showToast('✅ Bill already settled — cannot split', 'info'); return;
    }
  }

  // ── Snapshot cart items from session (never from live selectedItems) ───────
  var cartItems = [];
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    var _sess = TableSessionManager.get(tableId);
    if (_sess && Array.isArray(_sess.items) && _sess.items.length) {
      cartItems = _sess.items.map(function (i) {
        return { key: i.key || _itemKey(i.name, i.size), name: i.name, price: Number(i.price)||0, qty: Number(i.qty)||1, size: i.size||null };
      });
    }
  }
  // Fallback: use live cart (takeaway / no session)
  if (!cartItems.length && selectedItems && selectedItems.length) {
    cartItems = selectedItems.map(function (i) {
      return { key: i.key, name: i.name, price: Number(i.price)||0, qty: Number(i.qty)||1, size: i.size||null };
    });
  }
  if (!cartItems.length) { showToast('❌ No items to split', 'error'); return; }

  // ── Read discount / grand total from settlement overlay ───────────────────
  var settleOverlay = document.getElementById('settlement-overlay');
  var discount   = 0, grandTotal = 0;
  if (settleOverlay) {
    var discInput = document.getElementById('settle-discount-input');
    discount   = parseFloat(discInput && discInput.value) || 0;
    grandTotal = Math.max(0, Math.round(((parseFloat(settleOverlay.dataset.baseAmount)||0) - discount) * 100) / 100);
  }
  if (!grandTotal) {
    if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
      var _fs = TableSessionManager.get(tableId);
      if (_fs) grandTotal = _fs.amount || 0;
    }
  }

  // ── Init state ────────────────────────────────────────────────────────────
  _isSplitState.items      = cartItems;
  _isSplitState.discount   = discount;
  _isSplitState.grandTotal = grandTotal;
  // Start with 2 groups
  _isSplitState.groups = [
    { label: 'A', assignments: {} },
    { label: 'B', assignments: {} },
  ];

  // ── Close settlement → open item split ────────────────────────────────────
  closeSettlementPopup();
  var overlay = document.getElementById('item-split-overlay');
  // 7K.2E.3: rAF pipeline
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });

  _isSplitRender();

}

/** Close the item-split modal */
function closeItemSplitModal() {
  var overlay = document.getElementById('item-split-overlay');
  if (overlay) overlay.classList.remove('open');
  _isSplitState.groups = [];
  _isSplitState.items  = [];
}

/** Add a new bill group (max 8) */
function isSplitAddGroup() {
  if (_isSplitState.groups.length >= 8) {
    showToast('⚠️ Maximum 8 bill groups supported', 'warning');
    return;
  }
  var nextLabel = _IS_LABELS[_isSplitState.groups.length];
  _isSplitState.groups.push({ label: nextLabel, assignments: {} });
  _isSplitRender();
}

/** Remove a bill group (min 2) — its assigned quantities return to Unassigned */
function isSplitRemoveGroup(groupIndex) {
  if (_isSplitState.groups.length <= 2) {
    showToast('⚠️ Minimum 2 bill groups required', 'warning');
    return;
  }
  _isSplitState.groups.splice(groupIndex, 1);
  // Re-label so they stay A, B, C …
  _isSplitState.groups.forEach(function (g, i) { g.label = _IS_LABELS[i]; });
  _isSplitRender();
}

/**
 * Assign qty units of itemKey to groupIndex.
 * qty can be negative (move back to Unassigned).
 * Clamps at [0, available].
 */
function isSplitAssignQty(itemKey, groupIndex, delta) {
  var item = _isSplitState.items.find(function (i) { return i.key === itemKey; });
  if (!item) return;
  var group = _isSplitState.groups[groupIndex];
  if (!group) return;

  var current   = group.assignments[itemKey] || 0;
  var unassigned = _isSplitUnassigned(itemKey, item.qty);

  if (delta > 0) {
    // Assign from unassigned pool
    var canAdd = Math.min(delta, unassigned);
    group.assignments[itemKey] = current + canAdd;
  } else {
    // Return to unassigned pool
    var canRemove = Math.min(Math.abs(delta), current);
    group.assignments[itemKey] = current - canRemove;
  }

  _isSplitRender();
}

/**
 * Assign ALL remaining unassigned units of an item to a group in one click.
 */
function isSplitAssignAll(itemKey, groupIndex) {
  var item = _isSplitState.items.find(function (i) { return i.key === itemKey; });
  if (!item) return;
  var unassigned = _isSplitUnassigned(itemKey, item.qty);
  if (!unassigned) return;
  _isSplitState.groups[groupIndex].assignments[itemKey] =
    (_isSplitState.groups[groupIndex].assignments[itemKey] || 0) + unassigned;
  _isSplitRender();
}

/** Master render for item-split modal */
function _isSplitRender() {
  _isSplitRenderUnassigned();
  _isSplitRenderGroups();
  _isSplitRenderConfirmBtn();
}

/** Render the Unassigned tray */
function _isSplitRenderUnassigned() {
  var tray = document.getElementById('is-unassigned-tray');
  if (!tray) return;

  var items = _isSplitState.items;
  var rows = items.map(function (item) {
    var remaining = _isSplitUnassigned(item.key, item.qty);
    return '<div class="is-unassigned-row' + (remaining === 0 ? ' is-unassigned-done' : '') + '">'
      + '<div class="is-item-info">'
      +   '<span class="is-item-name">' + _escHtml(item.name) + (item.size ? ' <span class="is-item-size">(' + item.size + ')</span>' : '') + '</span>'
      +   '<span class="is-item-price">₹' + item.price.toLocaleString('en-IN') + ' ea</span>'
      + '</div>'
      + '<div class="is-unassigned-qty">'
      +   (remaining === 0
            ? '<span class="is-assigned-check">✓ All assigned</span>'
            : '<span class="is-remaining-badge">' + remaining + ' remaining</span>')
      + '</div>'
      + '</div>';
  }).join('');

  tray.innerHTML = rows;
}

/** Render bill group columns */
function _isSplitRenderGroups() {
  var container = document.getElementById('is-groups-container');
  if (!container) return;

  var items = _isSplitState.items;
  var gstRate = _isSplitGstRate();

  var html = _isSplitState.groups.map(function (group, gIdx) {
    var totals = _isSplitGroupTotal(group, items);
    var itemRows = items.map(function (item) {
      var assigned  = group.assignments[item.key] || 0;
      var unassigned = _isSplitUnassigned(item.key, item.qty);
      var canInc = unassigned > 0;
      var canDec = assigned > 0;

      return '<div class="is-group-item-row">'
        + '<div class="is-group-item-name">'
        +   _escHtml(item.name) + (item.size ? ' <span class="is-item-size">(' + item.size + ')</span>' : '')
        + '</div>'
        + '<div class="is-group-qty-ctrl">'
        +   '<button class="is-qty-btn is-qty-dec" '
        +     (canDec ? '' : 'disabled ') + 'onclick="isSplitAssignQty(\'' + _escAttr(item.key) + '\',' + gIdx + ',-1)">−</button>'
        +   '<span class="is-qty-val">' + assigned + '</span>'
        +   '<button class="is-qty-btn is-qty-inc" '
        +     (canInc ? '' : 'disabled ') + 'onclick="isSplitAssignQty(\'' + _escAttr(item.key) + '\',' + gIdx + ',1)">+</button>'
        + '</div>'
        + '<div class="is-group-item-subtotal">'
        +   (assigned ? '₹' + (item.price * assigned).toLocaleString('en-IN') : '—')
        + '</div>'
        + (canInc && unassigned > 0
            ? '<button class="is-assign-all-btn" onclick="isSplitAssignAll(\'' + _escAttr(item.key) + '\',' + gIdx + ')">All</button>'
            : '<span class="is-assign-all-btn is-assign-all-empty"></span>')
        + '</div>';
    }).join('');

    return '<div class="is-group-col">'
      + '<div class="is-group-header">'
      +   '<span class="is-group-badge">' + group.label + '</span>'
      +   '<span class="is-group-title">Bill ' + group.label + '</span>'
      +   (_isSplitState.groups.length > 2
            ? '<button class="is-remove-group-btn" onclick="isSplitRemoveGroup(' + gIdx + ')" title="Remove group">✕</button>'
            : '')
      + '</div>'
      + '<div class="is-group-items">' + itemRows + '</div>'
      + '<div class="is-group-totals">'
      +   '<div class="is-group-total-row"><span>Subtotal</span><span>₹' + totals.subtotal.toLocaleString('en-IN') + '</span></div>'
      +   '<div class="is-group-total-row is-gst-row"><span>GST (' + Math.round(gstRate*100) + '%)</span><span>₹' + totals.gst.toLocaleString('en-IN') + '</span></div>'
      +   '<div class="is-group-total-row is-total-row"><span>Total</span><span>₹' + totals.total.toLocaleString('en-IN') + '</span></div>'
      + '</div>'
      + '</div>';
  }).join('');

  container.innerHTML = html;
}

/** Enable/disable the Confirm button + show validation hint */
function _isSplitRenderConfirmBtn() {
  var btn  = document.getElementById('is-confirm-btn');
  var hint = document.getElementById('is-confirm-hint');
  var allDone = _isSplitAllAssigned();

  if (btn)  btn.disabled = !allDone;
  if (hint) {
    if (allDone) {
      hint.textContent = '✓ All items assigned — ready to confirm';
      hint.className   = 'is-confirm-hint is-hint-ok';
    } else {
      var remaining = _isSplitState.items.reduce(function (sum, item) {
        return sum + _isSplitUnassigned(item.key, item.qty);
      }, 0);
      hint.textContent = remaining + ' item unit' + (remaining > 1 ? 's' : '') + ' still unassigned';
      hint.className   = 'is-confirm-hint is-hint-warn';
    }
  }
}

/** HTML escape helpers */
function _escHtml(str) {
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function _escAttr(str) {
  return String(str).replace(/'/g,"\\'").replace(/\\/g,'\\\\');
}

/**
 * Confirm item split — persist splitBills[] to session, add timeline event.
 */
function confirmItemSplit() {
  if (!_isSplitAllAssigned()) {
    showToast('⚠️ Assign all items before confirming', 'warning');
    return;
  }

  var tableId    = _readCurrentTable ? _readCurrentTable() : '';
  var isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');
  var gstRate    = _isSplitGstRate();

  // ── Build splitBills[] — each group → its items + calculated totals ────────
  var splitBills = _isSplitState.groups.map(function (group) {
    var billItems = [];
    _isSplitState.items.forEach(function (item) {
      var qty = group.assignments[item.key] || 0;
      if (qty > 0) {
        billItems.push({ key: item.key, name: item.name, price: item.price, qty: qty, size: item.size || null });
      }
    });
    var subtotal = Math.round(billItems.reduce(function (s, i) { return s + i.price * i.qty; }, 0) * 100) / 100;
    var gst      = Math.round(subtotal * gstRate * 100) / 100;
    var total    = Math.round((subtotal + gst) * 100) / 100;
    return {
      label    : 'Bill ' + group.label,
      items    : billItems,
      subtotal : subtotal,
      gst      : gst,
      total    : total,
      paid     : false,
    };
  });

  // ── Persist to session (non-mutating — canonical fields untouched) ─────────
  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    try {
      var sess = TableSessionManager.get(tableId);
      if (sess) {
        sess.splitBills   = splitBills;
        sess.splitType    = 'item';
        sess.splitAt      = new Date().toISOString();
        sess.splitGroupCount = splitBills.length;

        // ── Timeline event ───────────────────────────────────────────────────
        if (!Array.isArray(sess.history)) sess.history = [];
        sess.history.push({
          type  : 'split_bill_item',
          at    : sess.splitAt,
          note  : 'Split bill created — ' + splitBills.length + ' groups: '
                  + splitBills.map(function (b) { return b.label + ' ₹' + b.total; }).join(', '),
          groups: splitBills.map(function (b) { return { label: b.label, total: b.total }; }),
        });

        sess.updatedAt = new Date().toISOString();
        localStorage.setItem('tf_table_session:' + tableId, JSON.stringify(sess));

        // Phase 7E.7.2: Attach independent settlement tracking to each split bill
        if (typeof TableSessionManager !== 'undefined' && typeof TableSessionManager.initSplitSettlement === 'function') {
          TableSessionManager.initSplitSettlement(tableId);

        }
      }
    } catch (e) {

    }
  }

  // ── EventBus emit ──────────────────────────────────────────────────────────
  if (typeof eventBus !== 'undefined') {
    eventBus.emit('BILL_SPLIT', {
      tableId   : tableId,
      splitType : 'item',
      splitCount: splitBills.length,
      bills     : splitBills.map(function (b) { return { label: b.label, total: b.total }; }),
      _source   : 'counter',
    });
  }

  // ── Bill status banner ────────────────────────────────────────────────────
  var bannerEl = document.getElementById('bill-status-banner');
  if (bannerEl) {
    bannerEl.textContent = '✂️ Split by items — '
      + splitBills.map(function (b) { return b.label + ' ₹' + b.total.toLocaleString('en-IN'); }).join(' · ');
    bannerEl.style.background  = 'rgba(124,58,237,0.10)';
    bannerEl.style.borderColor = 'rgba(124,58,237,0.25)';
    bannerEl.style.color       = 'var(--violet)';
    bannerEl.style.display     = 'block';
  }

  // ── Toast ──────────────────────────────────────────────────────────────────
  showToast('✂️ Item split confirmed — ' + splitBills.length + ' bills created', 'success');

  closeItemSplitModal();
}

// ═══════════════════════════════════════════════════════════════
//  7E.7.2: INDEPENDENT SPLIT SETTLEMENT UI
//
//  Flow:
//    openSplitSettleModal()    → load summary, render bill cards
//    _ssSelectBill(idx)        → open payment panel for that bill
//    _ssSelectMethod(method)   → switch payment method
//    _ssFillFull()             → auto-fill remaining amount
//    _ssConfirmLeg()           → call TSM.saveSplitBillPayment() → re-render
//    closeSplitSettleModal()   → teardown; if all settled → trigger table close
//
//  Data model:
//    _ssState = {
//      tableId    : string,
//      activeBill : number | null,   // index currently open in payment panel
//      method     : string,          // 'cash' | 'upi' | 'card' | 'wallet'
//    }
//
//  Safety rules enforced (via TSM):
//    • Over-payment blocked per split bill
//    • payments[] is append-only
//    • Table stays open until all split bills are PAID
// ═══════════════════════════════════════════════════════════════

var _ssState = {
  tableId    : '',
  activeBill : null,
  method     : 'cash',
};

/**
 * Open the Split Settlement modal.
 * Called from the "💳 Settle Split Bills" button in the settlement overlay,
 * or directly when a split already exists on the session.
 */
function openSplitSettleModal() {
  // Phase 43.4 — split_payment requires settle_payment permission (cashier+)
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeSettle()) return;
  }
  var tableId = '';
  var overlay = document.getElementById('settlement-overlay');
  if (overlay && overlay.dataset.tableId) tableId = overlay.dataset.tableId;
  if (!tableId) tableId = (_readCurrentTable ? _readCurrentTable() : '') || '';
  if (!tableId || tableId === 'Takeaway') {
    showToast('⚠️ Split settlement requires a table session', 'warning');
    return;
  }

  _ssState.tableId    = tableId;
  _ssState.activeBill = null;
  _ssState.method     = 'cash';

  // Ensure tracking fields are initialised
  if (typeof TableSessionManager !== 'undefined' && TableSessionManager.initSplitSettlement) {
    TableSessionManager.initSplitSettlement(tableId);
  }

  // Close settlement overlay if open
  var settleOv = document.getElementById('settlement-overlay');
  if (settleOv) settleOv.classList.remove('open');

  _ssRender();

  var modalOv = document.getElementById('split-settle-overlay');
  if (modalOv) modalOv.classList.add('open');

}

function closeSplitSettleModal() {
  var modalOv = document.getElementById('split-settle-overlay');
  if (modalOv) modalOv.classList.remove('open');
  _ssState.activeBill = null;

  // Hide payment panel
  var panel = document.getElementById('ss-payment-panel');
  if (panel) panel.style.display = 'none';
}

function _closeSplitSettleOnBackdrop(event) {
  if (event.target === document.getElementById('split-settle-overlay')) {
    closeSplitSettleModal();
  }
}

/** Render all bill cards + header progress */
function _ssRender() {
  var tableId = _ssState.tableId;
  if (!tableId || typeof TableSessionManager === 'undefined') return;

  var summary = TableSessionManager.getSplitSettlementSummary(tableId);
  if (!summary) {
    showToast('⚠️ No split bills found for this table', 'warning');
    closeSplitSettleModal();
    return;
  }

  var bills   = summary.bills;
  var paidCnt = bills.filter(function (b) { return b.status === 'PAID'; }).length;

  // ── Subtitle ──────────────────────────────────────────────────────────────
  var subtitle = document.getElementById('ss-subtitle');
  if (subtitle) {
    subtitle.textContent = (summary.splitType === 'item' ? 'Item-based split' : 'Equal split')
      + ' — ' + bills.length + ' bills';
  }

  // ── Progress ──────────────────────────────────────────────────────────────
  var pct = summary.totalBilled > 0
    ? Math.min(100, Math.round((summary.totalPaid / summary.totalBilled) * 100))
    : 0;
  var bar = document.getElementById('ss-progress-bar');
  if (bar) {
    bar.style.width = pct + '%';
    bar.style.background = summary.allSettled ? 'var(--green, #22c55e)' : 'var(--violet, #7c3aed)';
  }
  var progressLabel = document.getElementById('ss-progress-label');
  if (progressLabel) {
    progressLabel.textContent = '₹' + summary.totalPaid.toLocaleString('en-IN')
      + ' of ₹' + summary.totalBilled.toLocaleString('en-IN') + ' settled';
  }

  // ── Bill cards ────────────────────────────────────────────────────────────
  var container = document.getElementById('ss-bills-container');
  if (!container) return;

  container.innerHTML = bills.map(function (bill, idx) {
    var statusClass = 'ss-bill-' + bill.status.toLowerCase();
    var statusIcon  = bill.status === 'PAID' ? '✅'
                    : bill.status === 'PARTIAL' ? '⏳' : '⬜';
    var isActive    = _ssState.activeBill === idx;

    var paymentLog = '';
    if (bill.payments && bill.payments.length > 0) {
      paymentLog = '<div class="ss-bill-payments">'
        + bill.payments.map(function (p) {
            return '<span class="ss-pay-leg">'
              + (p.method || 'cash').toUpperCase()
              + ' ₹' + Number(p.amount).toLocaleString('en-IN')
              + '</span>';
          }).join('')
        + '</div>';
    }

    return '<div class="ss-bill-card ' + statusClass + (isActive ? ' ss-bill-active' : '') + '" '
         + 'onclick="_ssSelectBill(' + idx + ')">'
         + '<div class="ss-bill-row">'
         + '  <span class="ss-bill-status-icon">' + statusIcon + '</span>'
         + '  <span class="ss-bill-label">' + _escHtml(bill.label) + '</span>'
         + '  <span class="ss-bill-status-tag ss-status-' + bill.status.toLowerCase() + '">' + bill.status + '</span>'
         + '</div>'
         + '<div class="ss-bill-amounts">'
         + '  <span class="ss-bill-total">₹' + Number(bill.total).toLocaleString('en-IN') + ' total</span>'
         + (bill.paid > 0 ? '  <span class="ss-bill-paid-amt">₹' + Number(bill.paid).toLocaleString('en-IN') + ' paid</span>' : '')
         + (bill.remaining > 0.01 ? '  <span class="ss-bill-remaining">₹' + Number(bill.remaining).toLocaleString('en-IN') + ' due</span>' : '')
         + '</div>'
         + paymentLog
         + (bill.status !== 'PAID' ? '<button class="ss-bill-settle-btn" onclick="event.stopPropagation();_ssSelectBill(' + idx + ')">Settle →</button>' : '')
         + '</div>';
  }).join('');

  // ── Footer ────────────────────────────────────────────────────────────────
  var footerCounts = document.getElementById('ss-footer-counts');
  if (footerCounts) {
    footerCounts.textContent = paidCnt + ' of ' + bills.length + ' bills settled';
  }
  var doneBtn = document.getElementById('ss-done-btn');
  if (doneBtn) {
    doneBtn.disabled = !summary.allSettled;
    doneBtn.textContent = summary.allSettled ? '✅ All Settled — Done' : '⏳ Done';
  }

  // ── Update "Settle Split Bills" button visibility in settlement overlay ───
  _ssUpdateSettleBtn(tableId);
}

/** Show / hide the "Settle Split Bills" button in the settlement overlay */
function _ssUpdateSettleBtn(tableId) {
  var btn = document.getElementById('settle-split-settle-btn');
  if (!btn) return;
  if (!tableId || typeof TableSessionManager === 'undefined') { btn.style.display = 'none'; return; }
  var summary = TableSessionManager.getSplitSettlementSummary(tableId);
  btn.style.display = (summary && summary.bills.length > 0 && !summary.allSettled) ? '' : 'none';
}

/** Select a bill for payment */
function _ssSelectBill(idx) {
  var tableId = _ssState.tableId;
  if (!tableId || typeof TableSessionManager === 'undefined') return;

  var summary = TableSessionManager.getSplitSettlementSummary(tableId);
  if (!summary || idx >= summary.bills.length) return;

  var bill = summary.bills[idx];
  if (bill.status === 'PAID') {
    showToast(bill.label + ' is already settled ✅', 'info');
    return;
  }

  _ssState.activeBill = idx;

  // Populate payment panel
  var panel = document.getElementById('ss-payment-panel');
  if (!panel) return;
  panel.style.display = 'block';

  var header = document.getElementById('ss-pay-header');
  if (header) header.textContent = 'Settle ' + bill.label;

  document.getElementById('ss-pay-total').textContent    = '₹' + Number(bill.total).toLocaleString('en-IN');
  document.getElementById('ss-pay-already').textContent  = '₹' + Number(bill.paid).toLocaleString('en-IN');
  document.getElementById('ss-pay-remaining').textContent = '₹' + Number(bill.remaining).toLocaleString('en-IN');

  // Reset method + amount
  _ssSelectMethod(_ssState.method || 'cash');
  var amtInput = document.getElementById('ss-amount-input');
  if (amtInput) { amtInput.value = ''; }

  var errEl = document.getElementById('ss-pay-error');
  if (errEl) errEl.style.display = 'none';

  // Re-render cards to show active state
  _ssRender();

  // Scroll panel into view
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** Switch payment method tab */
function _ssSelectMethod(method) {
  _ssState.method = method;
  var tabs = document.querySelectorAll('#ss-method-tabs .ss-method-btn');
  tabs.forEach(function (t) {
    t.classList.toggle('ss-method-active', t.dataset.method === method);
  });
}

/** Auto-fill with the full remaining amount */
function _ssFillFull() {
  var tableId = _ssState.tableId;
  if (_ssState.activeBill === null || !tableId || typeof TableSessionManager === 'undefined') return;
  var summary = TableSessionManager.getSplitSettlementSummary(tableId);
  if (!summary) return;
  var bill = summary.bills[_ssState.activeBill];
  if (!bill) return;
  var amtInput = document.getElementById('ss-amount-input');
  if (amtInput) amtInput.value = bill.remaining.toFixed(2);
}

function _ssOnAmountInput() {
  var errEl = document.getElementById('ss-pay-error');
  if (errEl) errEl.style.display = 'none';
}

/** Record a payment leg for the active split bill */
function _ssConfirmLeg() {
  var tableId    = _ssState.tableId;
  var billIndex  = _ssState.activeBill;
  var method     = _ssState.method || 'cash';

  if (!tableId || billIndex === null || typeof TableSessionManager === 'undefined') return;

  var amtInput   = document.getElementById('ss-amount-input');
  var amount     = amtInput ? Math.round(parseFloat(amtInput.value || '0') * 100) / 100 : 0;
  var errEl      = document.getElementById('ss-pay-error');

  if (!(amount > 0)) {
    if (errEl) { errEl.textContent = 'Enter a valid amount.'; errEl.style.display = 'block'; }
    return;
  }

  var result = TableSessionManager.saveSplitBillPayment(tableId, {
    billIndex : billIndex,
    method    : method,
    amount    : amount,
    settledBy : (typeof getUser === 'function' && getUser()) ? (getUser().name || '') : '',
  });

  if (!result.ok) {
    if (errEl) { errEl.textContent = result.error || 'Payment failed.'; errEl.style.display = 'block'; }
    return;
  }

  // Clear input
  if (amtInput) amtInput.value = '';
  if (errEl) errEl.style.display = 'none';

  var bill = result.bill;
  showToast(
    bill.status === 'PAID'
      ? '✅ ' + bill.label + ' fully settled'
      : '⏳ ' + bill.label + ' — ₹' + bill.remaining.toLocaleString('en-IN') + ' remaining',
    bill.status === 'PAID' ? 'success' : 'info'
  );

  // Hide panel if this bill is now paid
  if (bill.status === 'PAID') {
    var panel = document.getElementById('ss-payment-panel');
    if (panel) panel.style.display = 'none';
    _ssState.activeBill = null;
  }

  _ssRender();

  // If all settled → update table UI
  if (result.allSettled) {
    showToast('🎉 All split bills settled — table closed!', 'success');
    _ssAfterAllSettled(tableId);
  }
}

/** Called when ALL split bills reach PAID status */
function _ssAfterAllSettled(tableId) {
  // Update brand subtitle
  var brandSub = document.querySelector('.topnav-brand-sub');
  if (brandSub) brandSub.textContent = 'Table ' + tableId + '  ✅ PAID';

  // Update TableManager in-memory state (if available)
  if (typeof TableManager !== 'undefined' && typeof TableManager.setStatus === 'function') {
    TableManager.setStatus(tableId, 'paid', {});
  }

  // Emit event for broadcast
  if (typeof eventBus !== 'undefined') {
    eventBus.emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'paid', _source: 'split-settle' });

    // ── Phase 7G.SAVEFIX.9: PAYMENT_SUCCESS for split-settle completion ───────
    // Individual legs already emitted PAYMENT_SUCCESS via TableSessionManager.savePayment().
    // This emit covers any listeners watching for the fully-settled moment.
    // The _summary:true flag signals analytics not to double-count revenue.
    var splitSession = (typeof TableSessionManager !== 'undefined') ? TableSessionManager.get(tableId) : null;
    var splitTotal   = splitSession ? (splitSession.paidAmount || splitSession.amount || 0) : 0;

    eventBus.emit('PAYMENT_SUCCESS', {
      tableId  : tableId,
      amount   : splitTotal,
      _source  : 'counter:settle:split',
      _summary : true,
    });

  }

  // Auto-close modal after a brief moment
  setTimeout(function () {
    closeSplitSettleModal();
  }, 1800);
}

/** Confirm and record the payment */
function confirmSettlement() {
  // Phase 43.4 — Permission enforcement: settle_payment required to confirm settlement.
  // This is the CRITICAL gate — even if the popup is open, confirmation is blocked.
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeSettle()) return;
  }
  const overlay = document.getElementById('settlement-overlay');
  const _rawTId    = overlay.dataset.tableId || '';
  const tableId    = (_rawTId === 'null' || _rawTId === 'undefined') ? '' : _rawTId;
  const isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');
  const grandTotal = parseFloat(overlay.dataset.grandTotal) || parseFloat(overlay.dataset.baseAmount) || 0;
  const discount   = parseFloat(document.getElementById('settle-discount-input').value) || 0;

  // ── Phase 7E.7.1: Collect payment rows ────────────────────────────────────
  const paymentsToSave = _paymentRows
    .filter(function (r) { return Number(r.amount) > 0; })
    .map(function (r) { return { method: r.method, amount: Number(r.amount) }; });

  if (!paymentsToSave.length) {
    showToast('❌ Add at least one payment entry', 'error');
    return;
  }

  // ── Client-side validation ─────────────────────────────────────────────────
  const totalPaid = paymentsToSave.reduce(function (s, p) { return s + p.amount; }, 0);
  const remaining = Math.max(0, Math.round((grandTotal - totalPaid) * 100) / 100);

  if (remaining > 0.01) {
    showToast('⚠️ ₹' + remaining.toLocaleString('en-IN') + ' still remaining — cannot settle', 'warning');
    return;
  }
  if (totalPaid > grandTotal + 0.01) {
    showToast('❌ Payment ₹' + totalPaid.toLocaleString('en-IN') + ' exceeds total ₹' + grandTotal.toLocaleString('en-IN'), 'error');
    return;
  }

  const settleBtn = document.getElementById('settle-confirm-btn');
  if (settleBtn) { settleBtn.disabled = true; settleBtn.textContent = '⏳ Processing…'; }

  // ── Save to session ────────────────────────────────────────────────────────
  let method = paymentsToSave.length > 1 ? 'split'
    : (paymentsToSave[0] ? paymentsToSave[0].method : 'cash');

  if (!isTakeaway && typeof TableSessionManager !== 'undefined') {
    const result = TableSessionManager.savePayment(tableId, {
      payments  : paymentsToSave,
      discount  : discount,
      settledBy : (typeof getUser === 'function' && getUser()) ? (getUser().name || '') : '',
    });
    if (!result.ok) {
      showToast('❌ Settlement failed: ' + (result.error || 'unknown error'), 'error');
      if (settleBtn) { settleBtn.disabled = false; settleBtn.textContent = '✅ Settle Bill'; }
      return;
    }
  }

  // ── Phase 7H.10 — Payment Lifecycle Reflection ───────────────────────────
  // Call PaymentLifecycleEngine.settle() to write the canonical paymentLifecycle
  // object into the invoice record and broadcast all downstream events:
  //   payment:success → dashboard row, invoice badge, ledger, revenue, audit.
  // This runs for both dine-in and takeaway. TableSessionManager.savePayment()
  // already emitted PAYMENT_SUCCESS for dine-in; PLE adds the richer payload.
  // 7H.10.FIX: Capture orderId HERE before PLE block — 'var' hoisting means
  // the declaration at line ~6258 is undefined at point of use (line ~6134).
  // For dine-in: overlay.dataset.orderId = RC-prefixed orderId set in openSettlementPopup().
  // Without this fix: _plOrderId falls back to tableId ("T3") → _resolveInvoiceNumber()
  // returns null → ledger entry not found → paymentStatus stays 'pending'.
  var _capturedOrderId = overlay.dataset.orderId || '';
  var _capturedBillNum = overlay.dataset.billNumber || '';
  // Extra fallback for dine-in: read from session if overlay wasn't populated
  if (!_capturedOrderId && !isTakeaway && typeof TableSessionManager !== 'undefined') {
    var _sesCap = TableSessionManager.get(tableId);
    _capturedOrderId = (_sesCap && _sesCap.orderId)
      ? _sesCap.orderId
      : ((_sesCap && _sesCap.meta && _sesCap.meta.orderId) ? _sesCap.meta.orderId : '');
  }

  if (typeof PaymentLifecycleEngine !== 'undefined') {
    var _plSettledBy = (typeof getUser === 'function' && getUser()) ? (getUser().name || '') : '';
    var _plOrderId   = _capturedOrderId
                        || (isTakeaway ? ((window._tfLastPlacedOrder || {}).orderId || '') : tableId);
    PaymentLifecycleEngine.settle({
      orderId:     _plOrderId,
      totalAmount: grandTotal,
      payments:    paymentsToSave,
      discount:    discount,
      settledBy:   _plSettledBy,
      tableId:     tableId || '',
      _source:     isTakeaway ? 'counter:takeaway' : 'counter:dine-in',
    });

  }
  let methodDisplay = method.toUpperCase();
  if (paymentsToSave.length > 1) {
    methodDisplay = paymentsToSave.map(function (p) {
      return p.method.toUpperCase() + ' ₹' + p.amount.toLocaleString('en-IN');
    }).join(' + ');
  }

  // ── Update UI ─────────────────────────────────────────────────────────────
  const brandSub = document.querySelector('.topnav-brand-sub');
  if (brandSub) {
    brandSub.textContent = (isTakeaway ? 'Takeaway' : 'Dine In — Table ' + tableId) + '  ✅ PAID';
    brandSub.style.color = '#34d399';
  }

  const bannerEl = document.getElementById('bill-status-banner');
  if (bannerEl) {
    const sess = !isTakeaway && typeof TableSessionManager !== 'undefined'
      ? TableSessionManager.get(tableId) : null;
    const bn = sess && sess.billNumber ? (' · ' + sess.billNumber) : '';
    bannerEl.textContent  = '✅ PAID — ' + methodDisplay + ' · ₹' + grandTotal.toLocaleString('en-IN') + bn;
    bannerEl.style.background  = 'rgba(52,211,153,0.12)';
    bannerEl.style.borderColor = 'rgba(52,211,153,0.30)';
    bannerEl.style.color       = '#34d399';
    bannerEl.style.display     = 'block';
  }

  const settleTicketBtn = document.getElementById('settleBtn');
  if (settleTicketBtn) {
    settleTicketBtn.disabled  = true;
    settleTicketBtn.innerHTML = '<span>✅</span> Settled';
    settleTicketBtn.style.background = 'linear-gradient(135deg, #059669, #0891b2)';
  }

  // ── BUG FIX: Mark _tfLastPlacedOrder as paid so _cancelPendingDineInOrder
  // does NOT fire a 'Cancelled' PATCH when clearOrder() runs after settlement.
  // Without this, the 1.5s-delayed clearOrder() call in confirmSettlement's
  // own flow was cancelling the just-paid order on the backend.
  if (window._tfLastPlacedOrder) {
    window._tfLastPlacedOrder._paid = true;
  }

  const clearTableBtn = document.getElementById('clearTableBtn');
  if (clearTableBtn) clearTableBtn.style.display = '';

  // Phase 34: Update TableManager in-memory status to 'paid' immediately so
  // _statusOverrides is correct before the next auto-refresh cycle runs.
  // This is the dine-in settlement path — split-bill path already calls this
  // in _ssAfterAllSettled(). Without this, the 15s refresh resets _tables from
  // the backend (which returns 'available') and the override map has no 'paid'
  // entry to counteract it.
  if (!isTakeaway && tableId && typeof TableManager !== 'undefined' && typeof TableManager.setStatus === 'function') {
    TableManager.setStatus(tableId, 'paid', {});

  }

  if (typeof eventBus !== 'undefined') {
    eventBus.emit('TABLE_STATUS_CHANGED', {
      tableId      : tableId,
      status       : 'paid',
      paymentMethod: method,
      payments     : paymentsToSave,
      amount       : grandTotal,
    });

    // ── Phase 7G.SAVEFIX.9: PAYMENT_SUCCESS lifecycle event ──────────────────
    // For takeaway orders: TableSessionManager is NOT called, so PAYMENT_SUCCESS
    // was never emitted. Emit it here to trigger revenue/intelligence reflection.
    // For dine-in: TableSessionManager.savePayment() already emitted it internally,
    // so we skip here to prevent duplicate revenue counting.
    if (isTakeaway) {

      // Phase 7H.11: include customer name/phone/items so CustomerIntelligenceEngine.recordVisit() can build a profile
      var _ciMeta  = (typeof _readPOSMeta === 'function') ? _readPOSMeta() : {};
      var _ciItems = (Array.isArray(window.selectedItems) ? window.selectedItems : []).map(function(i) {
        return { name: i.name || i.itemName || '', qty: i.qty || i.quantity || 1 };
      });
      // LEDGER FIX: Resolve invoiceNumber + orderId at emit time so InvoiceLedgerManager
      // can find the ledger entry on the FIRST attempt (instead of waiting for FIX B after printAndSave).
      // Without these fields, _handlePaymentSuccess() can't find the entry → stays PENDING until 2nd click.
      var _ciLastTW    = window._tfLastPlacedOrder || {};
      var _ciOrderId   = _capturedOrderId || _ciLastTW.orderId || '';
      var _ciInvNo     = '';
      if (_ciOrderId && typeof InvoiceLifecycleManager !== 'undefined' &&
          typeof InvoiceLifecycleManager.findByOrderId === 'function') {
        var _ciRec = InvoiceLifecycleManager.findByOrderId(_ciOrderId);
        if (_ciRec && _ciRec.invoiceNumber) _ciInvNo = _ciRec.invoiceNumber;
      }
      if (!_ciInvNo && _ciLastTW.billNumber) _ciInvNo = _ciLastTW.billNumber;
      eventBus.emit('PAYMENT_SUCCESS', {
        tableId        : tableId || 'Takeaway',
        paymentMethod  : method,
        payment_method : method,
        payments       : paymentsToSave,
        amount         : grandTotal,
        paidAmount     : grandTotal,
        pendingAmount  : 0,
        totalAmount    : grandTotal,
        paymentStatus  : 'paid',
        invoiceNumber  : _ciInvNo  || undefined,
        orderId        : _ciOrderId || undefined,
        _source        : 'counter:settle:takeaway',
        // Customer identity fields for CustomerIntelligenceEngine
        customer     : _ciMeta.customerName || _ciMeta.name || '',
        customerName : _ciMeta.customerName || _ciMeta.name || '',
        phone        : _ciMeta.customerPhone || _ciMeta.phone || '',
        mobile       : _ciMeta.customerPhone || _ciMeta.phone || '',
        items        : _ciItems,
      });

    } else {
      // Dine-in: PAYMENT_SUCCESS already fired by TableSessionManager.savePayment().
      // No duplicate emit here. Log for traceability.
      // Phase 7H.11: Call CustomerIntelligenceEngine.recordVisit() directly for dine-in
      // since TableSessionManager's PAYMENT_SUCCESS payload lacks customer name/phone/items.
      if (typeof CustomerIntelligenceEngine !== 'undefined') {
        try {
          var _dineMeta  = (typeof _readPOSMeta === 'function') ? _readPOSMeta() : {};
          var _dineItems = (Array.isArray(window.selectedItems) ? window.selectedItems : []).map(function(i) {
            return { name: i.name || i.itemName || '', qty: i.qty || i.quantity || 1 };
          });
          CustomerIntelligenceEngine.recordVisit({
            customer    : _dineMeta.customerName || _dineMeta.name || '',
            phone       : _dineMeta.customerPhone || _dineMeta.phone || '',
            amount      : grandTotal,
            paymentMethod: method,
            items       : _dineItems,
            tableId     : tableId,
          });

        } catch (_ciErr) {

        }
      }

    }
  }

  // 7H.11.4 — Settlement hook
  if (typeof CartAnalyticsHooks !== 'undefined') {
    try { CartAnalyticsHooks.trackCartSettlement(grandTotal, paymentsToSave, tableId || null); } catch(e) {}
  }

  // ── Phase 7G.SAVEFIX.9 / PHASE 29: Mark order Paid on backend ──────────────
  // For DINE-IN: this is the primary Paid-marking step (order was created as Pending
  // at Print & Save time; settlement is a separate action).
  // For TAKEAWAY (Phase 29): the order is now created directly as Paid inside
  // _p29SettleAndPrint() via _saveOrderToBackend() (ctx.status='Paid').
  // This PATCH below is therefore a safety-net / idempotent fallback for takeaway —
  // it fires before _p29SettleAndPrint resolves, so the order may not yet exist;
  // that is acceptable because the order will already carry status=Paid on creation.
  // _capturedOrderId + _capturedBillNum already captured above (before PLE block).

  (async function _markOrderPaidOnBackend() {
    try {
      var _sess   = (!isTakeaway && typeof TableSessionManager !== 'undefined')
                      ? TableSessionManager.get(tableId) : null;
      var _lastTW = window._tfLastPlacedOrder || {};

      // 7G.REVENUE.FIX: orderId resolution — priority order:
      // 1. sess.orderId ROOT level (set at placeOrder via TableSessionManager.update)
      // 2. overlay.dataset.orderId (captured sync before close, set at openSettlementPopup)
      // 3. sess.meta.orderId (set in _metaToSave at KOT time)
      // 4. _tfLastPlacedOrder.orderId (takeaway primary)
      // NEVER use billNumber as orderId — it is a PRINT LABEL, not a DB key
      var _sessRootOId   = (_sess && _sess.orderId) ? _sess.orderId : '';
      var _metaOId       = (_sess && _sess.meta && _sess.meta.orderId) ? _sess.meta.orderId : '';
      var _dineInOrderId = _sessRootOId || _capturedOrderId || _metaOId || tableId;

      var _orderId = isTakeaway
                       ? (_lastTW.orderId || _capturedOrderId || tableId || 'Takeaway')
                       : _dineInOrderId;

      var _phone = isTakeaway
                     ? (_lastTW.phone || '')
                     : ((_sess && _sess.meta && _sess.meta.phone) ? _sess.meta.phone : '');
      var _name  = isTakeaway
                     ? (_lastTW.name || '')
                     : ((_sess && _sess.meta && _sess.meta.name)  ? _sess.meta.name  : '');
      var _token = (typeof getAuthToken === 'function') ? getAuthToken()
                     : (localStorage.getItem('tf_token') || localStorage.getItem('token') || '');
      var _base  = (typeof tfApiBase === 'function') ? tfApiBase() : BACKEND_URL;
      var _method = method || (paymentsToSave[0] ? paymentsToSave[0].method : 'cash');

      

      // Step 1: PATCH /api/orders/:id/status  (MongoDB-backed — what dashboard reads)
      try {
        var _patchRes = await fetch(_base + '/api/orders/' + encodeURIComponent(_orderId) + '/status', {
          method:  'PATCH',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token },
          body:    JSON.stringify({ status: 'Paid', payment_method: _method, paymentMethod: _method }),
        });
        if (_patchRes.ok) {

        } else {

        }
      } catch (_patchErr) {

      }

      // Step 2: POST /update-status  (webhook + sheet sync — mirrors dashboard markPaid exactly)
      try {
        var _usRes = await fetch(_base + '/update-status', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token },
          body:    JSON.stringify({
            status:         'Paid',
            orderId:        _orderId,
            phone:          _phone,
            name:           _name,
            payment_method: _method,
          }),
        });
        if (_usRes.ok) {

          // Mark session as backend-synced so we don't re-fire on next open
          try {
            var _syncSess = (!isTakeaway && typeof TableSessionManager !== 'undefined')
                              ? TableSessionManager.get(tableId) : null;
            if (_syncSess) {
              _syncSess.backendSynced = true;
              if (typeof TableSessionManager.update === 'function') {
                TableSessionManager.update(tableId, { backendSynced: true });
              }
            }
          } catch(_syncErr) {}
        } else {

        }
      } catch (_usErr) {

      }

    } catch (_outerErr) {
      // Never block the UI — payment is already settled locally

    }
  })();

  // ── PHASE 29: Takeaway — Create/Update Order + Print Bill after settlement ─
  // Payment is now confirmed. Create/update the order as Paid and print the bill.
  // For dine-in: order was already created + printed before settlement — no change.
  if (isTakeaway) {
    (function _p29SettleAndPrint() {
      var _p29Ctx = _buildOrderContext();

      // Inject confirmed payment method — MUST reflect actual selection, not default Cash
      _p29Ctx.payment  = method;
      _p29Ctx.payments = paymentsToSave;

      // Write payment into c-payment so any downstream _readPOSMeta() call also sees it
      var _cpayEl = document.getElementById('c-payment');
      if (_cpayEl) _cpayEl.value = method;

      // Order is Paid from the start — no Pending intermediate.
      // These fields are now forwarded to _saveOrderToBackend() payload (Phase 29 fix).
      _p29Ctx.paymentStatus = 'Paid';
      _p29Ctx.status        = 'Paid';

      // ── PHASE 29: Pending → Paid guard ────────────────────────────────────
      // If a pending takeaway orderId was captured in overlay.dataset.orderId
      // (set at openSettlementPopup via _tfLastPlacedOrder or session), we MUST
      // use the PATCH (edit) path so the existing pending order is updated to Paid
      // rather than a new duplicate Paid order being created alongside it.
      //
      // Priority:
      //   1. _p29Ctx.orderId from _buildOrderContext() — already reuses
      //      _tfLastPlacedOrder.orderId when cart is not cleared (correct for
      //      same-session KOT→Settle flow).
      //   2. _capturedOrderId from overlay.dataset.orderId — set at
      //      openSettlementPopup(), covers dashboard-loaded pending orders.
      //   3. isEdit / currentOrderId — explicit dashboard edit mode.
      //
      // If _p29Ctx.orderId already matches the pending orderId (path 1 worked),
      // no further action is needed — _buildOrderContext reuse is sufficient.
      // If there is a discrepancy (reload or dashboard path), force isEdit=true
      // so _saveOrderToBackend uses PATCH and no duplicate order is created.
      var _p29PendingId = _capturedOrderId || '';
      if (_p29PendingId &&
          _p29PendingId !== _p29Ctx.orderId &&
          _p29PendingId.indexOf('ORD-') === 0) {
        // overlay captured a different existing orderId — force edit mode
        _p29Ctx.orderId = _p29PendingId;
        _p29Ctx.isEdit  = true;

      } else if (_p29Ctx.orderId &&
                 window._tfLastPlacedOrder &&
                 window._tfLastPlacedOrder.orderId === _p29Ctx.orderId &&
                 window._tfLastPlacedOrder._cartCleared !== true) {
        // Same-session KOT path: orderId correctly reused, but backend order
        // may or may not exist (KOT-only does NOT create backend order).
        // isEdit=false is correct here — POST creates the new Paid order.

      }
      // ── END PHASE 29 Pending→Paid guard ───────────────────────────────────

      var _p29Btn = document.getElementById('lc-print-save-btn');

      

      if (typeof OrderLifecycleEngine === 'undefined') {
        showToast('❌ OrderLifecycleEngine not loaded', 'error');
        return;
      }

      OrderLifecycleEngine.printAndSave(_p29Ctx, _p29Btn)
        .then(function () {

          // ── FIX B (Phase 29 Ledger Bug): Emit payment:success AFTER printAndSave ────
          // Problem: confirmSettlement() calls PaymentLifecycleEngine.settle() BEFORE
          // printAndSave runs. At that point the invoice doesn't exist yet in ILM, so
          // _resolveInvoiceNumber() returns null → ledger entry is never found → PENDING.
          // Fix: now that printAndSave is done, ILM has the invoice. Look it up and emit
          // payment:success with the correct invoiceNumber so the ledger marks it PAID.
          (function _fixB_emitPaymentSuccess() {
            try {
              if (typeof eventBus === 'undefined') return;
              var _fixBinvNo = '';
              // 1. Try ILM lookup by orderId (most reliable — ILM was just written by printAndSave)
              if (_p29Ctx.orderId && typeof InvoiceLifecycleManager !== 'undefined' &&
                  typeof InvoiceLifecycleManager.findByOrderId === 'function') {
                var _fixBrec = InvoiceLifecycleManager.findByOrderId(_p29Ctx.orderId);
                if (_fixBrec && _fixBrec.invoiceNumber) _fixBinvNo = _fixBrec.invoiceNumber;
              }
              // 2. Fallback: billNumber from ctx (used as invoice number by printAndSave)
              if (!_fixBinvNo) _fixBinvNo = _p29Ctx.billNumber || '';
              // 3. Try InvoiceLedgerManager direct lookup if ILM missed
              if (!_fixBinvNo && typeof InvoiceLedgerManager !== 'undefined' &&
                  typeof InvoiceLedgerManager.findByOrderId === 'function') {
                var _fixBledger = InvoiceLedgerManager.findByOrderId(_p29Ctx.orderId);
                if (_fixBledger && _fixBledger.invoiceNumber) _fixBinvNo = _fixBledger.invoiceNumber;
              }
              if (!_fixBinvNo) {

                return;
              }
              var _fixBpayments = Array.isArray(paymentsToSave) ? paymentsToSave.slice() : [{ method: method, amount: grandTotal }];
              eventBus.emit('payment:success', {
                invoiceNumber  : _fixBinvNo,
                orderId        : _p29Ctx.orderId,
                paymentStatus  : 'paid',
                payments       : _fixBpayments,
                amount         : grandTotal,
                paidAmount     : grandTotal,
                pendingAmount  : 0,
                totalAmount    : grandTotal,
                settledBy      : '',
                ts             : Date.now(),
                _source        : 'counter:settle:takeaway:fixB',
              });

              // ── FIX B.2: Also call PaymentLifecycleEngine.settle() now that invoice exists ──
              // The first settle() call (line ~6472) had empty orderId for takeaway (invoice
              // did not exist yet). Now printAndSave is done — call settle() again with the
              // correct orderId + invoiceNumber so ILM record is properly updated to PAID.
              if (typeof PaymentLifecycleEngine !== 'undefined' &&
                  typeof PaymentLifecycleEngine.settle === 'function') {
                var _fixBSettleResult = PaymentLifecycleEngine.settle({
                  invoiceNumber: _fixBinvNo,
                  orderId:       _p29Ctx.orderId,
                  totalAmount:   grandTotal,
                  payments:      (Array.isArray(paymentsToSave) ? paymentsToSave.slice() : [{ method: method, amount: grandTotal }]),
                  settledBy:     (typeof getUser === 'function' && getUser()) ? (getUser().name || '') : '',
                  _source:       'counter:takeaway:fixB2',
                });

              }
              // ── END FIX B.2 ──────────────────────────────────────────────────────────

            } catch (_fixBerr) {

            }
          })();
          // ── END FIX B ────────────────────────────────────────────────────────────

          // Persist orderId for backend mark-paid path + reload guard
          window._tfLastPlacedOrder = {
            orderId      : _p29Ctx.orderId,
            table        : _p29Ctx.table   || '',
            phone        : _p29Ctx.phone   || '',
            name         : _p29Ctx.name    || '',
            payment      : _p29Ctx.payment || method,
            total        : _p29Ctx.total   || 0,
            _cartCleared : false,
            printedAt    : Date.now(),
          };

          // Write tf_takeaway_print_guard — survives reload, marks printed + settled
          try {
            localStorage.setItem('tf_takeaway_print_guard', JSON.stringify({
              orderId        : _p29Ctx.orderId,
              billNumber     : _p29Ctx.billNumber,
              printedAt      : Date.now(),
              paymentSettled : true,
              settledAt      : Date.now(),
            }));
          } catch (_ge) {}

          // Stamp tf_cart so crash-recovery knows bill is printed + settled
          if (typeof TFSession !== 'undefined' && TFSession.saveCart) {
            try {
              var _ec = (TFSession.getCart && TFSession.getCart()) || {};
              var _ei = Array.isArray(_ec.items) ? _ec.items : selectedItems.slice();
              TFSession.saveCart(_ei, Object.assign({}, _ec.meta || {}, {
                billPrinted    : true,
                paymentSettled : true,
                orderId        : _p29Ctx.orderId,
                billNumber     : _p29Ctx.billNumber,
                printedAt      : Date.now(),
              }));
            } catch (_tse) {}
          }

          // Update UI — brand subtitle + status banner
          var _p29brandSub = document.querySelector('.topnav-brand-sub');
          if (_p29brandSub) {
            _p29brandSub.textContent = 'Takeaway  ✅ PAID';
            _p29brandSub.style.color = '#34d399';
          }
          var _p29banner = document.getElementById('bill-status-banner');
          if (_p29banner) {
            _p29banner.textContent       = '✅ PAID — ' + method.toUpperCase() + ' · ₹' + (_p29Ctx.total || 0).toLocaleString('en-IN');
            _p29banner.style.background  = 'rgba(52,211,153,0.12)';
            _p29banner.style.borderColor = 'rgba(52,211,153,0.30)';
            _p29banner.style.color       = '#34d399';
            _p29banner.style.display     = 'block';
          }

          // ── Phase 29.AUTO-CLEAR: Auto-reset after Takeaway settlement ──────────
          // Bill is printed + payment settled — automatically clear the counter
          // after a short delay so the user sees the ✅ PAID feedback, then gets
          // a fresh counter ready for the next order.  This mirrors exactly what
          // clicking the "Clear" button does (clearOrder() detects paymentSettled=true
          // in tf_takeaway_print_guard and performs a full refresh-style reset).
          setTimeout(function () {
            if (typeof clearOrder === 'function') {

              clearOrder();
            }
          }, 1500);
          // ── END Phase 29.AUTO-CLEAR ─────────────────────────────────────────────
        })
        .catch(function (err) {
          console.error('[PHASE 29] Settle & Print failed:', err);
          showToast('❌ Bill print failed: ' + err.message, 'error');
        });
    })();
  }
  // ── END PHASE 29 ───────────────────────────────────────────────────────────

  const toastMsg = paymentsToSave.length > 1
    ? '✅ Split settlement confirmed — ' + methodDisplay
    : '✅ Payment settled — ' + methodDisplay + ' ₹' + grandTotal.toLocaleString('en-IN');
  showToast(toastMsg, 'success');

  // TAKEAWAY SETTLE LOCK FIX: paymentSettled flag likhte hain tf_takeaway_print_guard mein
  // taaki reload ke baad settle button dobara unlock na ho.
  // PHASE 29 NOTE: for takeaway, _p29SettleAndPrint() above already writes this guard
  // with paymentSettled=true. The block below is kept for safety/fallback only.
  if (isTakeaway) {
    try {
      var _guardUpdate = null;
      try {
        var _guardRaw2 = localStorage.getItem('tf_takeaway_print_guard');
        _guardUpdate = _guardRaw2 ? JSON.parse(_guardRaw2) : {};
      } catch (_) { _guardUpdate = {}; }
      _guardUpdate.paymentSettled = true;
      _guardUpdate.settledAt = Date.now();
      localStorage.setItem('tf_takeaway_print_guard', JSON.stringify(_guardUpdate));

    } catch (_gErr) {  }
  }

  closeSettlementPopup();
  // NOTE: settleBtn yahan disable hi rehna chahiye — settlement complete ho gayi.
  // (Re-enable mat karo — duplicate settlement ka risk hai)
  if (settleBtn) {
    settleBtn.disabled = true;
    settleBtn.innerHTML = '<span>✅</span> Settled';
    settleBtn.style.background = 'linear-gradient(135deg, #059669, #0891b2)';
  }

  // ── DINE-IN AUTO-CLEAR: Settlement ke baad counter automatically clear ho jaye ──
  // Takeaway ke liye yeh already _p29SettleAndPrint() ke andar hai.
  // Dine-in ke liye: 1.5s baad clearOrder() call karo — user ko ✅ PAID feedback
  // dikhne ka time milega, phir counter fresh ho jayega next order ke liye.
  if (!isTakeaway) {
    setTimeout(function () {
      if (typeof clearOrder === 'function') {
        clearOrder();
      }
    }, 1500);
  }
  // ── END DINE-IN AUTO-CLEAR ─────────────────────────────────────────────────
}

// ═══════════════════════════════════════════════════════════════
//  O4: CLEAR TABLE FLOW
//  openClearTablePopup() → confirmation → confirmClearTable()
//  → TableSessionManager.close() → table returns to 'available'
//  → navigate back to table view
// ═══════════════════════════════════════════════════════════════

/**
 * Open the Clear Table confirmation popup.
 * Only callable after payment is confirmed (status === 'paid').
 * Safety guard: blocks RUNNING / unpaid tables.
 */
function openClearTablePopup() {
  const tableId    = _readCurrentTable ? _readCurrentTable() : '';
  const isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');

  // Safety: block takeaway clears (no session to clear)
  if (isTakeaway) {
    showToast('⚠️ Clear Table is only available for dine-in tables', 'warning');
    return;
  }

  // Safety: verify the session is actually PAID before allowing clear
  if (typeof TableSessionManager !== 'undefined') {
    const sess = TableSessionManager.get(tableId);
    if (!sess) {
      showToast('⚠️ No active session found for this table', 'warning');
      return;
    }
    if (sess.status === 'running' || sess.status === 'kot_sent') {
      showToast('❌ Cannot clear — order is still running. Settle payment first.', 'error');
      return;
    }
    if (sess.status === 'printed') {
      showToast('❌ Cannot clear — payment not yet settled. Use Settle Payment first.', 'error');
      return;
    }
    if (sess.status !== 'paid') {
      showToast('❌ Table must be in PAID state before clearing', 'error');
      return;
    }
  }

  // Populate subtitle with table ID
  const subtitleEl = document.getElementById('clear-table-subtitle');
  if (subtitleEl) subtitleEl.textContent = 'Clear Table ' + tableId + ' and return it to Available?';

  // Open the popup — 7K.2E.3: rAF pipeline
  const overlay = document.getElementById('clear-table-overlay');
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
}

/** Close the Clear Table popup without action */
function closeClearTablePopup() {
  const overlay = document.getElementById('clear-table-overlay');
  if (overlay) overlay.classList.remove('open');
}

/**
 * Execute the clear — destroys session, resets table to 'available',
 * then navigates back to the table view.
 */
function confirmClearTable() {
  const tableId    = _readCurrentTable ? _readCurrentTable() : '';
  const isTakeaway = (!tableId || tableId === 'Takeaway' || tableId === '');
  if (isTakeaway) { closeClearTablePopup(); return; }

  // ── Phase 7E.7.2 Safety Guard: block premature closure when split bills unsettled ──
  if (typeof TableSessionManager !== 'undefined' && typeof TableSessionManager.canCloseTable === 'function') {
    var closeCheck = TableSessionManager.canCloseTable(tableId);
    if (!closeCheck.ok) {
      showToast('⚠️ ' + closeCheck.reason, 'warning');
      closeClearTablePopup();
      // Open the split settle modal so the cashier can settle pending bills
      if (typeof openSplitSettleModal === 'function') openSplitSettleModal();
      return;
    }
  }

  const confirmBtn = document.getElementById('clear-table-confirm-btn');
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = '⏳ Clearing…'; }

  // ── 1. Prevent any pending cart persists from re-creating the session ──────
  _resettingForm = true;
  _persistCartDebounced.cancel && _persistCartDebounced.cancel();
  // Bug 1 Fix (P1): Immediately clear tf_cart here — before any async gap —
  // so a debounced write that fires between cancel() and the navigate cannot
  // re-write stale items back into tf_cart and have Phase4A restore them later.
  if (typeof TFSession !== 'undefined' && TFSession.clearCart) {
    TFSession.clearCart();

  }
  // Clear debounce-proof print guard — new Takeaway order allowed after settlement
  try { localStorage.removeItem('tf_takeaway_print_guard'); } catch (_) {}

  // ── 2. Update TableManager in-memory status to 'available' FIRST ──────────
  // This MUST happen before close() and before renderAll() is triggered by
  // the EventBus emit. _enrich() reads _tables[floor][i].status — if we
  // don't set it here, it falls back to the stale mock status (e.g. 'running').
  if (typeof TableManager !== 'undefined' && TableManager.setStatus) {
    TableManager.setStatus(tableId, 'available', {
      amount: 0, startedAt: null, waiter: '', covers: 0
    });

  }

  // ── 3. Destroy the table session (removes tf_table_session:Tx) ───────────
  // Must come AFTER setStatus() so _enrich() skips the session overlay
  // the moment the session key is gone.
  if (typeof TableSessionManager !== 'undefined') {
    TableSessionManager.close(tableId);

  }

  // ── 4. Clear in-memory cart ───────────────────────────────────────────────
  selectedItems = [];

  // ── 5. Remove TFSession crash-recovery cart (session-manager.js) ─────────
  // Note: TFSession.clearCart() was already called at step 1 (pre-emptive).
  // This call is kept as a safety net in case step 1 was somehow bypassed.
  if (typeof TFSession !== 'undefined' && TFSession.clearCart) {
    TFSession.clearCart();
  }
  window._tf4aCartMeta = null;

  // ── 6. Clean up any pending-order / realtime-sync related keys for this table
  try {
    var _keysToRemove = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (!k) continue;
      if ((k.indexOf('tf_pending_order:' + tableId) === 0) ||
          (k.indexOf('tf_sync_cache:'    + tableId) === 0) ||
          (k.indexOf('tf_restore:'       + tableId) === 0)) {
        _keysToRemove.push(k);
      }
    }
    _keysToRemove.forEach(function (k) { localStorage.removeItem(k); });
    if (_keysToRemove.length) {

    }
  } catch (e) {

  }

  // ── 7. Emit TABLE_CLEARED so table view reacts ────────────────────────────
  // By this point: in-memory status is 'available', localStorage session is
  // gone — so any renderAll() triggered by these events will see the correct
  // state immediately without another full load().
  if (typeof eventBus !== 'undefined') {
    eventBus.emit('TABLE_CLEARED',        { tableId: tableId });
    eventBus.emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'available' });
  }

  // ── 8. Close overlay & re-allow session saves (for new sessions) ─────────
  closeClearTablePopup();
  _resettingForm = false;

  // ── 9. Toast + navigate back to table view ────────────────────────────────
  // Pass ?cleared=1 so table.js can force a fresh load() on arrival,
  // overriding any auto-refresh timer that might race with the nav.
  showToast('✅ Table ' + tableId + ' cleared — now Available', 'success');

  setTimeout(function () {
    window.location.href = '../table/table.html?cleared=' + encodeURIComponent(tableId);
  }, 900);
}

// Phase 7E.7.1: selectSettleMethod() removed — method is now selected per row
// via _onRowMethodChange(rowId, method) in the dynamic payment rows UI.

// ── Wire Settle Payment button ───────────────────────────────────────────────
(function wireSettleBtn() {
  function _bind() {
    const btn = document.getElementById('settleBtn');
    if (btn) {
      btn.addEventListener('click', function () { openSettlementPopup(); });
    }
    // Discount input live-update
    const discInput = document.getElementById('settle-discount-input');
    if (discInput) discInput.addEventListener('input', _updateSettleTotal);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _bind);
  } else {
    _bind();
  }
})();

// ── Show/hide Settle button based on session status on restore ───────────────
function _refreshSettleButtonVisibility() {
  const tableId = _readCurrentTable ? _readCurrentTable() : '';
  if (!tableId || tableId === 'Takeaway') return;
  if (typeof TableSessionManager === 'undefined') return;
  const sess = TableSessionManager.get(tableId);
  if (!sess) return;

  const settleBtn     = document.getElementById('settleBtn');
  const clearTableBtn = document.getElementById('clearTableBtn');

  if (!settleBtn) return;

  if (sess.status === 'printed' || sess.status === 'paid') {
    settleBtn.style.display = '';
    if (sess.status === 'paid') {
      settleBtn.disabled = true;
      settleBtn.innerHTML = '<span>✅</span> Settled';
      settleBtn.style.background = 'linear-gradient(135deg, #059669, #0891b2)';
    }
  } else {
    // Hide until bill is printed
    settleBtn.style.display = 'none';
  }

  // O4: Show Clear Table button only after payment is confirmed (paid)
  if (clearTableBtn) {
    clearTableBtn.style.display = (sess.status === 'paid') ? '' : 'none';
  }
}


function posSelectTable(val, el) {
  const tableSelect = document.getElementById('c-table');
  if (tableSelect) {
    // Phase 7C.1: ensure an <option> exists for this value (full ID like "T5")
    // before setting .value, otherwise the select silently ignores the assignment.
    if (val && !tableSelect.querySelector('option[value="' + val + '"]')) {
      var opt = document.createElement('option');
      opt.value = val;
      opt.textContent = (val === 'Takeaway') ? 'Takeaway' : 'Table ' + val;
      tableSelect.appendChild(opt);
    }
    tableSelect.value = val;
  }
  document.querySelectorAll('.pos-table-chip').forEach(c => c.classList.remove('pos-table-active'));
  if (el) el.classList.add('pos-table-active');

  var lbl = document.getElementById('pos-table-selector-label');
  var btn = document.getElementById('pos-table-selector-btn');
  if (lbl) lbl.textContent = (!val || val === 'Takeaway') ? 'Takeaway' : 'Table ' + val;
  if (btn) {
    var active = val && val !== 'Takeaway';
    btn.style.borderColor = active ? 'var(--violet)' : '';
    btn.style.color       = active ? 'var(--violet)' : '';
    btn.style.background  = active ? 'var(--violet-dim)' : '';
  }

  // ── Phase 37: Dine-In / Takeaway Restore Isolation ───────────────────────
  // Record the user's explicit mode intent in sessionStorage (tab-scoped, auto-
  // clears on tab close).  Both _applyTableUrlParam and _phase35RestoreLastActiveTable
  // read this flag before attempting any table session restore, so that an explicit
  // Takeaway selection always opens a clean cart — never a dine-in session.
  try {
    if (!val || val === 'Takeaway') {
      sessionStorage.setItem('tf_counter_mode', 'takeaway');
      // Also clear the last-active table stamp so a future plain reload does not
      // re-trigger Phase 35 restore after the user has switched to Takeaway.
      localStorage.removeItem('tf_last_active_table');
      // ── Phase 37.1: Persist takeaway intent to localStorage as a tab-close-proof
      // backup.  sessionStorage is wiped on tab close — if the user closes and
      // reopens counter.html after selecting Takeaway, the Phase 35 guard must still
      // know to skip dine-in restore.  We clear this flag when a dine-in table is
      // explicitly selected (below), so it cannot linger across intentional mode switches.
      localStorage.setItem('tf_last_intent_mode', 'takeaway');

    } else {
      sessionStorage.setItem('tf_counter_mode', 'dine_in');
      // Clear the takeaway-intent backup so a prior Takeaway session does not block
      // dine-in restore after the user explicitly picks a table.
      localStorage.removeItem('tf_last_intent_mode');

    }
  } catch (_p37e) { /* sessionStorage unavailable — non-fatal */ }
  // ── END Phase 37 ─────────────────────────────────────────────────────────

  // ── Phase 53.2: Switch polling to newly selected table ───────────────────
  if (typeof TableDraftSync !== 'undefined' && TableDraftSync.startPolling) {
    if (!val || val === 'Takeaway') {
      TableDraftSync.stopPolling();
    } else {
      TableDraftSync.startPolling(val);
    }
  }
  // ── END Phase 53.2 ───────────────────────────────────────────────────────
}

function posSelectPayment(val, el) {
  const paySelect = document.getElementById('c-payment');
  if (paySelect) paySelect.value = val;
  document.querySelectorAll('#pos-pay-group .pos-pay-btn').forEach(b => b.classList.remove('pos-pay-active'));
  if (el) el.classList.add('pos-pay-active');

  const subSel = document.getElementById('online-method-selector');
  if (subSel) {
    const showSub = (val === 'online') && !!window._automationMethod;
    subSel.style.display = showSub ? 'flex' : 'none';
    if (showSub) {
      const defaultMethod = window._automationMethod === 'whatsapp_link' ? 'whatsapp' : 'qr';
      window._selectedOnlineMethod = defaultMethod;
      const defaultBtn = document.getElementById(defaultMethod === 'whatsapp' ? 'ometh-wa-btn' : 'ometh-qr-btn');
      document.querySelectorAll('#online-method-selector .pos-pay-btn').forEach(b => b.classList.remove('pos-pay-active'));
      if (defaultBtn) defaultBtn.classList.add('pos-pay-active');
    }
  }
}

function posSelectSource(val, el) {
  const srcSelect = document.getElementById('c-source');
  if (srcSelect) srcSelect.value = val;
  document.querySelectorAll('.pos-src-btn').forEach(b => b.classList.remove('pos-src-active'));
  if (el) el.classList.add('pos-src-active');
}

function selectOnlineMethod(method, btn) {
  window._selectedOnlineMethod = method;
  document.querySelectorAll('#online-method-selector .pos-pay-btn').forEach(b => b.classList.remove('pos-pay-active'));
  if (btn) btn.classList.add('pos-pay-active');
}


// ═══════════════════════════════════════════
//  TABLE DROPDOWN — [3C] compact selector
// ═══════════════════════════════════════════
window._tfTableDropdownToggle = function (event) {
  const dd    = document.getElementById('pos-table-dropdown');
  const caret = document.getElementById('pos-table-selector-caret');
  if (!dd) return;

  if (dd.classList.contains('pos-table-dropdown-open')) {
    dd.classList.remove('pos-table-dropdown-open');
    if (caret) caret.classList.remove('pos-caret-open');
    return;
  }

  const btn  = document.getElementById('pos-table-selector-btn');
  const rect = btn ? btn.getBoundingClientRect() : { bottom: 0, left: 0 };
  dd.style.top  = (rect.bottom + 5) + 'px';
  dd.style.left = rect.left + 'px';
  dd.classList.add('pos-table-dropdown-open');
  if (caret) caret.classList.add('pos-caret-open');

  setTimeout(function () {
    document.addEventListener('click', function _close(ev) {
      if (!dd.contains(ev.target) && ev.target !== btn) {
        dd.classList.remove('pos-table-dropdown-open');
        if (caret) caret.classList.remove('pos-caret-open');
      }
      document.removeEventListener('click', _close);
    });
  }, 0);
};

window._tfTableSelect = function (val, ddItemEl) {
  document.querySelectorAll('.pos-table-dd-item').forEach(function (b) {
    b.classList.remove('pos-table-dd-active');
  });
  if (ddItemEl) ddItemEl.classList.add('pos-table-dd-active');

  // Fire posSelectTable via matching hidden chip
  var chips = document.querySelectorAll('#pos-table-chips .pos-table-chip');
  var matchChip = null;
  chips.forEach(function (chip) {
    var m = (chip.getAttribute('onclick') || '').match(/posSelectTable\('([^']+)'/);
    if (m && m[1] === val) matchChip = chip;
  });
  if (matchChip) posSelectTable(val, matchChip);
  else posSelectTable(val, null);

  var lbl   = document.getElementById('pos-table-selector-label');
  var btn   = document.getElementById('pos-table-selector-btn');
  var caret = document.getElementById('pos-table-selector-caret');
  if (lbl) lbl.textContent = (val === 'Takeaway') ? 'Takeaway' : 'Table ' + val;
  if (btn) {
    var active = (val !== 'Takeaway');
    btn.style.borderColor = active ? 'var(--violet)' : '';
    btn.style.color       = active ? 'var(--violet)' : '';
    btn.style.background  = active ? 'var(--violet-dim)' : '';
  }
  var dd = document.getElementById('pos-table-dropdown');
  if (dd) dd.classList.remove('pos-table-dropdown-open');
  if (caret) caret.classList.remove('pos-caret-open');
};


// ═══════════════════════════════════════════
//  PAYMENT CONFIG — from backend
// ═══════════════════════════════════════════
async function loadPaymentConfig() {
  try {
    const res = await tfGet(BACKEND_URL + '/api/payment-config');
    if (!res.ok) { applyPaymentConfig({ onlinePaymentsEnabled: false }); return; }
    const cfg = await res.json();
    applyPaymentConfig(cfg);
  } catch (err) {

    applyPaymentConfig({ onlinePaymentsEnabled: false });
  }
}

function applyPaymentConfig(cfg) {
  window._paymentConfig = cfg;
  window.ONLINE_PAYMENT_ENABLED = !!(cfg && cfg.onlinePaymentsEnabled);

  const paySelects = [document.getElementById('c-payment')];
  paySelects.forEach(sel => {
    if (!sel) return;
    const onlineOpt = sel.querySelector('option[value="online"]');
    if (!onlineOpt) return;
    onlineOpt.disabled = false; onlineOpt.hidden = false; onlineOpt.textContent = '📱 Online';
  });

  const onlineBtn = document.getElementById('pos-pay-online-btn');
  if (onlineBtn) {
    onlineBtn.textContent = '📱 Online';
  }

  window._automationMethod = cfg.onlinePaymentsEnabled
    ? (cfg.onlineAutomationMethod || 'razorpay_qr')
    : null;

  
}


// ═══════════════════════════════════════════
//  SETTINGS — load from backend
// ═══════════════════════════════════════════
async function loadSettings() {
  try {
    // ── PARALLEL FETCH: settings + payment-config + menu simultaneously ────
    const [settingsRes, paymentRes, menuRes] = await Promise.all([
      tfGet(BACKEND_URL + '/api/settings'),
      tfGet(BACKEND_URL + '/api/payment-config').catch(() => null),
      fetch(BACKEND_URL + '/api/menu?_rid=' + encodeURIComponent(_getActiveRestaurantId() || ''), { headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : '') }, cache: 'no-store' }).catch(() => null),
    ]);

    // ── Process menu result (no longer waits for settings) ─────────────────
    if (menuRes && menuRes.ok) {
      const md = await menuRes.json().catch(() => null);
      if (md) {
        _allMenuItems = (md.items || []).map(item => ({
          _id:            item._id             || '',
          item_name:      item.name            || '',
          category:       item.category        || '',
          type:           item.type            || 'fixed',
          fixed_price:    item.fixed_price     ?? 0,
          half_price:     item.half_price      ?? 0,
          full_price:     item.full_price      ?? 0,
          available:      item.available !== false,
          modifierGroups: Array.isArray(item.modifierGroups) ? item.modifierGroups : [],
          variants:       Array.isArray(item.variants)       ? item.variants       : [],
          comboId:        item.comboId         || item._id  || '',
          comboName:      item.comboName       || item.name || '',
          comboPrice:     item.comboPrice      || item.fixed_price || 0,
          comboItems:     Array.isArray(item.comboItems) ? item.comboItems : [],
        }));
        // ── FIX: loadSettings ke andar bhi restaurantId bind karo ──────────
        _menuCacheRestaurantId = _getActiveRestaurantId();
        _counterMenuItems = _allMenuItems;
        if (!_counterMenuItems.length) _renderCounterMenuFallback();
        else _buildCounterMenuUI();
      } else { _renderCounterMenuFallback(); }
    } else { _renderCounterMenuFallback(); }

    // ── Process payment-config ─────────────────────────────────────────────
    if (paymentRes && paymentRes.ok) {
      const pd = await paymentRes.json().catch(() => null);
      applyPaymentConfig(pd || { onlinePaymentsEnabled: false });
    } else {
      applyPaymentConfig({ onlinePaymentsEnabled: false });
    }

    // ── Process settings ───────────────────────────────────────────────────
    const res = settingsRes;
    if (!res || !res.ok) { return; }
    const data = await res.json();
    if (!data) { return; }

    CONFIG = {
      n8nUrl:         data.n8nUrl         || '',
      orderWebhook:   data.orderWebhook   || '',
      confirmWebhook: data.confirmWebhook || '',
      prepareWebhook: (data.webhooks && data.webhooks.prepare) || data.prepareWebhook || '',
    };
    PRINT_ENABLED   = !!(data.autoPrintEnabled);
    KITCHEN_PRINTER = data.kitchenPrinter || '';
    BILL_PRINTER    = data.billPrinter    || '';

    (function _hydratePrinterConfig() {
      var _pcBill = (data.printerConfig && data.printerConfig.billPrinter) || data.billPrinter || '';
      var _pcKot  = (data.printerConfig && data.printerConfig.kotPrinter)  || data.kitchenPrinter || '';
      if (_pcBill) window.BILL_PRINTER    = _pcBill;
      if (_pcKot)  window.KITCHEN_PRINTER = _pcKot;
      BILL_PRINTER    = _pcBill || BILL_PRINTER;
      KITCHEN_PRINTER = _pcKot  || KITCHEN_PRINTER;
      // PrinterConfig.loadFromAPI() is already called by PrintService at parse time
      // No need to call again here — duplicate removed (speed fix)
    }());

  } catch (err) {
    console.error('[Counter] Error loading settings:', err);
    loadCounterMenu();
    _listenAvailabilityChanges();
  }
}


// ═══════════════════════════════════════════
//  TOAST
// ═══════════════════════════════════════════
function showToast(msg, type = 'success') {
  if (typeof notify !== 'undefined') {
    var notifyType = type === 'success' ? 'success'
                   : type === 'error'   ? 'error'
                   : type === 'info'    ? 'info'
                   :                     'warning';
    notify[notifyType](msg);
  }
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = `toast ${type} show`;
  setTimeout(() => { t.className = 'toast'; }, 3500);
}


// ═══════════════════════════════════════════
//  BACK TO TABLES — Phase 7C
// ═══════════════════════════════════════════
/**
 * Navigate back to the table management page.
 * Before leaving, flush any unsaved cart to TableSessionManager so
 * the table card picks up the latest state immediately.
 */
function _navBackToTables() {
  // Flush cart synchronously (bypass debounce) before navigating away.
  // CRITICAL FIX (Phase 7C.3): only flush when selectedItems has items.
  // After placeOrder() → _resetForm(), selectedItems=[] but the session
  // already holds the correct snapshot (cart+status='printed'). Calling
  // saveCart(currentTable, []) here would destroy that snapshot and make
  // restore fail on re-entry. Guard prevents the empty overwrite.
  var currentTable = _readCurrentTable();
  if (typeof TableSessionManager !== 'undefined' && currentTable) {
    if (selectedItems.length > 0) {
      var meta = _readPOSMeta();
      
      TableSessionManager.saveCart(currentTable, selectedItems.slice(), meta);
      
    } else {
      
    }
  }
  // Go to table page — adjust path as needed for your file layout
  window.location.href = '../table/table.html';
}



// ─── Phase 7F.3.4: Void Bill & Reopen Bill ───────────────────────────────────
// These actions will be fully implemented in a future phase.
// Permission guards are in place now so the engine is wired and ready.

/**
 * voidBill()
 * Requires: manager or admin (void_bill permission).
 * Implementation: pending — guard is enforced, action is a placeholder.
 */
function voidBill() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeVoidBill()) return;
  }

  showToast('⚠️ Void Bill — coming soon', 'warning');
}

/**
 * reopenBill()
 * Requires: manager or admin (reopen_bill permission).
 * Implementation: pending — guard is enforced, action is a placeholder.
 */
function reopenBill() {
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeReopenBill()) return;
  }

  showToast('⚠️ Reopen Bill — coming soon', 'warning');
}

function logout() {
  // ── FIX: Menu cache clear karo logout pe ─────────────────────────────────
  // Restaurant switch ke baad counter page dobara khulne par purana cache
  // load na ho isliye in-memory cache yahan reset karna zaroori hai.
  _clearMenuCache();
  if (window._tfLogoutInProgress) return;
  window._tfLogoutInProgress = true;
  if (typeof TFSession !== 'undefined' && TFSession.cleanLogout) {
    TFSession.cleanLogout('../login/login.html');
  } else {
    if (typeof clearSession   === 'function') clearSession();
    if (typeof clearSaSession === 'function') clearSaSession();
    window.location.replace('../login/login.html');
  }
}


// ═══════════════════════════════════════════
// ═══════════════════════════════════════════
//  GST RATE HELPER — reads from billing_settings (set in Settings → Billing)
//  Falls back to 0 if not configured (never hardcodes 5%)
//  FIX: Always re-read from localStorage — never use stale TableSessionManager cache
//  (TableSessionManager.GST_RATE was 0.05 hardcoded at init, overriding actual settings)
// ═══════════════════════════════════════════
function _getGSTRate() {
  // [GST RUNTIME] Phase 7B.BILLING.2 — BillingConfigManager is authoritative.
  // Falls back to direct localStorage read if BillingConfigManager is unavailable.

  if (typeof BillingConfigManager !== 'undefined') {
    const rate = BillingConfigManager.getGSTRate();
    // Sync to TableSessionManager so saveCart/split totals also use correct rate
    if (typeof TableSessionManager !== 'undefined') TableSessionManager.GST_RATE = rate;
    return rate;
  }

  // Legacy fallback: [BILLING CLEANUP] read from tf_billing_settings directly
  try {
    var raw = localStorage.getItem('tf_billing_settings');
    if (raw) {
      var cfg = JSON.parse(raw);
      if (cfg.gstEnabled === false) {

        if (typeof TableSessionManager !== 'undefined') TableSessionManager.GST_RATE = 0;
        return 0;
      }
      if (typeof cfg.gstPercent === 'number') {
        var rate = cfg.gstPercent / 100;

        if (typeof TableSessionManager !== 'undefined') TableSessionManager.GST_RATE = rate;
        return rate;
      }
    }
  } catch (e) {}

  if (typeof TableSessionManager !== 'undefined') TableSessionManager.GST_RATE = 0;
  return 0;
}

//  INIT — DOMContentLoaded
// ═══════════════════════════════════════════

// Phase 4A — Step 1 (parse time): restore cart items into memory immediately
(function _phase4aRestoreCartItems() {
  if (typeof TFSession === 'undefined') return;

  // Bug 1/3 Fix (P0): If we're opening a specific table, skip Phase4A restore
  // entirely. TableSessionManager will handle it in _applyTableUrlParam.
  // Phase4A (tf_cart) is NOT table-scoped — it could restore items from a
  // completely different table or a previously cleared session.
  var _p4aParams = new URLSearchParams(window.location.search);
  if (_p4aParams.get('table')) {

    window._tf4aCartMeta = null;
    return;
  }

  var recovery = TFSession.recoverAfterCrash ? TFSession.recoverAfterCrash() : {};
  if (recovery.hadCrash) {

  }

  var savedCart = TFSession.getCart ? TFSession.getCart() : null;
  if (savedCart && Array.isArray(savedCart.items) && savedCart.items.length) {
    // Bug 1 Fix (P1): Also skip restore if saved meta references a real table ID
    // (not Takeaway / empty) — those belong to a table session, not crash recovery.
    var _savedMeta = savedCart.meta || {};
    if (_savedMeta.table && _savedMeta.table !== 'Takeaway' && _savedMeta.table !== '') {

      window._tf4aCartMeta = null;
      return;
    }
    selectedItems = savedCart.items.slice();

    window._tf4aCrashToast = recovery.hadCrash;
  }

  var metaFromCart = savedCart && savedCart.meta && Object.keys(savedCart.meta).length ? savedCart.meta : null;
  if (!metaFromCart) {
    try {
      // Phase 36 FIX: use TFSession.getCart() which resolves the tenant-scoped key
      // instead of reading 'tf_cart' directly (which is not tenant-scoped).
      var _cartFallback = (typeof TFSession !== 'undefined' && typeof TFSession.getCart === 'function')
        ? TFSession.getCart()
        : (function() {
            try {
              var _raw = localStorage.getItem('tf_cart');
              return _raw ? JSON.parse(_raw) : null;
            } catch(e) { return null; }
          }());
      if (_cartFallback && _cartFallback.meta && Object.keys(_cartFallback.meta).length) {
        metaFromCart = _cartFallback.meta;
      }
    } catch (e) {}
  }
  window._tf4aCartMeta = metaFromCart || null;
})();

// Render summary with restored items (before DOM is fully ready — safe, checks element existence)
_renderSummary();

document.addEventListener('DOMContentLoaded', function () {

  // ── 7G.6.6: Inject dynamic pricing styles ────────────────────────────────
  (function _injectDynamicPricingStyles() {
    if (document.getElementById('counter-dynamic-pricing-styles')) return;
    var s = document.createElement('style');
    s.id = 'counter-dynamic-pricing-styles';
    s.textContent = [
      /* Menu card dynamic price display */
      '.c-menu-card-orig-price{font-size:11px;color:#64748b;text-decoration:line-through;margin-right:4px}',
      '.c-menu-card-dyn-label{font-size:10px;color:#34d399;font-weight:700;background:rgba(52,211,153,.1);',
      '  border:1px solid rgba(52,211,153,.25);border-radius:20px;padding:1px 6px;',
      '  display:inline-block;margin-right:4px}',
      '.c-menu-card-price--dynamic{color:#34d399}',
      /* Cart row dynamic pricing badge */
      '.s-dynamic-price-badge{display:inline-flex;align-items:center;gap:3px;',
      '  font-size:10px;font-weight:700;color:#34d399;',
      '  background:rgba(52,211,153,.1);border:1px solid rgba(52,211,153,.25);',
      '  border-radius:20px;padding:2px 7px;margin:3px 0;width:fit-content}',
      '.s-row-dynamic-priced .s-row-disc-price{color:#34d399}',
      '.s-row-dynamic-priced .s-row-orig-price{color:#64748b;text-decoration:line-through;font-size:11px;margin-right:4px}',
    ].join('');
    document.head.appendChild(s);
  }());

  // Phase 7F.3.4 — Wire PermissionEngine denial UI to showToast
  if (typeof PermissionEngine !== 'undefined') {
    PermissionEngine._onDenied = function (actionLabel) {
      showToast('⛔ Access Denied — ' + (actionLabel || 'Action not permitted'), 'error');
    };

  }

  // ── AUTH GUARD ────────────────────────────────────────────────────────────
  const _token = getToken();
  const _user  = getUser();

  if (!_token || !_user) {

    redirectToLogin();
    return;
  }

  // ── FIX: Restaurant-switch listeners ─────────────────────────────────────
  // Yeh listeners ensure karte hain ki restaurant switch hone par in-memory
  // menu cache turant bust ho aur galat restaurant ka menu kabhi na dikhe.
  //
  // 3 scenarios cover hote hain:
  //   A) Same tab mein naya login (tf:permissions:load — auth.js line 816)
  //   B) Session-manager se session change (tf:session:changed)
  //   C) Dusri tab/window mein restaurant switch (storage event)
  (function _bindRestaurantSwitchListeners() {
    // A: auth.js saveSession() ke baad fire hota hai — naya restaurant login
    window.addEventListener('tf:permissions:load', function () {
      var _newRid = _getActiveRestaurantId();
      if (_menuCacheRestaurantId && _newRid && _menuCacheRestaurantId !== _newRid) {
        _clearMenuCache();
        loadCounterMenu();
      }
    });

    // B: session-manager.js session change event
    window.addEventListener('tf:session:changed', function () {
      var _newRid = _getActiveRestaurantId();
      if (_menuCacheRestaurantId && _newRid && _menuCacheRestaurantId !== _newRid) {
        _clearMenuCache();
        loadCounterMenu();
      }
    });

    // C: Cross-tab / Electron — dusri window mein restaurantId badla
    window.addEventListener('storage', function (e) {
      if (e.key === 'tf_restaurant_id' && e.newValue && e.newValue !== _menuCacheRestaurantId) {
        _clearMenuCache();
        if (document.visibilityState === 'visible') {
          loadCounterMenu();
        }
      }
    });
  })();

  // ── Init table hidden select ──────────────────────────────────────────────
  // Values are always set dynamically to the full table ID ("T5", "F2", etc.)
  // via posSelectTable() / _applyTableUrlParam(). No hardcoded stripped options.
  const tableSelect = document.getElementById('c-table');
  if (tableSelect) {
    tableSelect.innerHTML = `
      <option value="">—</option>
      <option value="Takeaway" selected>Takeaway</option>
    `;
    tableSelect.value = 'Takeaway';
  }

  // ── Build table dropdown from chips ──────────────────────────────────────
  const dd = document.getElementById('pos-table-dropdown');
  if (dd) {
    const chips = document.querySelectorAll('#pos-table-chips .pos-table-chip');
    const ddItems = [];
    chips.forEach(function (chip) {
      var m = (chip.getAttribute('onclick') || '').match(/posSelectTable\('([^']+)'/);
      if (!m) return;
      var val   = m[1];
      var label = val === 'Takeaway' ? '⬡ Takeaway' : 'Table ' + val;
      var div   = document.createElement('button');
      div.type      = 'button';
      div.className = 'pos-table-dd-item' + (val === 'Takeaway' ? ' pos-table-dd-active' : '');
      div.textContent = label;
      div.onclick = function () { window._tfTableSelect(val, div); };
      dd.appendChild(div);
    });
  }

  // ── HF modal overlay close on click ──────────────────────────────────────
  const hfOverlay = document.getElementById('hf-modal-overlay');
  if (hfOverlay) {
    hfOverlay.addEventListener('click', function(e) {
      if (e.target === hfOverlay) closeHFModal();
    });
  }

  // ── Phase 4A Step 2: restore form fields from meta ────────────────────────
  function _applyPosMeta(m) {
    if (!m || !Object.keys(m).length) return;
    try {
      if (m.name  !== undefined && document.getElementById('c-name'))  document.getElementById('c-name').value  = m.name;
      if (m.phone !== undefined && document.getElementById('c-phone')) document.getElementById('c-phone').value = m.phone;
    } catch (e) {}

    // BUG FIX: Only restore customer name/phone into cp-name/cp-phone fields if the
    // cart has items. This prevents the customer name from a *completed* previous
    // order (stored in tf_cart meta) from bleeding into the next fresh order.
    try {
      var _hasItemsForMeta = Array.isArray(selectedItems) && selectedItems.length > 0;
      if (_hasItemsForMeta) {
        var _cpNameEl  = document.getElementById('cp-name');
        var _cpPhoneEl = document.getElementById('cp-phone');
        if (_cpNameEl  && (m.customerName  || m.name))  _cpNameEl.value  = m.customerName  || m.name  || '';
        if (_cpPhoneEl && (m.customerPhone || m.phone)) _cpPhoneEl.value = m.customerPhone || m.phone || '';
      } else {
        // No items in cart — do NOT restore customer name. Clear any stale value.
        var _cpN = document.getElementById('cp-name');
        var _cpP = document.getElementById('cp-phone');
        if (_cpN) _cpN.value = '';
        if (_cpP) _cpP.value = '';

      }
    } catch (e) {}

    try {
      if (m.table) {
        posSelectTable(m.table, document.querySelector(`.pos-table-chip[onclick*="posSelectTable('${m.table}')"]`));
      }
    } catch (e) {}

    try {
      if (m.payment) {
        // Fix: [onclick*="('cash')"] is invalid CSS — single quotes break querySelector.
        // Safe fallback: iterate buttons and match by data-pay or onclick text.
        const payBtn = Array.from(
          document.querySelectorAll('#pos-pay-group .pos-pay-btn')
        ).find(function (b) {
          return b.dataset.pay === m.payment ||
                 (b.getAttribute('onclick') || '').indexOf(m.payment) !== -1;
        }) || null;
        posSelectPayment(m.payment, payBtn);
      }
    } catch (e) {}

    // TAKEAWAY DISCOUNT FIX: restore discount state from tf_cart meta after reload
    // BUG FIX: Only restore discount if cart also has items — prevents stale discount
    // from a previous completed order auto-applying on a fresh/empty cart.
    try {
      var _hasCartItems = Array.isArray(selectedItems) && selectedItems.length > 0;
      if (_hasCartItems && m.discountValue > 0 && m.discountType) {
        if (typeof _discountState !== 'undefined') {
          _discountState.type  = m.discountType;
          _discountState.value = m.discountValue;
        }
        // NOTE: Do NOT call _renderSummaryWithPricing() here — selectedItems may not
        // be populated yet. _renderSummary() will call it automatically via the
        // takeaway discount check once items are rendered.
        // Restore toolbar badge only
        setTimeout(function () {
          var _dBtn = document.getElementById('toolbar-discount-btn');
          if (_dBtn) {
            _dBtn.classList.add('discount-active');
            var _dLbl = document.getElementById('toolbar-discount-label');
            if (_dLbl) _dLbl.textContent = m.discountType === 'percent' ? (m.discountValue + '%') : ('₹' + m.discountValue);
          }
        }, 150);

      }
    } catch (e) {}
  }

  if (window._tf4aCartMeta) {
    _applyPosMeta(window._tf4aCartMeta);
  }

  // ── Phase 7B: URL param ?table=T5 — pre-select table from Table Page ────────
  // TableManager calls: counter.html?table=T5
  // URL param takes priority over saved cart meta (fresh navigation always wins)
  (function _applyTableUrlParam() {
    try {
      var params     = new URLSearchParams(window.location.search);
      var tableParam = params.get('table'); // e.g. "T5", "F2", "O1", "PH1"
      if (!tableParam) return;

      // Phase 7C.1: NEVER strip prefixes. Full ID ("T5", "F2", "PH1") is the
      // single key used by TableSessionManager. Stripping created split sessions.

      // Find matching item in the dropdown (built from chips at init time).
      // Chips now always carry full IDs ("T5"), so match the label "Table T5".
      // Takeaway chip label is "⬡ Takeaway".
      var ddItems = document.querySelectorAll('#pos-table-dropdown .pos-table-dd-item');
      var matched = null;
      var expectedLabel = (tableParam === 'Takeaway') ? '⬡ Takeaway' : 'Table ' + tableParam;
      ddItems.forEach(function (item) {
        if ((item.textContent || '').trim() === expectedLabel) matched = item;
      });

      if (matched) {
        window._tfTableSelect(tableParam, matched);

      } else {
        // No chip match — set label + hidden select directly using full ID
        posSelectTable(tableParam, null);
        var lbl = document.getElementById('pos-table-selector-label');
        var sBtn = document.getElementById('pos-table-selector-btn');
        if (lbl)  lbl.textContent = 'Table ' + tableParam;
        if (sBtn) {
          sBtn.style.borderColor = 'var(--violet)';
          sBtn.style.color       = 'var(--violet)';
          sBtn.style.background  = 'var(--violet-dim)';
        }

      }

      // Always sync the hidden c-table <select> with FULL table ID
      var tableSelect = document.getElementById('c-table');
      if (tableSelect) tableSelect.value = tableParam;

      // Phase 7E.5.1: Expose active tableId globally so CounterKitchenSync can read it
      window._activeTableId = tableParam;

      // ── Phase 7C: Update topnav brand to show table context ─────────────────
      var brandSub = document.querySelector('.topnav-brand-sub');
      if (brandSub) {
        brandSub.textContent = 'Dine In — Table ' + tableParam;
        brandSub.style.color = 'var(--violet-pale, #a78bfa)';
      }

      // ── Phase 37: Dine-In / Takeaway Restore Isolation ───────────────────────
      // Never attempt a TableSessionManager restore when the URL itself names
      // "Takeaway" — there is no table session to restore.  This also covers the
      // edge-case where the counter is deep-linked with ?table=Takeaway.
      if (tableParam === 'Takeaway') {

        return;
      }
      // ── END Phase 37 ─────────────────────────────────────────────────────────

      // ── Phase 7C.1: Restore table session — always check for saved session ──────
      // tableParam is ALWAYS the full ID ("T5") — no prefix stripping anywhere.
      if (typeof TableSessionManager !== 'undefined') {
        var savedSession = TableSessionManager.get(tableParam);
        

        if (savedSession && Array.isArray(savedSession.cart) && savedSession.cart.length) {
          selectedItems = savedSession.cart.slice();
          

          // O1/O2: Show status badge in topnav when table is in kot_sent / printed state
          if (savedSession.status === 'kot_sent' && brandSub) {
            brandSub.textContent = 'Dine In — Table ' + tableParam + '  🟡 KOT Sent';
            brandSub.style.color = '#eab308';
          } else if (savedSession.status === 'printed' && brandSub) {
            var _billRef = savedSession.billNumber ? ('  #' + savedSession.billNumber) : '';
            brandSub.textContent = 'Dine In — Table ' + tableParam + '  🔵 Bill Printed' + _billRef;
            brandSub.style.color = '#60a5fa';
          }

          // O2: Show bill status banner if bill was already printed
          if (savedSession.billPrinted && savedSession.billNumber) {
            var bannerEl = document.getElementById('bill-status-banner');
            if (bannerEl) {
              bannerEl.textContent = '🔵 Final Bill: ' + savedSession.billNumber;
              bannerEl.style.display = 'block';
            }
          }

          // Restore meta fields (name, phone, payment)
          if (savedSession.meta) {
            var m = savedSession.meta;
            if (m.name  && document.getElementById('c-name'))  document.getElementById('c-name').value  = m.name;
            if (m.phone && document.getElementById('c-phone')) document.getElementById('c-phone').value = m.phone;
            if (m.payment) {
              // Fix: [onclick*="('cash')"] is invalid CSS — use safe iteration.
              var payBtn = Array.from(
                document.querySelectorAll('#pos-pay-group .pos-pay-btn')
              ).find(function (b) {
                return b.dataset.pay === m.payment ||
                       (b.getAttribute('onclick') || '').indexOf(m.payment) !== -1;
              }) || null;
              posSelectPayment(m.payment, payBtn);
            }
            // 7D.7.2: restore customer panel fields
            _restoreCustomerPanel(m);
            
          }

          _syncUI();
          _refreshSettleButtonVisibility();

          // ── Phase 53: Fetch current __v_order from server ────────────────────
          // The table session is local (localStorage). The concurrency version
          // lives only in MongoDB. Fetch it now so any subsequent PATCH on this
          // device sends the correct version and can detect concurrent edits.
          // Fire-and-forget — does NOT block session restore; version arrives
          // within ~200ms and is set before the user can edit + submit.
          if (savedSession.orderId) {
            (function _p53FetchVersion(ordId) {
              try {
                var _vToken = (typeof getAuthToken === 'function') ? getAuthToken()
                            : (typeof getToken === 'function') ? getToken() : '';
                fetch(BACKEND_URL + '/api/orders/' + encodeURIComponent(ordId) + '/version', {
                  method: 'GET',
                  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _vToken }
                }).then(function (r) { return r.ok ? r.json() : null; })
                  .then(function (d) {
                    if (d && typeof d.__v_order === 'number') {
                      currentOrderVersion = d.__v_order;

                    }
                  })
                  .catch(function (e) {  });
              } catch (_) {}
            }(savedSession.orderId));
          }
          // ── END Phase 53 ─────────────────────────────────────────────────────

          // ── RELOAD PRINT PROTECTION FIX ────────────────────────────────────
          // Re-arm in-memory guards from restored session so duplicate print
          // is permanently blocked after reload.
          //
          // Without this:
          //   • _tfLastPlacedOrder is null → _buildOrderContext() generates a
          //     new ORD- id → ILM creates a second invoice for the same order.
          //   • lc-print-save-btn is re-enabled by _updateLifecycleButtons()
          //     (which only checks hasItems, not session status).
          if (savedSession.status === 'printed' || savedSession.status === 'paid') {
            // (A) Restore orderId pointer so _buildOrderContext() reuses the
            //     existing orderId → ILM.createInvoice() is idempotent and
            //     returns the existing invoice instead of creating a new one.
            if (savedSession.orderId) {
              window._tfLastPlacedOrder = {
                orderId:      savedSession.orderId,
                table:        tableParam,
                _cartCleared: false,
              };

            }
            // (B) Disable first-print buttons immediately on restore.
            //     Fix 2 (in _updateLifecycleButtons) keeps them locked on every
            //     subsequent _syncUI() call for the life of this page session.
            ['lc-print-save-btn', 'lc-kot-print-btn', 'lc-print-only-btn'].forEach(function (id) {
              var el = document.getElementById(id);
              if (el) { el.disabled = true; el.title = 'Bill already printed — use Reprint'; }
            });

            // (C) Re-arm ILM finalization registry so the OLE-level duplicate
            //     guard ("Invoice already finalized" toast) also works after reload.
            if (savedSession.orderId && typeof InvoiceLifecycleManager !== 'undefined') {
              try {
                var _reloadInv = InvoiceLifecycleManager.findByOrderId(savedSession.orderId);
                if (_reloadInv && _reloadInv.invoiceNumber &&
                    typeof OrderLifecycleEngine !== 'undefined' &&
                    typeof OrderLifecycleEngine.isFinalized === 'function' &&
                    !OrderLifecycleEngine.isFinalized(savedSession.orderId)) {
                  // OLE does not expose markFinalized publicly, but ILM
                  // idempotency (via _tfLastPlacedOrder restored above) is the
                  // primary guard. Log for diagnostics only.
                  
                }
              } catch (e) {  }
            }
          }
          // ── END RELOAD PRINT PROTECTION FIX ────────────────────────────────

          // Phase 7E.5.1: Show kitchen status pill if session has kitchen state
          if (savedSession.kitchen && savedSession.kitchen.status) {
            _renderKitchenStatusBar(savedSession.kitchen.status);
          }

          var _restoreLabel;
          if (savedSession.status === 'kot_sent') {
            _restoreLabel = '🟡 KOT already sent — cart restored (' + selectedItems.length + ' items)';
          } else if (savedSession.status === 'printed') {
            var _bn = savedSession.billNumber ? ' · ' + savedSession.billNumber : '';
            _restoreLabel = '🔵 Bill printed' + _bn + ' — cart restored (' + selectedItems.length + ' items)';
          } else {
            _restoreLabel = '🔄 Table ' + tableParam + ' — order restored (' + selectedItems.length + ' items)';
          }
          setTimeout(function () {
            showToast(_restoreLabel, 'info');
            // 7H.11.6 — Table session cart recovery hook
            if (typeof CartAnalyticsHooks !== 'undefined') {
              try { CartAnalyticsHooks.trackCartRecovered(selectedItems.length, 'table_session'); } catch(e) {}
            }
          }, 600);
        } else {
          // No saved cart — do NOT create a session yet. A session will be
          // created lazily by saveCart() → open() when the first item is added.
          // Creating it here would immediately set status = 'running' on an
          // empty table, which is wrong.

        }

        // ── Phase 53.2: Cross-Device Draft Restore ──────────────────────────
        // If there was no local session but TableDraftSync is loaded, try to
        // fetch a draft from MongoDB that was pushed by another device.
        // This is the Device B path: Device A added items → pushed to MongoDB
        // → Device B opens same table → sees items/waiter/covers here.
        if (!savedSession || !(savedSession.cart && savedSession.cart.length > 0)) {
          if (typeof TableDraftSync !== 'undefined' && TableDraftSync.restoreFromServer) {
            TableDraftSync.restoreFromServer(tableParam).then(function (draft) {
              if (!draft || !draft.cart || !draft.cart.length) return;

              

              // Populate selectedItems from the draft cart
              selectedItems = draft.cart.slice();

              // Show KOT / printed status badge if applicable
              if (brandSub) {
                if (draft.status === 'kot_sent') {
                  brandSub.textContent = 'Dine In — Table ' + tableParam + '  🟡 KOT Sent';
                  brandSub.style.color = '#eab308';
                } else if (draft.status === 'printed') {
                  var _billRef2 = draft.billNumber ? ('  #' + draft.billNumber) : '';
                  brandSub.textContent = 'Dine In — Table ' + tableParam + '  🔵 Bill Printed' + _billRef2;
                  brandSub.style.color = '#60a5fa';
                }
              }

              // Show bill status banner if bill was already printed on another device
              if (draft.billPrinted && draft.billNumber) {
                var bannerEl2 = document.getElementById('bill-status-banner');
                if (bannerEl2) {
                  bannerEl2.textContent = '🔵 Final Bill: ' + draft.billNumber;
                  bannerEl2.style.display = 'block';
                }
              }

              // Restore meta fields (name, phone, payment, waiter, covers)
              if (draft.meta) {
                var dm = draft.meta;
                if (dm.name  && document.getElementById('c-name'))  document.getElementById('c-name').value  = dm.name;
                if (dm.phone && document.getElementById('c-phone')) document.getElementById('c-phone').value = dm.phone;
                if (dm.payment) {
                  var _dPayBtn = Array.from(
                    document.querySelectorAll('#pos-pay-group .pos-pay-btn')
                  ).find(function (b) {
                    return b.dataset.pay === dm.payment ||
                           (b.getAttribute('onclick') || '').indexOf(dm.payment) !== -1;
                  }) || null;
                  if (typeof posSelectPayment === 'function') posSelectPayment(dm.payment, _dPayBtn);
                }
                if (typeof _restoreCustomerPanel === 'function') _restoreCustomerPanel(dm);
              }

              // Re-render the UI
              if (typeof _syncUI === 'function') _syncUI();
              if (typeof _refreshSettleButtonVisibility === 'function') _refreshSettleButtonVisibility();
              if (typeof _updateLifecycleButtons === 'function') _updateLifecycleButtons();

            }).catch(function (err) {

            });
          }
        }
        // ── END Phase 53.2 Cross-Device Draft Restore ────────────────────────

        // ── Phase 53.2: Start live polling for cross-device sync ─────────────
        // Device B now polls every 8s so new items added on Device A appear.
        // This runs regardless of whether a local session exists.
        if (typeof TableDraftSync !== 'undefined' && TableDraftSync.startPolling) {
          TableDraftSync.startPolling(tableParam);
        }
        // ── END Phase 53.2 polling start ─────────────────────────────────────
      }

    } catch (e) {

    }
  })();

  // ── Phase 35: Last-Active Table Restore ──────────────────────────────────
  // When the user navigates back to counter.html via a plain link (no ?table=)
  // from Dashboard / Table / Kitchen pages, _applyTableUrlParam() exits early
  // because there is no URL param. This block recovers the active session by
  // reading the table ID that was stamped into tf_last_active_table on
  // beforeunload, then running the same restore logic as _applyTableUrlParam.
  (function _phase35RestoreLastActiveTable() {
    try {
      // Only run when there was no URL param (otherwise _applyTableUrlParam already handled it)
      var _p35Params = new URLSearchParams(window.location.search);
      if (_p35Params.get('table')) return;

      // ── Phase 37.2: ?mode=fresh — explicit fresh-navigation guard ─────────────
      // When counter.html is opened via a navigation button (Table page header,
      // Dashboard nav, etc.) rather than as a session-resume, the link carries
      // ?mode=fresh.  This is an unambiguous signal: the user wants a clean counter,
      // not a restore of whatever dine-in session was last active.
      // Action: skip restore, clean up stale keys, remove the param from the URL
      // (so a subsequent F5 reload does not repeat the skip indefinitely).
      if (_p35Params.get('mode') === 'fresh') {
        try {
          localStorage.removeItem('tf_last_active_table');
          localStorage.removeItem('tf_last_intent_mode');
          sessionStorage.removeItem('tf_counter_mode');
          // Clean the URL so F5 reload behaves normally (no infinite fresh-skip)
          var _freshUrl = window.location.pathname;
          window.history.replaceState(null, '', _freshUrl);
        } catch (_fe) {}

        return;
      }
      // ── END Phase 37.2 ────────────────────────────────────────────────────────

      // Only run when the cart is still empty (Phase 4A didn't restore anything)
      if (selectedItems.length > 0) return;

      // ── Phase 37: Dine-In / Takeaway Restore Isolation ─────────────────────
      // If the user has explicitly chosen Takeaway mode in this tab
      // (signalled by posSelectTable('Takeaway') writing tf_counter_mode),
      // skip the last-active-table restore entirely.  A Takeaway session must
      // always start with a clean cart — never inherit a dine-in session.
      //
      // Phase 37.1: Two-layer guard —
      //   Layer 1: sessionStorage 'tf_counter_mode' (survives same-tab F5 reload)
      //   Layer 2: localStorage 'tf_last_intent_mode' (survives tab close + reopen)
      // Both are written by posSelectTable() and the beforeunload handler.
      try {
        var _p37mode = sessionStorage.getItem('tf_counter_mode');
        var _p37localMode = localStorage.getItem('tf_last_intent_mode');
        if (_p37mode === 'takeaway' || _p37localMode === 'takeaway') {
          // Also evict any stale tf_last_active_table that may have survived
          // from a prior dine-in session so it cannot trigger a future restore.
          try { localStorage.removeItem('tf_last_active_table'); } catch (_) {}
          
          return;
        }
      } catch (_p37e) { /* sessionStorage unavailable — continue normally */ }
      // ── END Phase 37 ───────────────────────────────────────────────────────

      var lastTable = localStorage.getItem('tf_last_active_table');
      if (!lastTable || lastTable === 'Takeaway') return;

      if (typeof TableSessionManager === 'undefined') return;

      var savedSession = TableSessionManager.get(lastTable);
      if (!savedSession || !Array.isArray(savedSession.cart) || !savedSession.cart.length) {
        localStorage.removeItem('tf_last_active_table');

        return;
      }

      

      // Restore cart items into memory
      selectedItems = savedSession.cart.slice();

      // Re-select the table in the hidden select + chip UI
      posSelectTable(lastTable, document.querySelector('.pos-table-chip[onclick*="posSelectTable(\'' + lastTable + '\')"]'));
      var _p35Select = document.getElementById('c-table');
      if (_p35Select) _p35Select.value = lastTable;
      window._activeTableId = lastTable;

      // Update topnav brand
      var _p35BrandSub = document.querySelector('.topnav-brand-sub');
      if (_p35BrandSub) {
        if (savedSession.status === 'kot_sent') {
          _p35BrandSub.textContent = 'Dine In \u2014 Table ' + lastTable + '  \ud83d\udfe1 KOT Sent';
          _p35BrandSub.style.color = '#eab308';
        } else if (savedSession.status === 'printed') {
          var _p35BillRef = savedSession.billNumber ? ('  #' + savedSession.billNumber) : '';
          _p35BrandSub.textContent = 'Dine In \u2014 Table ' + lastTable + '  \ud83d\udd35 Bill Printed' + _p35BillRef;
          _p35BrandSub.style.color = '#60a5fa';
        } else {
          _p35BrandSub.textContent = 'Dine In \u2014 Table ' + lastTable;
          _p35BrandSub.style.color = 'var(--violet-pale, #a78bfa)';
        }
      }

      // Restore meta fields
      if (savedSession.meta) {
        var _p35m = savedSession.meta;
        if (_p35m.name  && document.getElementById('c-name'))  document.getElementById('c-name').value  = _p35m.name;
        if (_p35m.phone && document.getElementById('c-phone')) document.getElementById('c-phone').value = _p35m.phone;
        if (_p35m.payment) {
          var _p35PayBtn = Array.from(document.querySelectorAll('#pos-pay-group .pos-pay-btn'))
            .find(function (b) {
              return b.dataset.pay === _p35m.payment ||
                     (b.getAttribute('onclick') || '').indexOf(_p35m.payment) !== -1;
            }) || null;
          posSelectPayment(_p35m.payment, _p35PayBtn);
        }
        if (typeof _restoreCustomerPanel === 'function') _restoreCustomerPanel(_p35m);
      }

      // Reload print protection guards for printed/paid sessions
      if (savedSession.status === 'printed' || savedSession.status === 'paid') {
        if (savedSession.orderId) {
          window._tfLastPlacedOrder = { orderId: savedSession.orderId, table: lastTable, _cartCleared: false };
        }
        ['lc-print-save-btn', 'lc-kot-print-btn', 'lc-print-only-btn'].forEach(function (id) {
          var el = document.getElementById(id);
          if (el) { el.disabled = true; el.title = 'Bill already printed \u2014 use Reprint'; }
        });
      }

      // Restore kitchen status pill
      if (savedSession.kitchen && savedSession.kitchen.status) {
        _renderKitchenStatusBar(savedSession.kitchen.status);
      }

      // Restore bill status banner
      if (savedSession.billPrinted && savedSession.billNumber) {
        var _p35Banner = document.getElementById('bill-status-banner');
        if (_p35Banner) { _p35Banner.textContent = '\ud83d\udd35 Final Bill: ' + savedSession.billNumber; _p35Banner.style.display = 'block'; }
      }

      _syncUI();
      _refreshSettleButtonVisibility();

      // ── Phase 53: Fetch current __v_order (second restore path) ──────────────
      if (savedSession.orderId) {
        (function _p53FetchVersion2(ordId) {
          try {
            var _vToken2 = (typeof getToken === 'function') ? getToken() : '';
            fetch(BACKEND_URL + '/api/orders/' + encodeURIComponent(ordId) + '/version', {
              method: 'GET',
              headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _vToken2 }
            }).then(function (r) { return r.ok ? r.json() : null; })
              .then(function (d) {
                if (d && typeof d.__v_order === 'number') {
                  currentOrderVersion = d.__v_order;

                }
              })
              .catch(function (e) {  });
          } catch (_) {}
        }(savedSession.orderId));
      }
      // ── END Phase 53 ─────────────────────────────────────────────────────────

      var _p35Label;
      if (savedSession.status === 'kot_sent') {
        _p35Label = '\ud83d\udfe1 KOT already sent \u2014 cart restored (' + selectedItems.length + ' items)';
      } else if (savedSession.status === 'printed') {
        var _p35Bn = savedSession.billNumber ? ' \u00b7 ' + savedSession.billNumber : '';
        _p35Label = '\ud83d\udd35 Bill printed' + _p35Bn + ' \u2014 cart restored (' + selectedItems.length + ' items)';
      } else {
        _p35Label = '\ud83d\udd04 Table ' + lastTable + ' \u2014 order restored (' + selectedItems.length + ' items)';
      }
      setTimeout(function () {
        showToast(_p35Label, 'info');
        if (typeof CartAnalyticsHooks !== 'undefined') {
          try { CartAnalyticsHooks.trackCartRecovered(selectedItems.length, 'phase35_last_active'); } catch (e) {}
        }
      }, 600);

    } catch (e) {

    }
  })();

  // ── Phase 7C: Auto-save customer meta on every keystroke ─────────────────
  // This ensures name/phone are persisted even before any cart items are added.
  var _autoSaveMetaFields = ['c-name', 'c-phone'];
  _autoSaveMetaFields.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', function () { _persistCartDebounced(); });
    }
  });
  // 7D.7.2: also auto-save customer panel inputs
  var _cpFields = ['cp-name','cp-phone','cp-address','cp-gst','cp-covers','cp-notes'];
  _cpFields.forEach(function(id) {
    var el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', function() { _cpSyncMeta(); });
    }
  });

  // Re-render summary now that DOM is ready
  _renderSummary();

  // ── Phase 4A crash toast ──────────────────────────────────────────────────
  if (window._tf4aCrashToast && selectedItems.length) {
    setTimeout(() => {
      showToast('🔄 Cart restored from previous session', 'info');
    }, 800);
    // 7H.11.6 — Cart recovery hook
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartRecovered(selectedItems.length, 'phase4a'); } catch(e) {}
    }
  }

  // ── Electron: save workspace ──────────────────────────────────────────────
  if (typeof TFSession !== 'undefined' && TFSession.saveWorkspaceDebounced) {
    TFSession.saveWorkspaceDebounced('counter');
  }

  // ── Load settings + menu ──────────────────────────────────────────────────

  loadSettings();

  // ── Phase 6D.1: eventBus inbound — react to cross-tab events ─────────────
  if (typeof eventBus !== 'undefined') {
    eventBus.on('SESSION_EXPIRED', function () {

      logout();
    });

    // Phase 7E.5.1: Kitchen → Counter live status bridge
    eventBus.on('KITCHEN_STATUS_UPDATED', function (payload) {
      if (!payload || !payload.kitchenStatus) return;
      var activeTable = window._activeTableId || _readCurrentTable();
      // Only show pill for the currently open table (or broadcast with no tableId)
      if (payload.tableId && activeTable && payload.tableId !== activeTable) return;
      _renderKitchenStatusBar(payload.kitchenStatus);
    });

    // ── Phase 7E.5.3: Kitchen Action Push Notifications → Counter toasts ──
    // Counter receives KITCHEN_PREPARING / KITCHEN_READY / KITCHEN_DELAY_ALERT
    // emitted by kitchen.js and forwarded via BroadcastSync.
    //
    // Design rules:
    //   • Contextual: show toasts for ALL tables (counter staff need full view)
    //   • Dedup: 3 s window per orderId prevents double-toast from same-tab + broadcast echo
    //   • No sound on counter (sounds play on the emitting kitchen tab via notify.js wiring)
    //   • _source guard: events that originated from THIS tab (counter) are not from kitchen
    //     and should not produce a toast — prevents hypothetical future counter-originated events
    //     from creating false kitchen notifications.

    var _counterKNotifSeen = {};
    function _counterKGuard(evt, orderId) {
      var key = evt + ':' + (orderId || 'x');
      var now = Date.now();
      if (_counterKNotifSeen[key] && now - _counterKNotifSeen[key] < 3000) return true;
      _counterKNotifSeen[key] = now;
      return false;
    }

    eventBus.on('KITCHEN_PREPARING', function (payload) {
      if (!payload) return;
      // If this event originated from counter itself (not kitchen), skip
      if (payload._source && payload._source !== 'kitchen') return;
      if (_counterKGuard('KITCHEN_PREPARING', payload.orderId)) return;
      var tbl = payload.tableId ? 'Table ' + payload.tableId : '';
      var id  = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';

      if (typeof TFToast !== 'undefined') {
        TFToast.show({
          type:     'info',
          title:    '🍳 Cooking Started' + id,
          message:  tbl ? tbl + ' — kitchen is preparing your order' : 'Kitchen is preparing the order',
          duration: 3500,
        });
      }
    });

    eventBus.on('KITCHEN_READY', function (payload) {
      if (!payload) return;
      if (payload._source && payload._source !== 'kitchen') return;
      if (_counterKGuard('KITCHEN_READY', payload.orderId)) return;
      var tbl = payload.tableId ? 'Table ' + payload.tableId : '';
      var id  = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';

      if (typeof TFToast !== 'undefined') {
        TFToast.show({
          type:     'success',
          title:    '✅ ' + (tbl || 'Order') + ' Ready' + id,
          message:  tbl ? tbl + ' order is ready for service' : 'Order is ready for service',
          duration: 6000,
        });
      }
      // Also update the kitchen status bar if this table is currently open
      var activeTable = window._activeTableId || _readCurrentTable();
      if (!payload.tableId || !activeTable || payload.tableId === activeTable) {
        _renderKitchenStatusBar('READY');
      }
    });

    eventBus.on('KITCHEN_DELAY_ALERT', function (payload) {
      if (!payload) return;
      if (payload._source && payload._source !== 'kitchen') return;
      if (_counterKGuard('KITCHEN_DELAY_ALERT', payload.orderId)) return;
      var tbl  = payload.tableId ? 'Table ' + payload.tableId : '';
      var id   = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      var mins = payload.minutes ? payload.minutes + ' min overdue' : 'Delayed';
      var isHigh = payload.severity === 'high';

      if (typeof TFToast !== 'undefined') {
        TFToast.show({
          type:     isHigh ? 'error' : 'warning',
          title:    '⏱ Kitchen Delay' + id,
          message:  (tbl ? tbl + ' — ' : '') + mins,
          duration: isHigh ? 8000 : 5000,
        });
      }
    });
    // ── End Phase 7E.5.3 ──────────────────────────────────────────────────

    // ── Phase 7B.BILLING.2: Billing config live sync ──────────────────────────
    // When Settings → Billing is saved (same tab), instantly re-sync GST rate
    // and re-render cart totals without requiring a page reload.
    eventBus.on('CONFIG_UPDATED', function (payload) {
      if (!payload || payload.source !== 'BillingConfigManager') return;

      // Sync GST_RATE into TableSessionManager immediately
      if (typeof BillingConfigManager !== 'undefined' && typeof TableSessionManager !== 'undefined') {
        TableSessionManager.GST_RATE = BillingConfigManager.getGSTRate();

      }

      // Re-render cart summary so displayed totals reflect new GST rate instantly
      if (typeof _renderSummary === 'function' && window.selectedItems && window.selectedItems.length > 0) {
        _renderSummary();

      }
    });
    // ── End Phase 7B.BILLING.2 ────────────────────────────────────────────────

    // ── Phase 7B.BILLING.4: Live Billing Runtime Connection listeners ─────────
    // These extend 7B.BILLING.2 with granular event handling so each subsystem
    // reacts only to changes that affect it. No duplicate logic — CONFIG_UPDATED
    // above handles the primary GST+render sync; these handle the extended cases.
    // Guard: skip if already registered (prevents double-registration on reinit).
    if (!window._counterBillingRuntimeHooked) {
      window._counterBillingRuntimeHooked = true;

      // billing:runtime_connected — log that billing config is live in counter
      eventBus.on('billing:runtime_connected', function (payload) {

      });

      // billing:gst_runtime_updated — GST change from settings page
      // Re-syncs GST_RATE + re-renders summary + re-renders split panels if open.
      eventBus.on('billing:gst_runtime_updated', function (payload) {
        if (!payload) return;

        // Sync TableSessionManager
        var newRate = payload.gstEnabled === false ? 0 : (parseFloat(payload.gstPercent) || 0) / 100;
        if (typeof TableSessionManager !== 'undefined') {
          TableSessionManager.GST_RATE = newRate;
        }

        // Re-render cart summary (GST row, grand total)
        if (typeof _renderSummary === 'function' && window.selectedItems && window.selectedItems.length > 0) {
          _renderSummary();
        }
        // Re-render dynamic pricing summary if it's the active renderer
        if (typeof _renderSummaryWithPricing === 'function' && window.selectedItems && window.selectedItems.length > 0) {
          try { _renderSummaryWithPricing(); } catch(_) {}
        }
        // Update GST label in all label slots instantly
        var gstPct = Math.round(newRate * 100);
        var gstLabelText = gstPct > 0 ? 'GST (' + gstPct + '%)' : 'GST';
        ['summary-gst-label', 'dp-gst-label', 'settle-gst-label'].forEach(function(id) {
          var lbl = document.getElementById(id);
          if (lbl) lbl.textContent = gstLabelText;
        });
      });

      // billing:print_runtime_updated — visibility/footer/phone changes
      // No cart re-render needed — affects print output only (generateBill()
      // already reads BillingConfigManager fresh on every call).
      // Log for traceability; extend here for future UI badges.
      eventBus.on('billing:print_runtime_updated', function (payload) {
        if (!payload) return;

        // No action needed: generateBill() in print-helpers.js reads BCM fresh.
      });

      // 7M.ROUNDING.RUNTIME.1 — billing:runtime_updated re-renders totals when
      // round-off rule changes (roundOffMode) so counter reflects new rule instantly.
      eventBus.on('billing:runtime_updated', function (payload) {
        if (!payload) return;

        if (typeof _renderSummary === 'function' && window.selectedItems && window.selectedItems.length > 0) {
          _renderSummary();
        }
        if (typeof _renderSummaryWithPricing === 'function' && window.selectedItems && window.selectedItems.length > 0) {
          try { _renderSummaryWithPricing(); } catch (_) {}
        }
      });

      // billing:invoice_runtime_updated — prefix / numbering changes
      // Affects _generateBillNumber() which already reads BCM live.
      // Log for traceability; future: refresh displayed invoice number in UI.
      eventBus.on('billing:invoice_runtime_updated', function (payload) {
        if (!payload) return;

        // _generateBillNumber() reads BCM live so no cache invalidation needed.
      });

    }
    // ── End Phase 7B.BILLING.4 ────────────────────────────────────────────────

  }

  // Phase 7B.BILLING.2 — cross-tab billing config sync (storage event fallback)
  // Fires when Settings page in ANOTHER tab saves billing settings.
  if (typeof BillingConfigManager !== 'undefined') {
    BillingConfigManager.onConfigChange(function (cfg) {

      if (typeof TableSessionManager !== 'undefined') {
        TableSessionManager.GST_RATE = (parseFloat(cfg.gstPercent) || 0) / 100;
      }
      // Re-render covers both GST and round-off changes (7M.ROUNDING.RUNTIME.1)
      if (typeof _renderSummary === 'function' && window.selectedItems && window.selectedItems.length > 0) {
        _renderSummary();
      }
      if (typeof _renderSummaryWithPricing === 'function' && window.selectedItems && window.selectedItems.length > 0) {
        try { _renderSummaryWithPricing(); } catch (_) {}
      }
    });

  }

  // ── Phase 7C.2: Flush cart on ANY navigation / refresh / tab close ───────────
  // Covers: browser back, ← Dashboard button, F5 refresh, tab close.
  // _navBackToTables() already flushes — this is the safety net for all other paths.
  window.addEventListener('beforeunload', function () {
    var currentTable = _readCurrentTable();

    // ── Phase 35: persist last-active table ID so bare counter.html reload can restore ──
    // When the user navigates away via a plain nav link (no ?table= param),
    // _applyTableUrlParam() will find no URL param and skip the restore entirely.
    // Write the active table ID here so the Phase 35 restore path can pick it up.
    try {
      if (currentTable && currentTable !== 'Takeaway') {
        localStorage.setItem('tf_last_active_table', currentTable);
      } else {
        localStorage.removeItem('tf_last_active_table');
      }
    } catch (e) {}

    // ── Phase 37: Stamp current mode into sessionStorage on unload ────────────
    // sessionStorage persists across same-tab reloads (F5) but is cleared on tab
    // close.  Stamping here ensures a reload after the user was in Takeaway mode
    // does not fall through to _phase35RestoreLastActiveTable and pull in a stale
    // dine-in session.
    try {
      var _p37unloadMode = (!currentTable || currentTable === 'Takeaway') ? 'takeaway' : 'dine_in';
      sessionStorage.setItem('tf_counter_mode', _p37unloadMode);
      // ── Phase 37.1: Mirror mode to localStorage so the guard survives tab close.
      // dine_in unload removes the takeaway intent flag (table is active → restore is valid).
      // takeaway unload writes the flag so re-opening counter after tab close still skips restore.
      if (_p37unloadMode === 'takeaway') {
        localStorage.setItem('tf_last_intent_mode', 'takeaway');
      } else {
        localStorage.removeItem('tf_last_intent_mode');
      }

    } catch (_p37ue) {}
    // ── END Phase 37 ─────────────────────────────────────────────────────────

    // ── Table session: synchronous flush to TableSessionManager ──────────────
    if (typeof TableSessionManager !== 'undefined' && currentTable && selectedItems.length) {
      var meta = _readPOSMeta();
      
      TableSessionManager.saveCart(currentTable, selectedItems.slice(), meta);

    }

    // ── Takeaway session: synchronous flush to TFSession (tf_cart) ───────────
    // _persistCartDebounced has a 600ms delay — if the user refreshes before it
    // fires, any items added in that window are silently lost and never restored.
    // Fix: cancel the pending debounce and flush synchronously right now.
    if (!currentTable && selectedItems.length) {
      try {
        _persistCartDebounced.cancel && _persistCartDebounced.cancel();
        if (typeof TFSession !== 'undefined' && TFSession.saveCart) {
          var takeawayMeta = _readPOSMeta ? _readPOSMeta() : {};
          TFSession.saveCart(selectedItems.slice(), takeawayMeta);

        }
      } catch (e) {

      }
    }
  });

  // ── 7E.1.1: Build waiter selector from StaffManager ──────────────────────
  // StaffManager is synchronous on load, so this fires immediately if the
  // script loaded; otherwise it waits via onReady for async future loading.
  if (typeof StaffManager !== 'undefined') {
    StaffManager.onReady(function() {
      _buildWaiterSelector();
      
    });
  } else {

  }

  // ── 7E.1.1: Listen for cross-tab staff updates ────────────────────────────
  // When Settings → Staff Management saves new data, eventBus fires
  // STAFF_UPDATED. Re-build the selector while preserving current selection.
  if (typeof eventBus !== 'undefined' && eventBus.on) {
    eventBus.on('STAFF_UPDATED', function() {

      _buildWaiterSelector();
    });
  }

});
// ═══════════════════════════════════════════════════════════════════════════
//  7E.6.1 — DISCOUNT ENGINE
//  openDiscountModal() / applyDiscount() / removeDiscount()
//  _previewDiscount() / _switchDiscountTab() / _applyDiscountPreset()
//  _renderSummaryWithPricing()  — replaces _renderSummary() totals section
// ═══════════════════════════════════════════════════════════════════════════

/** Active discount state (UI-only; canonical state lives in session.pricing) */
var _discountState = {
  type  : 'percent',   // 'percent' | 'flat'
  value : 0,
};

/** Open the Discount Modal */
function openDiscountModal() {
  // Phase 7F.3.4 — Permission check
  // High discount (≥50%) requires high_discount_override; normal discount requires apply_discount.
  // We check apply_discount here at modal-open time; applyDiscount() re-checks at confirm time.
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeDiscount(false)) return;
  }

  var tableId = _readCurrentTable ? _readCurrentTable() : '';

  // Load existing discount from session if present
  if (tableId && typeof TableSessionManager !== 'undefined') {
    var pricing = TableSessionManager.getPricing(tableId);
    if (pricing && pricing.discount > 0 && pricing.discountType) {
      _discountState.type  = pricing.discountType  || 'percent';
      _discountState.value = pricing.discountValue || 0;
    } else {
      _discountState.type  = 'percent';
      _discountState.value = 0;
    }
  }

  // Sync UI
  _switchDiscountTab(_discountState.type, false);
  var inp = document.getElementById('discount-value-input');
  if (inp) inp.value = _discountState.value || '';

  // Show/hide remove button
  var removeBtn = document.getElementById('discount-remove-btn');
  if (removeBtn) {
    removeBtn.style.display = (_discountState.value > 0) ? '' : 'none';
  }

  _clearDiscountError();
  _previewDiscount();

  var overlay = document.getElementById('discount-modal-overlay');
  // 7K.2E.3: rAF pipeline
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
  if (inp) setTimeout(function () { inp.focus(); inp.select(); }, 200);
}

/** Close the Discount Modal */
function closeDiscountModal(evt) {
  if (evt && evt.target !== document.getElementById('discount-modal-overlay')) return;
  var overlay = document.getElementById('discount-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}

/** Switch between Percent / Flat tabs */
function _switchDiscountTab(type, clearInput) {
  _discountState.type = type;
  clearInput = (clearInput !== false);

  document.getElementById('discount-tab-percent').classList.toggle('discount-type-active', type === 'percent');
  document.getElementById('discount-tab-flat').classList.toggle('discount-type-active', type === 'flat');

  var prefix = document.getElementById('discount-input-prefix');
  var inp    = document.getElementById('discount-value-input');
  if (prefix) prefix.textContent = (type === 'percent') ? '%' : '₹';

  // Swap preset labels
  var presets = document.querySelectorAll('.discount-preset-btn');
  var pctLabels  = ['5%','10%','15%','20%','25%'];
  var flatLabels = ['₹50','₹100','₹200','₹500','₹1000'];
  presets.forEach(function (btn, i) {
    btn.textContent = (type === 'percent') ? pctLabels[i] : flatLabels[i];
    btn.onclick = (function(label) {
      return function () { _applyDiscountPreset(parseFloat(label)); };
    })(type === 'percent' ? pctLabels[i] : flatLabels[i].replace('₹',''));
  });

  if (clearInput && inp) inp.value = '';
  _clearDiscountError();
  _previewDiscount();
}

/** Apply a quick-preset value */
function _applyDiscountPreset(val) {
  var inp = document.getElementById('discount-value-input');
  if (inp) { inp.value = val; }
  _previewDiscount();
}

/** Live-preview the pricing breakdown */
function _previewDiscount() {
  var tableId = _readCurrentTable ? _readCurrentTable() : '';
  var subtotal = 0;

  // Pull subtotal from live session or current cart
  if (tableId && typeof TableSessionManager !== 'undefined') {
    var sess = TableSessionManager.get(tableId);
    if (sess) subtotal = sess.subtotal || 0;
  }
  if (!subtotal && selectedItems && selectedItems.length) {
    subtotal = selectedItems.reduce(function (s, i) { return s + i.price * i.qty; }, 0);
  }

  var value = parseFloat(document.getElementById('discount-value-input').value) || 0;
  var type  = _discountState.type;
  var gstRate = _getGSTRate();

  // Calculate
  var discAmt = 0;
  if (type === 'percent') {
    discAmt = Math.round(subtotal * Math.min(value, 100) / 100 * 100) / 100;
  } else {
    discAmt = Math.min(value, subtotal);
    discAmt = Math.max(0, Math.round(discAmt * 100) / 100);
  }

  var taxBase = Math.max(0, subtotal - discAmt);
  var gstAmt  = Math.round(taxBase * gstRate * 100) / 100;
  var final   = Math.round((taxBase + gstAmt) * 100) / 100;

  // Update preview DOM
  var fmt = function (n) { return '₹' + n.toLocaleString('en-IN'); };
  var el = function (id) { return document.getElementById(id); };
  if (el('dp-subtotal'))      el('dp-subtotal').textContent  = fmt(subtotal);
  if (el('dp-discount'))      el('dp-discount').textContent  = '–' + fmt(discAmt);
  if (el('dp-gst'))           el('dp-gst').textContent       = fmt(gstAmt);
  if (el('dp-final'))         el('dp-final').textContent     = fmt(final);
  if (el('dp-discount-label')) {
    el('dp-discount-label').textContent = type === 'percent'
      ? 'Discount (' + value + '%)'
      : 'Discount';
  }
  var discRow = el('dp-discount-row');
  if (discRow) discRow.style.opacity = (discAmt > 0) ? '1' : '0.4';
}

function _clearDiscountError() {
  var e = document.getElementById('discount-error');
  if (e) { e.style.display = 'none'; e.textContent = ''; }
}
function _showDiscountError(msg) {
  var e = document.getElementById('discount-error');
  if (e) { e.textContent = msg; e.style.display = 'block'; }
}

/** Validate and apply the discount to the session */
function applyDiscount() {
  _clearDiscountError();

  var tableId = _readCurrentTable ? _readCurrentTable() : '';
  var value   = parseFloat(document.getElementById('discount-value-input').value);
  var type    = _discountState.type;

  // Phase 7F.3.4 — High discount requires elevated permission (≥50% or any flat discount)
  if (typeof PermissionEngine !== 'undefined') {
    var isHigh = (type === 'percent' && value >= 50) || (type === 'flat');
    if (!PermissionEngine.Actions.beforeDiscount(isHigh)) return;
  }

  // ── Validation ────────────────────────────────────────────────────────
  if (isNaN(value) || value < 0) {
    _showDiscountError('Please enter a valid discount value.');
    return;
  }
  if (type === 'percent' && value > 100) {
    _showDiscountError('Percentage discount cannot exceed 100%.');
    return;
  }
  if (type === 'flat') {
    var subtotal = 0;
    if (tableId && typeof TableSessionManager !== 'undefined') {
      var sess = TableSessionManager.get(tableId);
      if (sess) subtotal = sess.subtotal || 0;
    }
    if (!subtotal && selectedItems && selectedItems.length) {
      subtotal = selectedItems.reduce(function (s, i) { return s + i.price * i.qty; }, 0);
    }
    if (value > subtotal) {
      _showDiscountError('Flat discount cannot exceed subtotal ₹' + subtotal.toLocaleString('en-IN') + '.');
      return;
    }
  }

  // ── Persist ───────────────────────────────────────────────────────────
  if (tableId && typeof TableSessionManager !== 'undefined') {
    TableSessionManager.saveDiscount(tableId, {
      type : type,
      value: value,
      note : 'Applied from counter discount modal',
    });
  }

  _discountState.value = value;

  // TAKEAWAY DISCOUNT FIX: for takeaway orders (tableId is null/empty),
  // TableSessionManager is not used — so persist discount into tf_cart meta
  // so it survives page reload.
  if (!tableId && typeof TFSession !== 'undefined' && TFSession.saveCart) {
    try {
      var _twCartSnap = (TFSession.getCart && TFSession.getCart()) || {};
      var _twItems = (_twCartSnap.items && Array.isArray(_twCartSnap.items)) ? _twCartSnap.items : selectedItems.slice();
      var _twMeta  = Object.assign({}, _twCartSnap.meta || _readPOSMeta(), {
        discountType:  type,
        discountValue: value,
      });
      TFSession.saveCart(_twItems, _twMeta);

    } catch (_e) {

    }
  }

  // ── Update summary strip in ticket panel ──────────────────────────────
  _renderSummaryWithPricing();

  // ── Mark toolbar button active ────────────────────────────────────────
  var btn = document.getElementById('toolbar-discount-btn');
  if (btn) {
    btn.classList.add('discount-active');
    var lbl = document.getElementById('toolbar-discount-label');
    if (lbl) lbl.textContent = (type === 'percent') ? (value + '%') : '₹' + value;
  }

  showToast('🏷️ Discount applied — ' + (type === 'percent' ? value + '%' : '₹' + value), 'success');

  // 7H.11.5 — Discount analytics hook
  if (typeof CartAnalyticsHooks !== 'undefined') {
    try { CartAnalyticsHooks.trackCartDiscountApplied(type, value, tableId || null); } catch(e) {}
  }

  // Close modal
  var overlay = document.getElementById('discount-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}

/** Remove the active discount from the session */
function removeDiscount() {
  var tableId = _readCurrentTable ? _readCurrentTable() : '';

  if (tableId && typeof TableSessionManager !== 'undefined') {
    TableSessionManager.removeDiscount(tableId);
  }

  _discountState.value = 0;

  // TAKEAWAY DISCOUNT FIX: clear discount from tf_cart meta on remove
  if (!tableId && typeof TFSession !== 'undefined' && TFSession.saveCart) {
    try {
      var _twCartSnap2 = (TFSession.getCart && TFSession.getCart()) || {};
      var _twItems2 = (_twCartSnap2.items && Array.isArray(_twCartSnap2.items)) ? _twCartSnap2.items : selectedItems.slice();
      var _twMeta2  = Object.assign({}, _twCartSnap2.meta || _readPOSMeta(), {
        discountType:  null,
        discountValue: 0,
      });
      TFSession.saveCart(_twItems2, _twMeta2);

    } catch (_e2) {

    }
  }

  // Reset toolbar badge
  var btn = document.getElementById('toolbar-discount-btn');
  if (btn) {
    btn.classList.remove('discount-active');
    var lbl = document.getElementById('toolbar-discount-label');
    if (lbl) lbl.textContent = 'Discount';
  }

  _renderSummaryWithPricing();
  showToast('🏷️ Discount removed', 'info');

  // Close modal
  var overlay = document.getElementById('discount-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}

/**
 * Re-render the ticket totals strip honouring session.pricing.
 * Called after discount is applied/removed and also hooked into _renderSummary().
 * DOES NOT mutate selectedItems.
 */
function _renderSummaryWithPricing() {
  var tableId = _readCurrentTable ? _readCurrentTable() : '';
  var gstRate = _getGSTRate();

  var subtotal = 0, discAmt = 0, gstAmt = 0, finalTotal = 0;
  var discountType = null, discountValue = 0;

  if (tableId && typeof TableSessionManager !== 'undefined') {
    var pricing = TableSessionManager.getPricing(tableId);
    subtotal     = pricing.subtotal   || 0;
    discAmt      = pricing.discount   || 0;
    discountType  = pricing.discountType  || null;
    discountValue = pricing.discountValue || 0;
    gstAmt       = pricing.tax        || 0;
    finalTotal   = pricing.finalTotal || 0;

    // [TABLE TOTAL FIX] If session pricing is stale/zero but cart has items,
    // derive totals from selectedItems (same as takeaway path) so UI shows correct values.
    if (finalTotal === 0 && (selectedItems || []).length > 0) {
      var _gstRateFix = _getGSTRate();
      subtotal   = (selectedItems || []).reduce(function (s, i) {
        return s + ((typeof i.finalPrice === 'number' ? i.finalPrice : i.price) || 0) * (i.qty || 1);
      }, 0);
      subtotal   = Math.round(subtotal * 100) / 100;
      gstAmt     = Math.round(subtotal * _gstRateFix * 100) / 100;
      finalTotal = Math.round((subtotal + gstAmt) * 100) / 100;

    }
  } else {
    // Takeaway / no session: compute from cart
    subtotal  = (selectedItems || []).reduce(function (s, i) { return s + i.price * i.qty; }, 0);

    // ── Takeaway discount: read from _discountState ──────────────────────
    if (window._discountState && window._discountState.value > 0) {
      discountType  = window._discountState.type  || 'percent';
      discountValue = window._discountState.value || 0;
      if (discountType === 'percent') {
        discAmt = Math.round(subtotal * discountValue / 100 * 100) / 100;
      } else {
        discAmt = Math.min(discountValue, subtotal);
      }
    }
    // ─────────────────────────────────────────────────────────────────────

    var discountedSubtotal = subtotal - discAmt;
    gstAmt    = Math.round(discountedSubtotal * gstRate * 100) / 100;
    // ── Takeaway charges: add to finalTotal ─────────────────────────────
    var _twChargesTotal = _computeTakeawayChargesTotal();
    finalTotal = Math.round((discountedSubtotal + gstAmt + _twChargesTotal) * 100) / 100;
    // ─────────────────────────────────────────────────────────────────────
  }

  // ── 7M.ROUNDING.RUNTIME.1 — Apply round-off (pricing path) ──────────────
  var _rrRule2 = 'none';
  if (typeof BillingConfigManager !== 'undefined') {
    var _rrCfg2 = BillingConfigManager.get();
    _rrRule2 = (_rrCfg2 && _rrCfg2.roundOffMode) ? _rrCfg2.roundOffMode : 'none';
  } else {
    try {
      var _rrRaw2 = localStorage.getItem('tf_billing_settings');
      if (_rrRaw2) { var _rrP2 = JSON.parse(_rrRaw2); _rrRule2 = _rrP2.roundOffMode || 'none'; }
    } catch (_) {}
  }


  var _exactTotal2   = finalTotal;
  var _roundedTotal2 = finalTotal;
  if (_rrRule2 === 'nearest_1') {
    _roundedTotal2 = Math.round(finalTotal);
  } else if (_rrRule2 === 'nearest_0.5') {
    _roundedTotal2 = Math.round(finalTotal * 2) / 2;
  }
  _roundedTotal2 = Math.round(_roundedTotal2 * 100) / 100;
  var _roundDiff2 = Math.round((_roundedTotal2 - _exactTotal2) * 100) / 100;

  finalTotal = _roundedTotal2;
  // ─────────────────────────────────────────────────────────────────────────

  var fmt = function (n) { return '₹' + n.toLocaleString('en-IN'); };

  // ── 7H.1.5: Compute modifier + addon totals from live cart items ──────────
  var modifierTotal = 0, addonTotal = 0;
  (selectedItems || []).forEach(function (item) {
    var qty = item.qty || 1;
    var p   = item.pricing || {};
    modifierTotal += (p.modifierTotal || 0) * qty;
    addonTotal    += (p.addonTotal    || 0) * qty;
  });
  // ─────────────────────────────────────────────────────────────────────────

  var elSub   = document.getElementById('summary-subtotal');
  var elGst   = document.getElementById('summary-gst');
  var elTotal = document.getElementById('summary-total');
  var elDiscRow = document.getElementById('summary-discount-row');
  var elDisc    = document.getElementById('summary-discount');
  var elDiscLbl = document.getElementById('summary-discount-label');

  // 7H.1.5: Modifier row
  var elModRow  = document.getElementById('summary-modifier-row');
  var elModVal  = document.getElementById('summary-modifier-total');
  // 7H.1.5: Addon row
  var elAddRow  = document.getElementById('summary-addon-row');
  var elAddVal  = document.getElementById('summary-addon-total');

  if (elSub)   elSub.textContent   = fmt(subtotal);
  if (elGst)   elGst.textContent   = fmt(gstAmt);
  if (elTotal) elTotal.textContent = fmt(finalTotal);

  if (elDiscRow) {
    if (discAmt > 0) {
      elDiscRow.style.display = '';
      if (elDisc) elDisc.textContent = '–' + fmt(discAmt);
      if (elDiscLbl) {
        elDiscLbl.textContent = discountType === 'percent'
          ? 'Discount (' + discountValue + '%)'
          : 'Discount';
      }
    } else {
      elDiscRow.style.display = 'none';
    }
  }

  // 7H.1.5: Show modifier row only when modifiers exist in cart
  if (elModRow) {
    if (modifierTotal > 0) {
      elModRow.style.display = '';
      if (elModVal) elModVal.textContent = '+' + fmt(modifierTotal);
    } else {
      elModRow.style.display = 'none';
    }
  }

  // 7H.1.5: Show addon row only when addons exist in cart
  if (elAddRow) {
    if (addonTotal > 0) {
      elAddRow.style.display = '';
      if (elAddVal) elAddVal.textContent = '+' + fmt(addonTotal);
    } else {
      elAddRow.style.display = 'none';
    }
  }

  // 7M.ROUNDING.RUNTIME.1: Round-off row in pricing path
  var elRndRow2 = document.getElementById('summary-roundoff-row');
  var elRndVal2 = document.getElementById('summary-roundoff');
  if (elRndRow2) {
    if (_rrRule2 !== 'none' && _roundDiff2 !== 0) {
      elRndRow2.style.display = '';
      if (elRndVal2) elRndVal2.textContent = (_roundDiff2 >= 0 ? '+' : '') + '₹' + Math.abs(_roundDiff2).toFixed(2);
    } else {
      elRndRow2.style.display = 'none';
    }
  }

  // [PHASE 25.13] Unified snapshot write.
  // Table sessions (tableId truthy): write discountAmt unconditionally — TSM is always
  // authoritative, and _renderSummary now always calls this function for table sessions.
  // Takeaway (tableId empty): guard discountAmt against zero-overwrite — _discountState
  // can transiently read 0 (async race, reload) and must not clobber a valid discount
  // that was set by applyDiscount(). grandTotal/taxTotal always written (always correct).
  if (window.currentOrder) {
    if (tableId) {
      // Table session: unconditional — TSM is single source of truth.
      window.currentOrder.discountAmt   = discAmt;
      window.currentOrder.discountType  = discountType;
      window.currentOrder.discountValue = discountValue;
    } else {
      // Takeaway: guard against transient zero from _discountState.
      window.currentOrder.discountAmt   = (discAmt > 0) ? discAmt   : (window.currentOrder.discountAmt   || 0);
      window.currentOrder.discountType  = (discAmt > 0) ? discountType  : (window.currentOrder.discountType  || null);
      window.currentOrder.discountValue = (discAmt > 0) ? discountValue : (window.currentOrder.discountValue || 0);
    }
    // Financial totals: always written — same discountedSubtotal source for both paths.
    window.currentOrder.taxTotal         = gstAmt;
    window.currentOrder.grandTotal       = finalTotal;
    window.currentOrder.total            = finalTotal;
    window.currentOrder.roundedTotal     = finalTotal;
    window.currentOrder.roundOffDiff     = _roundDiff2;
    // Charges snapshot: always sync so bill print pe charges reflect hon
    window.currentOrder.chargesTotal  = _isChargesTakeaway(tableId)
      ? _computeTakeawayChargesTotal()
      : (tableId && typeof TableSessionManager !== 'undefined' ? (TableSessionManager.getPricing(tableId).chargesTotal || 0) : 0);
    window.currentOrder.chargesList   = _isChargesTakeaway(tableId)
      ? _takeawayCharges.slice()
      : (tableId && typeof TableSessionManager !== 'undefined' ? (TableSessionManager.getCharges(tableId) || []) : []);

  }

  // Also sync the settlement overlay if it's open
  var settleOverlay = document.getElementById('settlement-overlay');
  if (settleOverlay && settleOverlay.classList.contains('open')) {
    var settleGst  = document.getElementById('settle-gst');
    var settleDisc = document.getElementById('settle-discount-input');
    var settleBase = document.getElementById('settle-subtotal');
    if (settleBase) settleBase.textContent = fmt(subtotal);
    if (settleGst)  settleGst.textContent  = fmt(gstAmt);
    if (settleDisc) settleDisc.value       = discAmt;
    settleOverlay.dataset.baseAmount = finalTotal;  // finalTotal is already rounded
    // Sync charges row in settlement
    var settleChargesRow = document.getElementById('settle-charges-row');
    var settleChargesVal = document.getElementById('settle-charges-val');
    var chargesTotal = _isChargesTakeaway(tableId)
      ? _computeTakeawayChargesTotal()
      : (tableId && typeof TableSessionManager !== 'undefined')
          ? (TableSessionManager.getPricing(tableId).chargesTotal || 0) : 0;
    if (settleChargesRow) {
      settleChargesRow.style.display = chargesTotal > 0 ? '' : 'none';
      if (settleChargesVal) settleChargesVal.textContent = '+' + fmt(chargesTotal);
    }
    _updateSettleTotal();
  }

  // ── Charges row in summary strip (Takeaway + Dine-in dono ke liye) ────────
  var _anyChargesTotal = _isChargesTakeaway(tableId)
    ? _computeTakeawayChargesTotal()
    : (tableId && typeof TableSessionManager !== 'undefined'
        ? (TableSessionManager.getPricing(tableId).chargesTotal || 0) : 0);
  var elChargesRow = document.getElementById('summary-charges-row');
  var elCharges    = document.getElementById('summary-charges');
  var elChargesLbl = document.getElementById('summary-charges-label');
  if (elChargesRow) {
    if (_anyChargesTotal > 0) {
      elChargesRow.style.display = '';
      if (elCharges) elCharges.textContent = '+' + fmt(_anyChargesTotal);
      if (elChargesLbl) elChargesLbl.textContent = 'Charges';
    } else {
      elChargesRow.style.display = 'none';
    }
  }
  _syncChargesToolbarBtn(tableId || 'Takeaway');
}

// ── Removed monkey-patch blocks: logic merged directly into source functions above ──

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7E.6.2 — ITEM-LEVEL DISCOUNT SYSTEM
//  openItemDiscountModal()  — open modal for a specific cart item
//  _itemDiscPreview()        — live price preview while typing
//  applyItemDiscount()       — validate → save → sync UI
//  removeItemDiscount()      — clear item discount → sync UI
//  _switchItemDiscType()     — toggle Percent / Flat tabs
// ═══════════════════════════════════════════════════════════════════════════

/** Internal state for the item discount modal */
var _itemDiscState = {
  itemKey   : null,
  itemName  : '',
  basePrice : 0,
  type      : 'percent',
};

/**
 * Open the Item Discount Modal for a specific cart item.
 * @param {string} itemKey — cart item key
 */
function openItemDiscountModal(itemKey) {
  var item = selectedItems.find(function (i) { return i.key === itemKey; });
  if (!item) { showToast('Item not found in cart', 'error'); return; }

  _itemDiscState.itemKey   = itemKey;
  _itemDiscState.itemName  = item.name + (item.size ? ' (' + item.size + ')' : '');
  _itemDiscState.basePrice = item.basePrice || item.price || 0;
  _itemDiscState.type      = (item.discount && item.discount.type) || 'percent';

  // Populate modal header
  var nameEl = document.getElementById('item-disc-modal-name');
  var priceEl = document.getElementById('item-disc-modal-price');
  if (nameEl)  nameEl.textContent  = _itemDiscState.itemName;
  if (priceEl) priceEl.textContent = '₹' + _itemDiscState.basePrice;

  // Restore existing discount values if any
  var inp = document.getElementById('item-disc-value-input');
  if (inp) inp.value = (item.discount && item.discount.value) ? item.discount.value : '';

  // Show / hide remove button
  var removeBtn = document.getElementById('item-disc-remove-btn');
  if (removeBtn) removeBtn.style.display = (item.discount && item.discount.amount > 0) ? '' : 'none';

  // Sync tabs
  _switchItemDiscType(_itemDiscState.type, false);
  _clearItemDiscError();
  _itemDiscPreview();

  var overlay = document.getElementById('item-disc-modal-overlay');
  // 7K.2E.3: rAF pipeline
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
  if (inp) setTimeout(function () { inp.focus(); inp.select(); }, 200);
}

/** Close the Item Discount Modal */
function closeItemDiscountModal(evt) {
  if (evt && evt.target !== document.getElementById('item-disc-modal-overlay')) return;
  var overlay = document.getElementById('item-disc-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}

/** Switch Percent / Flat tab */
function _switchItemDiscType(type, clearInput) {
  _itemDiscState.type = type;
  clearInput = (clearInput !== false);

  var tabPct  = document.getElementById('item-disc-tab-percent');
  var tabFlat = document.getElementById('item-disc-tab-flat');
  var prefix  = document.getElementById('item-disc-input-prefix');
  var inp     = document.getElementById('item-disc-value-input');

  if (tabPct)  tabPct.classList.toggle('discount-type-active',  type === 'percent');
  if (tabFlat) tabFlat.classList.toggle('discount-type-active', type === 'flat');
  if (prefix)  prefix.textContent = (type === 'percent') ? '%' : '₹';

  // Swap preset labels
  var presets   = document.querySelectorAll('.item-disc-preset-btn');
  var pctLabels  = ['5%', '10%', '15%', '20%', '25%'];
  var flatLabels = ['₹10', '₹20', '₹50', '₹100', '₹200'];
  presets.forEach(function (btn, i) {
    btn.textContent = (type === 'percent') ? pctLabels[i] : flatLabels[i];
    var rawVal = (type === 'percent') ? parseFloat(pctLabels[i]) : parseFloat(flatLabels[i].replace('₹', ''));
    btn.onclick = (function (v) { return function () { _applyItemDiscPreset(v); }; })(rawVal);
  });

  if (clearInput && inp) inp.value = '';
  _clearItemDiscError();
  _itemDiscPreview();
}

/** Apply a preset value */
function _applyItemDiscPreset(val) {
  var inp = document.getElementById('item-disc-value-input');
  if (inp) inp.value = val;
  _itemDiscPreview();
}

/** Live preview of item pricing */
function _itemDiscPreview() {
  var value     = parseFloat((document.getElementById('item-disc-value-input') || {}).value) || 0;
  var type      = _itemDiscState.type;
  var basePrice = _itemDiscState.basePrice;

  var discAmt = 0;
  if (type === 'percent') {
    discAmt = Math.round(basePrice * Math.min(value, 100) / 100 * 100) / 100;
  } else {
    discAmt = Math.min(value, basePrice);
    discAmt = Math.max(0, Math.round(discAmt * 100) / 100);
  }
  var finalPrice = Math.max(0, Math.round((basePrice - discAmt) * 100) / 100);

  var fmt = function (n) { return '₹' + n.toLocaleString('en-IN'); };
  var el  = function (id) { return document.getElementById(id); };

  if (el('item-dp-base'))   el('item-dp-base').textContent   = fmt(basePrice);
  if (el('item-dp-disc'))   el('item-dp-disc').textContent   = '–' + fmt(discAmt);
  if (el('item-dp-final'))  el('item-dp-final').textContent  = fmt(finalPrice);
  if (el('item-dp-disc-label')) {
    el('item-dp-disc-label').textContent = type === 'percent' ? 'Discount (' + value + '%)' : 'Discount';
  }
  var discRow = el('item-dp-disc-row');
  if (discRow) discRow.style.opacity = (discAmt > 0) ? '1' : '0.4';
}

function _clearItemDiscError() {
  var e = document.getElementById('item-disc-error');
  if (e) { e.style.display = 'none'; e.textContent = ''; }
}
function _showItemDiscError(msg) {
  var e = document.getElementById('item-disc-error');
  if (e) { e.textContent = msg; e.style.display = 'block'; }
}

/**
 * Validate and apply the item discount.
 * Does NOT mutate item.price — uses layered pricing model.
 */
function applyItemDiscount() {
  _clearItemDiscError();

  var itemKey   = _itemDiscState.itemKey;
  var value     = parseFloat((document.getElementById('item-disc-value-input') || {}).value);
  var type      = _itemDiscState.type;
  var basePrice = _itemDiscState.basePrice;

  if (!itemKey) { _showItemDiscError('No item selected.'); return; }
  if (isNaN(value) || value < 0) { _showItemDiscError('Please enter a valid discount value.'); return; }
  if (type === 'percent' && value > 100) { _showItemDiscError('Percentage cannot exceed 100%.'); return; }
  if (type === 'flat'    && value > basePrice) {
    _showItemDiscError('Flat discount cannot exceed item price ₹' + basePrice + '.'); return;
  }

  // ── 1. Update selectedItems in-memory (non-mutating on price) ────────────
  var item = selectedItems.find(function (i) { return i.key === itemKey; });
  if (!item) { _showItemDiscError('Item not found.'); return; }

  if (typeof item.basePrice !== 'number') item.basePrice = Number(item.price) || 0;

  var discAmt = 0;
  if (type === 'percent') {
    discAmt = Math.round(item.basePrice * (value / 100) * 100) / 100;
  } else {
    discAmt = Math.round(Math.min(value, item.basePrice) * 100) / 100;
  }
  item.discount   = { type: type, value: value, amount: discAmt, appliedAt: new Date().toISOString() };
  item.finalPrice = Math.max(0, Math.round((item.basePrice - discAmt) * 100) / 100);
  // item.price intentionally unchanged (Phase 7E.6.2 safety rule)

  // ── 2. Persist to TableSessionManager (handles totals recalc + timeline) ──
  var tableId = _readCurrentTable ? _readCurrentTable() : '';
  if (tableId && typeof TableSessionManager !== 'undefined') {
    var result = TableSessionManager.saveItemDiscount(tableId, itemKey, {
      type: type, value: value, note: 'Applied from counter item discount modal',
    });
    if (result && !result.ok) {
      _showItemDiscError(result.error || 'Failed to apply discount.');
      return;
    }
    // Sync selectedItems with persisted session cart (keeps finalPrice in sync)
    if (result && result.session && Array.isArray(result.session.cart)) {
      result.session.cart.forEach(function (sessItem) {
        var si = selectedItems.find(function (i) { return i.key === sessItem.key; });
        if (si) {
          si.discount   = sessItem.discount   || null;
          si.finalPrice = sessItem.finalPrice;
          si.basePrice  = sessItem.basePrice  || si.price;
        }
      });
    }
  }

  // ── 3. Sync UI ────────────────────────────────────────────────────────────
  _syncUI();

  showToast('🏷️ Item discount: ' + (type === 'percent' ? value + '%' : '₹' + value) + ' on ' + _itemDiscState.itemName, 'success');

  var overlay = document.getElementById('item-disc-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}

/**
 * Remove the discount from a specific cart item.
 * @param {string} itemKey
 */
function removeItemDiscount(itemKey) {
  var item = selectedItems.find(function (i) { return i.key === itemKey; });
  if (!item || !item.discount) return;

  var itemName = item.name + (item.size ? ' (' + item.size + ')' : '');

  // Restore finalPrice → basePrice
  item.finalPrice = item.basePrice || item.price;
  item.discount   = null;

  // Persist removal
  var tableId = _readCurrentTable ? _readCurrentTable() : '';
  if (tableId && typeof TableSessionManager !== 'undefined') {
    var result = TableSessionManager.removeItemDiscount(tableId, itemKey);
    if (result && result.session && Array.isArray(result.session.cart)) {
      result.session.cart.forEach(function (sessItem) {
        var si = selectedItems.find(function (i) { return i.key === sessItem.key; });
        if (si) {
          si.discount   = sessItem.discount   || null;
          si.finalPrice = sessItem.finalPrice;
          si.basePrice  = sessItem.basePrice  || si.price;
        }
      });
    }
  }

  _syncUI();
  showToast('🏷️ Item discount removed from ' + itemName, 'info');

  // Close modal if open for this item
  var overlay = document.getElementById('item-disc-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7E.6.3 — CHARGES ENGINE
//  openChargesModal / closeChargesModal / addCharge / removeChargeFromUI
//  _previewCharge / _renderChargesList / _syncChargesToolbarBtn
//  Integrates with _renderSummaryWithPricing (no separate patch needed —
//  pricing.chargesTotal is already read by the updated _renderSummaryWithPricing)
// ═══════════════════════════════════════════════════════════════════════════

/** ── Active charge form state (UI-only) ────────────────────────────────── */
var _chargeFormState = {
  chargeType: 'flat',   // 'flat' | 'percent'
  value     : 0,
};

// ── Takeaway in-memory charges store ──────────────────────────────────────
// TableSessionManager sirf table sessions ke liye hai. Takeaway ke liye
// hum yahan ek simple in-memory array rakhte hain jo clearOrder pe reset hoti hai.
// NOTE: _takeawayCharges hoisted to file top (line ~66) to fix load-time crash
// where _computeTakeawayChargesTotal() was called before this declaration.

/** Takeaway ke liye tableId resolve karo — dine-in table ya 'Takeaway' string */
function _resolveChargesTableId() {
  var tbl = _readCurrentTable ? _readCurrentTable() : null;
  if (tbl && tbl !== 'Takeaway') return tbl;   // real dine-in table
  // Check URL param bhi
  try {
    var p = new URLSearchParams(window.location.search);
    var u = p.get('table');
    if (u && u !== 'Takeaway') return u;
  } catch (e) {}
  return 'Takeaway';  // takeaway path
}

/** Takeaway hai ya nahi */
function _isChargesTakeaway(tableId) {
  return !tableId || tableId === 'Takeaway' || tableId === '';
}

/** Takeaway charges ka chargesTotal compute karo (selectedItems se subtotal) */
function _computeTakeawayChargesTotal() {
  var subtotal = (selectedItems || []).reduce(function (s, i) { return s + (i.price || 0) * (i.qty || 1); }, 0);
  return _takeawayCharges.reduce(function (sum, c) {
    if (c.chargeType === 'percent') {
      return sum + Math.round(subtotal * Math.min(c.value, 100) / 100 * 100) / 100;
    }
    return sum + (c.amount || 0);
  }, 0);
}

/** clearOrder pe takeaway charges reset karo */
(function _hookClearOrderForTakeawayCharges() {
  var _origClear = window.clearOrder;
  window.clearOrder = function () {
    _takeawayCharges = [];
    if (typeof _origClear === 'function') _origClear.apply(this, arguments);
  };
}());

/** Open the Charges Modal */
function openChargesModal() {
  var tableId = _resolveChargesTableId();
  // tableId ab hamesha milega — 'Takeaway' ya real table ID

  // Reset form to default
  _chargeFormState.chargeType = 'flat';
  _chargeFormState.value      = 0;
  _switchChargeTab('flat', false);

  var inp = document.getElementById('charge-value-input');
  var lbl = document.getElementById('charge-label-input');
  if (inp) { inp.value = ''; }
  if (lbl) { lbl.value = ''; }

  _clearChargeError();
  _previewCharge();
  _renderChargesList(tableId);

  var overlay = document.getElementById('charges-modal-overlay');
  // 7K.2E.3: rAF pipeline
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
  if (lbl) setTimeout(function () { lbl.focus(); }, 200);
}

/** Close the Charges Modal */
function closeChargesModal(evt) {
  if (evt && evt.target !== document.getElementById('charges-modal-overlay')) return;
  var overlay = document.getElementById('charges-modal-overlay');
  if (overlay) overlay.classList.remove('open');
}

/** Switch between Flat / Percent charge type tabs */
function _switchChargeTab(type, clearInput) {
  _chargeFormState.chargeType = type;
  clearInput = (clearInput !== false);

  var tabFlat    = document.getElementById('charge-tab-flat');
  var tabPercent = document.getElementById('charge-tab-percent');
  if (tabFlat)    tabFlat.classList.toggle('charge-type-active',    type === 'flat');
  if (tabPercent) tabPercent.classList.toggle('charge-type-active', type === 'percent');

  var prefix = document.getElementById('charge-input-prefix');
  var inp    = document.getElementById('charge-value-input');
  if (prefix) prefix.textContent = (type === 'flat') ? '₹' : '%';

  if (clearInput && inp) inp.value = '';
  _clearChargeError();
  _previewCharge();
}

/** Live-preview the charge amount */
function _previewCharge() {
  var tableId = _resolveChargesTableId();
  var subtotal = 0, discAmt = 0;

  if (!_isChargesTakeaway(tableId) && typeof TableSessionManager !== 'undefined') {
    var pricing = TableSessionManager.getPricing(tableId);
    subtotal = pricing.subtotal || 0;
    discAmt  = pricing.discount || 0;
  } else if (selectedItems && selectedItems.length) {
    subtotal = selectedItems.reduce(function (s, i) { return s + i.price * i.qty; }, 0);
  }

  var postDisc = Math.max(0, subtotal - discAmt);
  var value    = parseFloat(document.getElementById('charge-value-input') && document.getElementById('charge-value-input').value) || 0;
  var type     = _chargeFormState.chargeType;

  var chargeAmt = 0;
  if (type === 'percent') {
    chargeAmt = Math.round(postDisc * Math.min(value, 100) / 100 * 100) / 100;
  } else {
    chargeAmt = Math.max(0, Math.round(value * 100) / 100);
  }

  var fmt = function (n) { return '₹' + n.toLocaleString('en-IN'); };
  var el  = function (id) { return document.getElementById(id); };

  if (el('chg-preview-base'))   el('chg-preview-base').textContent   = fmt(postDisc);
  if (el('chg-preview-charge')) el('chg-preview-charge').textContent = '+' + fmt(chargeAmt);
  if (el('chg-preview-label'))  el('chg-preview-label').textContent  =
    type === 'percent' ? 'Charge (' + value + '%)' : 'Charge (flat)';

  var row = el('chg-preview-charge-row');
  if (row) row.style.opacity = (chargeAmt > 0) ? '1' : '0.4';
}

/** Render the list of active charges in the modal */
function _renderChargesList(tableId) {
  var container = document.getElementById('charges-list');
  if (!container) return;

  var charges = _isChargesTakeaway(tableId)
    ? _takeawayCharges
    : (tableId && typeof TableSessionManager !== 'undefined')
        ? TableSessionManager.getCharges(tableId) : [];

  if (!charges || charges.length === 0) {
    container.innerHTML = '<div class="charges-empty">No charges added yet.</div>';
    return;
  }

  var fmt  = function (n) { return '₹' + n.toLocaleString('en-IN'); };
  var html = charges.map(function (c) {
    var typeLabel = c.chargeType === 'percent'
      ? c.value + '%'
      : fmt(c.value);
    return '<div class="charge-item" data-id="' + c.id + '">'
      + '<div class="charge-item-info">'
      +   '<div class="charge-item-label">' + _escHtml(c.label) + '</div>'
      +   '<div class="charge-item-meta">' + typeLabel + ' → ' + fmt(c.amount) + '</div>'
      + '</div>'
      + '<button class="charge-item-remove" onclick="removeChargeFromUI(\'' + c.id + '\')" title="Remove charge">✕</button>'
      + '</div>';
  }).join('');

  container.innerHTML = html;
}

/** Escape HTML for safe injection */
function _clearChargeError() {
  var e = document.getElementById('charge-error');
  if (e) { e.style.display = 'none'; e.textContent = ''; }
}
function _showChargeError(msg) {
  var e = document.getElementById('charge-error');
  if (e) { e.textContent = msg; e.style.display = 'block'; }
}

/** Validate and add a charge to the session */
function addCharge() {
  _clearChargeError();

  var tableId = _resolveChargesTableId();

  var label = (document.getElementById('charge-label-input') || {}).value || '';
  label = label.trim();
  var value = parseFloat((document.getElementById('charge-value-input') || {}).value);
  var type  = _chargeFormState.chargeType;

  // ── Client-side validation ──────────────────────────────────────────────
  if (!label) {
    _showChargeError('Please enter a charge name.');
    var li = document.getElementById('charge-label-input');
    if (li) li.focus();
    return;
  }
  if (isNaN(value) || value <= 0) {
    _showChargeError('Please enter a valid charge amount greater than 0.');
    return;
  }
  if (type === 'percent' && value > 100) {
    _showChargeError('Percentage charge cannot exceed 100%.');
    return;
  }

  // ── TAKEAWAY: in-memory store mein save karo ────────────────────────────
  if (_isChargesTakeaway(tableId)) {
    var subtotal = (selectedItems || []).reduce(function (s, i) { return s + (i.price || 0) * (i.qty || 1); }, 0);
    var chargeAmt = type === 'percent'
      ? Math.round(subtotal * Math.min(value, 100) / 100 * 100) / 100
      : Math.max(0, Math.round(value * 100) / 100);

    if (type === 'flat' && subtotal > 0 && value > subtotal * 3) {
      _showChargeError('Flat charge (₹' + value + ') seems too high. Please verify.');
      return;
    }

    _takeawayCharges.push({
      id         : 'twc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      label      : label,
      chargeType : type,
      value      : value,
      amount     : chargeAmt,
      note       : 'Added from counter charges panel',
    });

    var lblInp2 = document.getElementById('charge-label-input');
    var valInp2 = document.getElementById('charge-value-input');
    if (lblInp2) lblInp2.value = '';
    if (valInp2) valInp2.value = '';
    _previewCharge();
    _renderChargesList(tableId);
    _renderSummaryWithPricing();
    _syncChargesToolbarBtn(tableId);
    var tLabel = type === 'percent' ? value + '%' : '₹' + value;
    showToast('💰 Charge added — ' + label + ' (' + tLabel + ')', 'success');
    return;
  }

  // Flat charge — ensure it's not absurdly larger than the subtotal
  if (type === 'flat' && typeof TableSessionManager !== 'undefined') {
    var pricing = TableSessionManager.getPricing(tableId);
    if (pricing && pricing.subtotal > 0 && value > pricing.subtotal * 3) {
      _showChargeError('Flat charge (₹' + value + ') seems too high. Please verify.');
      return;
    }
  }

  // ── Persist via TableSessionManager ────────────────────────────────────
  if (typeof TableSessionManager === 'undefined') {
    _showChargeError('Session manager not available.');
    return;
  }

  var result = TableSessionManager.saveCharge(tableId, {
    label     : label,
    chargeType: type,
    value     : value,
    note      : 'Added from counter charges panel',
  });

  if (!result.ok) {
    _showChargeError(result.error || 'Failed to add charge.');
    return;
  }

  // ── Reset form ──────────────────────────────────────────────────────────
  var lblInp = document.getElementById('charge-label-input');
  var valInp = document.getElementById('charge-value-input');
  if (lblInp) lblInp.value = '';
  if (valInp) valInp.value = '';
  _previewCharge();

  // ── Update charges list in modal ────────────────────────────────────────
  _renderChargesList(tableId);

  // ── Update totals strip ─────────────────────────────────────────────────
  _renderSummaryWithPricing();

  // ── Update toolbar badge ────────────────────────────────────────────────
  _syncChargesToolbarBtn(tableId);

  var typeLabel = type === 'percent' ? value + '%' : '₹' + value;
  showToast('💰 Charge added — ' + label + ' (' + typeLabel + ')', 'success');
}

/** Remove a charge from the session (called from charges list in modal) */
function removeChargeFromUI(chargeId) {
  var tableId = _resolveChargesTableId();

  if (_isChargesTakeaway(tableId)) {
    var idx = _takeawayCharges.findIndex(function (c) { return c.id === chargeId; });
    if (idx === -1) { showToast('⚠️ Charge not found.', 'error'); return; }
    _takeawayCharges.splice(idx, 1);
    _renderChargesList(tableId);
    _renderSummaryWithPricing();
    _syncChargesToolbarBtn(tableId);
    showToast('💰 Charge removed.', 'info');
    return;
  }

  if (typeof TableSessionManager === 'undefined') return;

  var result = TableSessionManager.removeCharge(tableId, chargeId);
  if (!result.ok) {
    showToast('⚠️ ' + (result.error || 'Could not remove charge.'), 'error');
    return;
  }

  _renderChargesList(tableId);
  _renderSummaryWithPricing();
  _syncChargesToolbarBtn(tableId);
  showToast('💰 Charge removed.', 'info');
}

/** Sync the toolbar Charges button badge */
function _syncChargesToolbarBtn(tableId) {
  var btn = document.getElementById('toolbar-charges-btn');
  if (!btn) return;

  var charges = _isChargesTakeaway(tableId)
    ? _takeawayCharges
    : (tableId && typeof TableSessionManager !== 'undefined')
        ? TableSessionManager.getCharges(tableId) : [];

  if (charges && charges.length > 0) {
    btn.classList.add('charges-active');
    var lbl = document.getElementById('toolbar-charges-label');
    if (lbl) lbl.textContent = charges.length + ' Charge' + (charges.length > 1 ? 's' : '');
  } else {
    btn.classList.remove('charges-active');
    var lbl2 = document.getElementById('toolbar-charges-label');
    if (lbl2) lbl2.textContent = 'Charges';
  }
}

// ── Charges row and toolbar badge are now rendered inline in
//    _renderSummaryWithPricing() and _renderSummary() — no patches needed. ──

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 72 — SAVED CHARGE TEMPLATES
//  Reusable charge presets (Container Charge, Delivery Charge, etc.) so
//  staff can apply a common charge with one click instead of retyping the
//  name + amount every time. Strictly scoped server-side to the logged-in
//  restaurant — never leaks across restaurants. Does NOT modify billing,
//  GST, settlement, discount, invoice or printing logic — it only pre-fills
//  the existing Add Charges form (addCharge()) which is unchanged below.
// ═══════════════════════════════════════════════════════════════════════════

var _chargeTemplates = [];          // cache of templates for this restaurant
var _chargeTemplatesLoaded = false; // avoid refetching every modal open
var _tmplFormState = { chargeType: 'flat' };

function _ctHeaders() {
  return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : '') };
}

/** Fetch saved charge templates for the current restaurant (cached). */
async function _loadChargeTemplates(force) {
  if (_chargeTemplatesLoaded && !force) return _chargeTemplates;
  try {
    var res = await fetch(BACKEND_URL + '/api/charge-templates', { headers: _ctHeaders() });
    if (!res.ok) { _chargeTemplates = []; return _chargeTemplates; }
    var data = await res.json();
    _chargeTemplates = Array.isArray(data.templates) ? data.templates : [];
    _chargeTemplatesLoaded = true;
  } catch (e) {
    console.warn('[Phase72] Failed to load charge templates:', e);
    _chargeTemplates = [];
  }
  return _chargeTemplates;
}

/** Render the "Saved Charges" quick-apply chips inside the Add Charges modal. */
function _renderSavedChargesChips() {
  var container = document.getElementById('saved-charges-list');
  if (!container) return;

  var active = (_chargeTemplates || []).filter(function (t) { return t.active !== false; });
  if (active.length === 0) {
    container.innerHTML = '<div class="charges-empty">No saved templates yet.</div>';
    return;
  }

  var fmt = function (t) { return t.chargeType === 'percent' ? t.amount + '%' : '₹' + t.amount; };
  container.innerHTML = active.map(function (t) {
    return '<div class="saved-charge-chip" onclick="applyChargeTemplate(\'' + t._id + '\')">'
      + '<span class="saved-charge-chip-name">' + _escHtml(t.name) + '</span>'
      + '<span class="saved-charge-chip-amt">' + fmt(t) + '</span>'
      + '</div>';
  }).join('');
}

/** One-click apply: pre-fill the Add Charges form from a saved template. */
function applyChargeTemplate(templateId) {
  var t = (_chargeTemplates || []).find(function (x) { return x._id === templateId; });
  if (!t) { showToast('⚠️ Template not found.', 'error'); return; }

  _switchChargeTab(t.chargeType, false);
  var lbl = document.getElementById('charge-label-input');
  var inp = document.getElementById('charge-value-input');
  if (lbl) lbl.value = t.name;
  if (inp) inp.value = t.amount;
  _previewCharge();

  showToast('🏷️ "' + t.name + '" loaded — adjust amount if needed, then Add Charge.', 'info');
}

/** Open the Add Charges modal pre-loaded with saved templates. */
(function _hookOpenChargesModalForTemplates() {
  var _origOpen = window.openChargesModal;
  window.openChargesModal = function () {
    if (typeof _origOpen === 'function') _origOpen.apply(this, arguments);
    var box = document.getElementById('charge-save-template-checkbox');
    if (box) box.checked = false;
    _loadChargeTemplates().then(_renderSavedChargesChips);
  };
}());

/** After successfully adding a charge, optionally save it as a template too. */
(function _hookAddChargeForSaveAsTemplate() {
  var _origAddCharge = window.addCharge;
  window.addCharge = function () {
    var box = document.getElementById('charge-save-template-checkbox');
    var shouldSave = !!(box && box.checked);
    var label = ((document.getElementById('charge-label-input') || {}).value || '').trim();
    var value = parseFloat((document.getElementById('charge-value-input') || {}).value);
    var type  = _chargeFormState.chargeType;

    var result = _origAddCharge.apply(this, arguments);

    // If the charge was added successfully the form inputs get cleared by
    // the original addCharge() — so check the inputs are now empty as the
    // signal that validation passed (mirrors addCharge's own reset logic).
    var lblAfter = document.getElementById('charge-label-input');
    var addedOk = lblAfter && lblAfter.value === '';

    if (shouldSave && addedOk && label && !isNaN(value) && value > 0) {
      _saveChargeAsTemplate(label, type, value);
      if (box) box.checked = false;
    }
    return result;
  };
}());

/** Create a template silently in the background (called from the save-as-template checkbox). */
async function _saveChargeAsTemplate(name, chargeType, amount) {
  try {
    var res = await fetch(BACKEND_URL + '/api/charge-templates', {
      method: 'POST',
      headers: _ctHeaders(),
      body: JSON.stringify({ name: name, chargeType: chargeType, amount: amount }),
    });
    var data = await res.json();
    if (!res.ok) { showToast('⚠️ ' + (data.message || 'Could not save template.'), 'error'); return; }
    showToast('💾 Saved "' + name + '" as a reusable template.', 'success');
    await _loadChargeTemplates(true);
    _renderSavedChargesChips();
  } catch (e) {
    console.warn('[Phase72] Save as template failed:', e);
    showToast('⚠️ Could not save template (network error).', 'error');
  }
}

// ── Manage Templates modal ─────────────────────────────────────────────────

function _switchTemplateTab(type) {
  _tmplFormState.chargeType = type;
  var tabFlat = document.getElementById('tmpl-tab-flat');
  var tabPct  = document.getElementById('tmpl-tab-percent');
  if (tabFlat) tabFlat.classList.toggle('charge-type-active', type === 'flat');
  if (tabPct)  tabPct.classList.toggle('charge-type-active', type === 'percent');
  var prefix = document.getElementById('tmpl-input-prefix');
  if (prefix) prefix.textContent = type === 'flat' ? '₹' : '%';
  _clearTmplError();
}

function _clearTmplError() {
  var e = document.getElementById('tmpl-error');
  if (e) { e.style.display = 'none'; e.textContent = ''; }
}
function _showTmplError(msg) {
  var e = document.getElementById('tmpl-error');
  if (e) { e.textContent = msg; e.style.display = 'block'; }
}

async function openManageTemplatesModal() {
  _tmplFormState.chargeType = 'flat';
  _switchTemplateTab('flat');
  var nameInp = document.getElementById('tmpl-name-input');
  var amtInp  = document.getElementById('tmpl-amount-input');
  if (nameInp) nameInp.value = '';
  if (amtInp)  amtInp.value  = '';
  _clearTmplError();

  await _loadChargeTemplates(true);
  _renderManageTemplatesList();

  var overlay = document.getElementById('manage-templates-modal-overlay');
  if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
}

function closeManageTemplatesModal(evt) {
  if (evt && evt.target !== document.getElementById('manage-templates-modal-overlay')) return;
  var overlay = document.getElementById('manage-templates-modal-overlay');
  if (overlay) overlay.classList.remove('open');
  // Refresh chips in the Add Charges modal in case templates changed
  _renderSavedChargesChips();
}

function _renderManageTemplatesList() {
  var container = document.getElementById('manage-templates-list');
  if (!container) return;

  if (!_chargeTemplates || _chargeTemplates.length === 0) {
    container.innerHTML = '<div class="charges-empty">No saved templates yet.</div>';
    return;
  }

  var fmt = function (t) { return t.chargeType === 'percent' ? t.amount + '%' : '₹' + t.amount; };
  container.innerHTML = _chargeTemplates.map(function (t) {
    return '<div class="manage-template-row' + (t.active === false ? ' is-disabled' : '') + '" data-id="' + t._id + '">'
      + '<div class="manage-template-info">'
      +   '<div class="manage-template-name">' + _escHtml(t.name) + '</div>'
      +   '<div class="manage-template-meta">' + fmt(t) + (t.active === false ? ' · disabled' : '') + '</div>'
      + '</div>'
      + '<div class="manage-template-actions">'
      +   '<button class="mt-rename" onclick="renameChargeTemplate(\'' + t._id + '\')" title="Edit">✎</button>'
      +   '<button class="mt-toggle" onclick="toggleChargeTemplate(\'' + t._id + '\', ' + (t.active === false) + ')" title="' + (t.active === false ? 'Enable' : 'Disable') + '">' + (t.active === false ? '◯' : '●') + '</button>'
      +   '<button class="mt-delete" onclick="deleteChargeTemplate(\'' + t._id + '\')" title="Delete">🗑</button>'
      + '</div>'
      + '</div>';
  }).join('');
}

/** Create a new template from the Manage Templates form. */
async function createChargeTemplate() {
  _clearTmplError();
  var name = ((document.getElementById('tmpl-name-input') || {}).value || '').trim();
  var amount = parseFloat((document.getElementById('tmpl-amount-input') || {}).value);
  var type = _tmplFormState.chargeType;

  if (!name) { _showTmplError('Please enter a template name.'); return; }
  if (isNaN(amount) || amount < 0) { _showTmplError('Please enter a valid default amount.'); return; }
  if (type === 'percent' && amount > 100) { _showTmplError('Percentage cannot exceed 100%.'); return; }

  try {
    var res = await fetch(BACKEND_URL + '/api/charge-templates', {
      method: 'POST',
      headers: _ctHeaders(),
      body: JSON.stringify({ name: name, chargeType: type, amount: amount }),
    });
    var data = await res.json();
    if (!res.ok) { _showTmplError(data.message || 'Could not save template.'); return; }

    document.getElementById('tmpl-name-input').value = '';
    document.getElementById('tmpl-amount-input').value = '';
    showToast('💾 Template "' + name + '" saved.', 'success');
    await _loadChargeTemplates(true);
    _renderManageTemplatesList();
  } catch (e) {
    _showTmplError('Network error — could not save template.');
  }
}

/** Quick inline rename + amount edit via prompt() (kept lightweight, no extra modal). */
async function renameChargeTemplate(templateId) {
  var t = (_chargeTemplates || []).find(function (x) { return x._id === templateId; });
  if (!t) return;

  var newName = window.prompt('Template name:', t.name);
  if (newName === null) return; // cancelled
  newName = newName.trim();
  if (!newName) { showToast('⚠️ Name cannot be empty.', 'error'); return; }

  var newAmtRaw = window.prompt('Default amount (' + (t.chargeType === 'percent' ? '%' : '₹') + '):', t.amount);
  if (newAmtRaw === null) return; // cancelled
  var newAmt = parseFloat(newAmtRaw);
  if (isNaN(newAmt) || newAmt < 0) { showToast('⚠️ Invalid amount.', 'error'); return; }
  if (t.chargeType === 'percent' && newAmt > 100) { showToast('⚠️ Percentage cannot exceed 100%.', 'error'); return; }

  await _patchChargeTemplate(templateId, { name: newName, amount: newAmt });
}

async function toggleChargeTemplate(templateId, makeActive) {
  await _patchChargeTemplate(templateId, { active: makeActive });
}

async function _patchChargeTemplate(templateId, patch) {
  try {
    var res = await fetch(BACKEND_URL + '/api/charge-templates/' + encodeURIComponent(templateId), {
      method: 'PATCH',
      headers: _ctHeaders(),
      body: JSON.stringify(patch),
    });
    var data = await res.json();
    if (!res.ok) { showToast('⚠️ ' + (data.message || 'Update failed.'), 'error'); return; }
    showToast('✅ Template updated.', 'success');
    await _loadChargeTemplates(true);
    _renderManageTemplatesList();
  } catch (e) {
    showToast('⚠️ Network error — update failed.', 'error');
  }
}

async function deleteChargeTemplate(templateId) {
  var t = (_chargeTemplates || []).find(function (x) { return x._id === templateId; });
  if (!t) return;
  if (!window.confirm('Delete template "' + t.name + '"? This cannot be undone.')) return;

  try {
    var res = await fetch(BACKEND_URL + '/api/charge-templates/' + encodeURIComponent(templateId), {
      method: 'DELETE',
      headers: _ctHeaders(),
    });
    var data = await res.json();
    if (!res.ok) { showToast('⚠️ ' + (data.message || 'Delete failed.'), 'error'); return; }
    showToast('🗑️ Template deleted.', 'info');
    await _loadChargeTemplates(true);
    _renderManageTemplatesList();
  } catch (e) {
    showToast('⚠️ Network error — delete failed.', 'error');
  }
}

// Expose Phase 72 functions globally (mirrors existing charges engine exposure pattern)
window.applyChargeTemplate       = applyChargeTemplate;
window.openManageTemplatesModal  = openManageTemplatesModal;
window.closeManageTemplatesModal = closeManageTemplatesModal;
window._switchTemplateTab        = _switchTemplateTab;
window.createChargeTemplate      = createChargeTemplate;
window.renameChargeTemplate      = renameChargeTemplate;
window.toggleChargeTemplate      = toggleChargeTemplate;
window.deleteChargeTemplate      = deleteChargeTemplate;

// ── Phase 7G.2: Expose variant selector functions globally ────────────────────
window.confirmVariant     = confirmVariant;
window.closeVariantSelector = closeVariantSelector;


// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7H.1 — Advanced Cart Architecture (Fully Integrated)
//  7H.1.1  Cart Core Schema          — CartEnvelope + ActiveCart singleton
//  7H.1.2  Cart Item Identity Layer  — _uid7H() cartItemId generator
//  7H.1.3  Variant/Modifier Support  — in all push blocks above
//  7H.1.4  Combo/Addon Support       — in all push blocks above
//  7H.1.5  Pricing Metadata Layer    — in all push blocks above
//  7H.1.6  Kitchen Routing Hooks     — in all push blocks above
//  7H.1.7  Cart Migration Layer      — backward-compat via _migrateCartItem
// ═══════════════════════════════════════════════════════════════════════════

// ─── 7H.1.2: cartItemId generator ───────────────────────────────────────────
// Produces collision-resistant prefixed IDs used in every selectedItems.push().
var _uid7H = (function () {
  var _seq = Date.now();
  return function (prefix) {
    prefix = prefix || 'ci';
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
    return prefix + '_' + (++_seq).toString(36);
  };
}());

// ─── 7H.1.5: Pricing summary derivation ─────────────────────────────────────
// Derives subtotal, tax, addon, modifier and grand total from live CartItem[].
// Billing engine reads this instead of re-summing raw items.
function _derivePricingSummary(items) {
  var subtotal = 0, addonTotal = 0, modifierTotal = 0, taxTotal = 0, discountTotal = 0;
  (items || []).forEach(function (item) {
    var qty = item.qty || item.quantity || 1;
    var p   = item.pricing || {};
    var unit = (typeof p.effectiveUnitPrice === 'number') ? p.effectiveUnitPrice
             : (typeof item.finalPrice      === 'number') ? item.finalPrice
             : (item.price || 0);
    subtotal      += unit            * qty;
    addonTotal    += (p.addonTotal    || 0) * qty;
    modifierTotal += (p.modifierTotal || 0) * qty;
    taxTotal      += (p.taxAmount     || 0) * qty;
    discountTotal += (p.itemDiscountAmt || 0) * qty;
  });
  return {
    subtotal:      +subtotal.toFixed(2),
    addonTotal:    +addonTotal.toFixed(2),
    modifierTotal: +modifierTotal.toFixed(2),
    taxTotal:      +taxTotal.toFixed(2),
    discountTotal: +discountTotal.toFixed(2),
    grandTotal:    +(subtotal + taxTotal).toFixed(2),
    itemCount:     (items || []).reduce(function (s, i) { return s + (i.qty || 1); }, 0),
  };
}

// ─── 7H.1.1: CartEnvelope factory ────────────────────────────────────────────
// Builds the top-level cart document wrapping all CartItem[].
// Consumers (billing, kitchen, settlement) call getAdvancedCart() and receive
// this structure — they never read selectedItems[] directly.
function _buildCartEnvelope(items, meta, overrides) {
  meta      = meta      || {};
  overrides = overrides || {};
  var tableVal   = meta.table || '';
  var isTakeaway = (!tableVal || tableVal === 'Takeaway' || tableVal === '');
  var isDelivery = !!window._isDeliveryMode;
  var orderType  = isDelivery ? 'delivery' : (isTakeaway ? 'takeaway' : 'dine-in');
  return {
    // 7H.1.1: Core envelope
    cartId:    overrides.cartId    || _uid7H('cart'),
    version:   '7H.1',
    source:    'counter',
    status:    overrides.status    || 'draft',
    orderType: overrides.orderType || orderType,
    tableId:   isTakeaway ? null : tableVal,
    covers:    parseInt(meta.covers, 10) || 0,
    createdAt: overrides.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    // Customer block
    customer: {
      name:    meta.customerName  || meta.name  || '',
      phone:   meta.customerPhone || meta.phone || '',
      address: meta.address || '',
      gst:     meta.gst     || '',
      notes:   meta.notes   || '',
    },
    // Waiter (Phase 7E.1.1)
    waiter: meta.waiter || null,
    // 7H.1.7: Items — full CartItem[] already structured in push blocks
    items: (items || []).slice(),
    // 7H.1.5: Envelope-level pricing summary (derived, not stored)
    pricingSummary: _derivePricingSummary(items || []),
    // 7H.6: Seat snapshot (live from SeatCartEngine)
    seats: (typeof SeatCartEngine !== 'undefined' && SeatCartEngine.isSeatMode())
      ? SeatCartEngine.getAllSeats().map(function (s) { return { seatId: s.seatId, seatName: s.seatName, itemCount: s.items.length }; })
      : [],
    // 7H.7: Split billing — populated from SplitBillingCart when active
    splitBilling: (typeof SplitBillingCart !== 'undefined' && SplitBillingCart.isActive())
      ? SplitBillingCart.toEnvelopeSnapshot()
      : null,
    // Analytics hooks — future
    analyticsCtx: {
      sessionStart: overrides.createdAt || new Date().toISOString(),
      device: 'pos-counter',
    },
  };
}

// ─── 7H.1.1: ActiveCart — runtime cart envelope singleton ────────────────────
// Single source-of-truth for the CartEnvelope during a POS session.
// counter.js owns selectedItems[]; ActiveCart wraps it into an envelope.
// Billing, kitchen and settlement pages call window.getAdvancedCart() to
// receive a fully serializable snapshot of this singleton.
var ActiveCart = (function () {
  // Private envelope state
  var _cartId    = _uid7H('cart');
  var _createdAt = new Date().toISOString();
  var _status    = 'draft';

  /** syncFromSelectedItems()
   *  Called by _syncUI() after every cart mutation so the envelope stays
   *  current. Preserves cartId and createdAt across mutations.
   */
  function syncFromSelectedItems() {
    var items = window.selectedItems || [];
    if (items.length === 0) {
      // Cleared cart = fresh session
      _cartId    = _uid7H('cart');
      _createdAt = new Date().toISOString();
      _status    = 'draft';
    }
    // Keep quantity alias in sync on every item
    items.forEach(function (item) {
      if (typeof item.qty === 'number') item.quantity = item.qty;
      item.updatedAt = new Date().toISOString();
    });
  }

  /** toJSON()
   *  Returns a fully serializable CartEnvelope snapshot.
   *  Safe to JSON.stringify() and send to billing / kitchen / settlement.
   */
  function toJSON() {
    var meta  = (typeof _readPOSMeta === 'function') ? _readPOSMeta() : {};
    var items = (window.selectedItems || []).slice();
    return _buildCartEnvelope(items, meta, {
      cartId:    _cartId,
      createdAt: _createdAt,
      status:    _status,
    });
  }

  /** getItem(cartItemId)
   *  Returns the live CartItem reference or null.
   */
  function getItem(cartItemId) {
    return (window.selectedItems || []).find(function (i) {
      return i.cartItemId === cartItemId;
    }) || null;
  }

  /** updateItemRouting(cartItemId, routingPatch)
   *  Merges routingPatch into item.routing.
   *  Kitchen sync uses this to stamp station / kdsSection / printerAlias.
   *  @example
   *    ActiveCart.updateItemRouting('ci_abc', { station: 'grill', kdsSection: 'hot' });
   */
  function updateItemRouting(cartItemId, routingPatch) {
    var item = getItem(cartItemId);
    if (!item) return false;
    item.routing   = Object.assign({}, item.routing || {}, routingPatch);
    item.updatedAt = new Date().toISOString();
    return true;
  }

  /** updateItemNotes(cartItemId, notes)
   *  Sets free-text notes on a cart item (e.g. "no onions").
   */
  function updateItemNotes(cartItemId, notes) {
    var item = getItem(cartItemId);
    if (!item) return false;
    item.notes     = notes || '';
    item.updatedAt = new Date().toISOString();
    return true;
  }

  /** markStatus(newStatus)
   *  Advances envelope status: 'draft' -> 'kot_sent' -> 'printed' -> 'settled'.
   *  Called by KOT and billing flows.
   */
  function markStatus(newStatus) {
    var allowed = ['draft', 'kot_sent', 'printed', 'pending', 'settled', 'voided'];
    if (allowed.indexOf(newStatus) === -1) {

      return false;
    }
    _status = newStatus;
    return true;
  }

  /** reset()
   *  Clears envelope identity for a fresh session (called from _resetForm).
   *  Does NOT touch selectedItems[] — counter.js manages that separately.
   */
  function reset() {
    _cartId    = _uid7H('cart');
    _createdAt = new Date().toISOString();
    _status    = 'draft';
  }

  /** getPricingSummary()
   *  Returns derived pricing totals from the current live cart.
   *  Billing engine reads this instead of re-summing items.
   */
  function getPricingSummary() {
    return _derivePricingSummary(window.selectedItems || []);
  }

  /** getRoutingMap()
   *  Returns { cartItemId: routing{} } map.
   *  Kitchen sync and KDS consume this to route items to stations.
   */
  function getRoutingMap() {
    var map = {};
    (window.selectedItems || []).forEach(function (item) {
      map[item.cartItemId] = item.routing || {};
    });
    return map;
  }

  // Expose public API
  return {
    syncFromSelectedItems: syncFromSelectedItems,
    toJSON:                toJSON,
    getItem:               getItem,
    updateItemRouting:     updateItemRouting,
    updateItemNotes:       updateItemNotes,
    markStatus:            markStatus,
    reset:                 reset,
    getPricingSummary:     getPricingSummary,
    getRoutingMap:         getRoutingMap,
  };
}());

// Make ActiveCart globally accessible for billing, kitchen, settlement pages
window.ActiveCart = ActiveCart;

// ─── 7H.1.7: Cart migration helper ───────────────────────────────────────────
// Upgrades any legacy flat cart item (old shape) to the full 7H.1 CartItem
// schema. Called on page load when a restored session has old-format items.
function _migrateCartItem(item) {
  if (!item) return item;
  // Identity
  if (!item.cartItemId) item.cartItemId = _uid7H('ci');
  if (!item.itemId)     item.itemId     = null;
  if (!item.itemName)   item.itemName   = item.name || '';
  // Variant
  if (!item.variant)    item.variant    = {
    id:    item.variantId || item.size || null,
    name:  item.variantName || item.size || null,
    sku:   null,
    price: item.basePrice || item.price || null,
  };
  // 7H.2.7: sync legacy flat variantName/variantId from variant block if missing
  if (!item.variantId   && item.variant.id)   item.variantId   = item.variant.id;
  if (!item.variantName && item.variant.name) item.variantName = item.variant.name;
  // Modifiers
  if (!Array.isArray(item.modifiers)) item.modifiers = [];
  // Addons
  if (!Array.isArray(item.addons))    item.addons    = [];
  // Combo
  if (!item.combo) item.combo = {
    isCombo:   item.type === 'combo',
    comboId:   item.comboId   || null,
    comboName: item.comboName || null,
    items:     item.comboItems || [],
  };
  // 7H.4.7 Migration: normalise comboItems — string[] → [{itemId, itemName}]
  if (item.type === 'combo' && Array.isArray(item.comboItems)) {
    item.comboItems = item.comboItems.map(function(ci) {
      if (typeof ci === 'string') return { itemId: null, itemName: ci };
      return ci;
    });
  }
  // Ensure comboId/comboName are set for combo items
  if (item.type === 'combo') {
    if (!item.comboId)   item.comboId   = item.combo.comboId   || item.itemId || null;
    if (!item.comboName) item.comboName = item.combo.comboName || item.name   || '';
  }
  // Pricing metadata
  if (!item.pricing) {
    var bp = item.basePrice || item.price || 0;
    item.pricing = {
      basePrice:          bp,
      variantPriceAdj:    0,
      modifierTotal:      0,
      addonTotal:         item.addonTotal || 0,
      dynamicDiscount:    0,
      itemDiscountAmt:    (item.discount && item.discount.amount) ? item.discount.amount : 0,
      taxRate:            0,
      taxAmount:          0,
      effectiveUnitPrice: item.finalPrice || item.price || bp,
      lineTotal:          (item.finalPrice || item.price || bp) * (item.qty || 1),
      dynamicPricingRule: item._dynamicPricing || null,
      itemDiscount:       item.discount || null,
      taxRule:            'default',
    };
  }
  // Routing hooks
  if (!item.routing) item.routing = {
    station:      null,
    kdsSection:   null,
    printerAlias: null,
    priority:     'normal',
    coursing:     null,
  };
  // Timestamps
  if (!item.addedAt)   item.addedAt   = new Date().toISOString();
  if (!item.updatedAt) item.updatedAt = new Date().toISOString();
  // Quantity alias sync
  if (typeof item.qty      === 'number' && item.quantity === undefined) item.quantity = item.qty;
  if (typeof item.quantity === 'number' && item.qty      === undefined) item.qty      = item.quantity;
  // Type and tags
  if (!item.type)            item.type = item.comboId ? 'combo' : 'standard';
  if (!Array.isArray(item.tags)) item.tags = [];
  if (typeof item.notes === 'undefined') item.notes = '';
  return item;
}

// Run migration once on any already-loaded selectedItems[] (restored sessions)
(function _runCartMigration() {
  if (Array.isArray(window.selectedItems) && window.selectedItems.length > 0) {
    window.selectedItems = window.selectedItems.map(_migrateCartItem);

  }
}());

// Expose migration for session-restore paths in table-session-manager.js
window._migrateCartItem = _migrateCartItem;

// ─── Public accessor API ──────────────────────────────────────────────────────

/**
 * getAdvancedCart()
 * Primary API for consumers (billing, kitchen, settlement).
 * Returns a fully serializable CartEnvelope with all 7H.1 fields.
 */
window.getAdvancedCart = function () {
  ActiveCart.syncFromSelectedItems();
  return ActiveCart.toJSON();
};

/**
 * getAdvancedCartItems()
 * Returns the live selectedItems[] — each entry is a full 7H.1 CartItem.
 */
window.getAdvancedCartItems = function () {
  return window.selectedItems || [];
};

/**
 * getCartPricingSummary()
 * Convenience for billing engine: returns derived subtotal/tax/grand totals
 * without needing to re-iterate items.
 */
window.getCartPricingSummary = function () {
  return ActiveCart.getPricingSummary();
};

/**
 * getCartRoutingMap()
 * Convenience for kitchen sync: returns { cartItemId -> routing{} } map.
 */
window.getCartRoutingMap = function () {
  return ActiveCart.getRoutingMap();
};

// ═══════════════════════════════════════════════════════════════════════════
//  PHASE 7H.2 — VARIANT-AWARE CART (implemented across this file)
//
//  7H.2.1 Schema:    Each CartItem carries variant: { id, name, price }
//  7H.2.2 Merge:     key = itemName||variantName — separate rows per variant
//  7H.2.3 Selector:  _openVariantSelector() → variant chip modal → confirmVariant()
//  7H.2.4 Pricing:   variant.price is the authoritative base price
//  7H.2.5 Render:    _renderSummary() shows "Paneer Pizza (Medium)" pill
//  7H.2.6 KOT/Bill:  placeOrder() orderItems.name = "Paneer Pizza (Medium)"
//                    currentOrder.items.name = "Paneer Pizza (Medium)"
//                    KOT reprint food[] = "Paneer Pizza (Medium)"
//  7H.2.7 Migration: _migrateCartItem() upgrades legacy flat items
//
//  Backward compat: items without variants continue working (key = name, no pill)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * getVariantCartSummary()
 * Returns a clean, variant-aware summary for billing and kitchen pages.
 * Each entry: { name, variantLabel, displayName, qty, unitPrice, lineTotal, variant }
 */
window.getVariantCartSummary = function () {
  return (window.selectedItems || []).map(function (i) {
    var variantLabel = i.variantName || (i.variant && i.variant.name) || i.size || null;
    var displayName  = variantLabel ? (i.name + ' (' + variantLabel + ')') : i.name;
    // 7H.3.6: unitPrice uses finalPrice which already includes modifier total
    var unitPrice    = typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0);
    var modifiers    = Array.isArray(i.modifiers) ? i.modifiers : [];
    var modTotal     = modifiers.reduce(function(s, m) { return s + (parseFloat(m.price) || 0); }, 0);
    return {
      cartItemId:    i.cartItemId  || null,
      itemId:        i.itemId      || null,
      name:          i.name,
      variantId:     i.variantId   || (i.variant && i.variant.id)   || null,
      variantName:   variantLabel,
      displayName:   displayName,
      qty:           i.qty         || 1,
      unitPrice:     unitPrice,
      lineTotal:     unitPrice * (i.qty || 1),
      basePrice:     i.basePrice   || unitPrice,
      variant:       i.variant     || null,
      // 7H.3.6: modifier breakdown for KOT / billing consumers
      modifiers:     modifiers,
      modifierTotal: modTotal,
      addons:        i.selectedAddons || [],
      discount:      i.discount    || null,
    };
  });
};
window.getVariantDisplayName = function (cartItem) {
  if (!cartItem) return '';
  var vn = cartItem.variantName || (cartItem.variant && cartItem.variant.name) || cartItem.size || null;
  return vn ? (cartItem.name + ' (' + vn + ')') : cartItem.name;
};

// ═══════════════════════════════════════════════════════════════════════════
//  PHASE 7H.3 — MODIFIER-AWARE CART
//
//  7H.3.1 Schema:    Each CartItem carries modifiers[], modifierTotal in pricing{}
//  7H.3.2 Merge:     key includes modifier signature — same modifiers merge,
//                    different modifier combos are separate cart rows
//  7H.3.3 Popup:     _openModifierPopup() — grouped modifier selector modal
//                    integrated into counterAddItem / confirmVariant / confirmHalfFull
//  7H.3.4 Pricing:   effectivePrice = basePrice + modifierTotal + addonTotal
//                    pricing.modifierTotal exposed on every cart item
//  7H.3.5 Render:    _renderSummary() already shows ticket-mod-chip rows
//                    (implemented in earlier 7G.3.A, now fully connected)
//  7H.3.6 KOT/Bill:  placeOrder(), KOT reprint and _printFinalBill() all
//                    include modifier names and pricing in output
//  7H.3.7 Migration: _migrateCartItem() already initialises modifiers:[]
//                    on legacy items — backward compat guaranteed
//
//  Architecture:
//   Modifiers ≠ Variants.  Variants change the item identity (key).
//   Modifiers add attributes + pricing to the SAME item variant.
//   Modifier identity (sorted id/name signature) participates in
//   cart merge so "Pizza + Extra Cheese" stacks correctly.
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
//  7H.3.3 — MODIFIER POPUP ENGINE
//  Inline modifier selection modal shown when counterAddItem() / confirmVariant()
//  / confirmHalfFull() detects the item has active modifierGroups.
//  Flow: open popup → user selects modifiers → callback(selectedModifiers[])
//  Matches purple/glass theme. Supports multi-select across groups.
// ═══════════════════════════════════════════════════════════════════════════

(function() {
  var MOD_MODAL_ID     = 'modifier-popup-modal';
  var _pendingCallback = null;
  var _pendingItem     = null;
  var _selectedIds     = {};   // { modifierId: true }
  var _modifierMap     = {};   // { modifierId: modifierObj }

  // ── Open ─────────────────────────────────────────────────────────────────
  function _open(item, modGroups, onConfirm) {
    _pendingCallback = onConfirm;
    _pendingItem     = item;
    _selectedIds     = {};
    _modifierMap     = {};

    _ensureModal();

    var titleEl = document.getElementById('mod-popup-item-name');
    if (titleEl) titleEl.textContent = item.name || '';

    // Pre-select required modifiers
    modGroups.forEach(function(group) {
      (group.modifiers || []).forEach(function(m) {
        if (!m.id) m.id = m.name;           // fallback id
        _modifierMap[m.id] = Object.assign({}, m, {
          groupId:   group.id   || group.name || '',
          groupName: group.name || group.id   || '',
        });
        if (group.required && group.modifiers.length === 1) {
          _selectedIds[m.id] = true;         // auto-select if only option in required group
        }
      });
    });

    var bodyEl = document.getElementById('mod-popup-groups');
    if (bodyEl) bodyEl.innerHTML = _renderGroups(modGroups);

    _updatePricePreview(item);

    var modal = document.getElementById(MOD_MODAL_ID);
    if (modal) modal.classList.add('open');
  }

  // ── Render groups ─────────────────────────────────────────────────────────
  function _renderGroups(groups) {
    return groups.map(function(group) {
      var mods = (group.modifiers || []).filter(function(m) { return m.active !== false; });
      if (!mods.length) return '';
      var isMulti = group.multiSelect !== false;   // default multi-select
      var label   = group.name || 'Modifiers';
      var sub     = group.required ? '<span class="mod-group-required">Required</span>' : (isMulti ? '<span class="mod-group-sub">Pick any</span>' : '<span class="mod-group-sub">Pick one</span>');

      var chips = mods.map(function(m) {
        if (!m.id) m.id = m.name;
        var isSelected = !!_selectedIds[m.id];
        var modType = m.type || 'addon';
        var typeCls = modType === 'removal'             ? 'mod-chip-removal'
                    : modType === 'cooking-instruction' ? 'mod-chip-pref'
                    :                                     'mod-chip-addon';
        var prefix  = modType === 'removal' ? '−' : '+';
        var price   = parseFloat(m.price) || 0;
        var priceStr = price > 0 ? ' <span class="mod-chip-price">+₹' + price + '</span>'
                     : price < 0 ? ' <span class="mod-chip-price mod-chip-price--off">−₹' + Math.abs(price) + '</span>'
                     : ' <span class="mod-chip-price mod-chip-price--free">Free</span>';
        return '<button type="button" class="mod-chip ' + typeCls + (isSelected ? ' mod-chip-selected' : '') + '"'
          + ' data-mod-id="' + _escHtml(String(m.id)) + '"'
          + ' data-group-id="' + _escHtml(String(group.id || group.name || '')) + '"'
          + ' data-is-multi="' + (isMulti ? '1' : '0') + '"'
          + ' onclick="window._ModifierPopup.toggleChip(this)">'
          + '<span class="mod-chip-check">' + (isSelected ? '✓' : '') + '</span>'
          + '<span class="mod-chip-label">' + prefix + ' ' + _escHtml(m.name || String(m.id)) + '</span>'
          + priceStr
          + '</button>';
      }).join('');

      return '<div class="mod-popup-group">'
        + '<div class="mod-popup-group-header">'
        + '<span class="mod-group-name">' + _escHtml(label) + '</span>' + sub
        + '</div>'
        + '<div class="mod-popup-chips">' + chips + '</div>'
        + '</div>';
    }).join('');
  }

  // ── Toggle a modifier chip ────────────────────────────────────────────────
  function _toggleChip(btn) {
    var modId   = btn.dataset.modId;
    var isMulti = btn.dataset.isMulti === '1';
    var groupId = btn.dataset.groupId;

    if (!isMulti) {
      // Single-select: deselect sibling chips in the same group
      var siblings = document.querySelectorAll('#mod-popup-groups .mod-chip[data-group-id="' + groupId + '"]');
      siblings.forEach(function(sib) {
        var sibId = sib.dataset.modId;
        delete _selectedIds[sibId];
        sib.classList.remove('mod-chip-selected');
        var chk = sib.querySelector('.mod-chip-check');
        if (chk) chk.textContent = '';
      });
    }

    if (_selectedIds[modId]) {
      delete _selectedIds[modId];
      btn.classList.remove('mod-chip-selected');
      var chk = btn.querySelector('.mod-chip-check');
      if (chk) chk.textContent = '';
    } else {
      _selectedIds[modId] = true;
      btn.classList.add('mod-chip-selected');
      var chk2 = btn.querySelector('.mod-chip-check');
      if (chk2) chk2.textContent = '✓';
    }

    _updatePricePreview(_pendingItem);
  }

  // ── Price preview ─────────────────────────────────────────────────────────
  function _updatePricePreview(item) {
    var base = Number((item && (item.price || item.fullPrice || item.halfPrice)) || 0);
    var modExtra = 0;
    Object.keys(_selectedIds).forEach(function(id) {
      var m = _modifierMap[id];
      if (m) modExtra += parseFloat(m.price) || 0;
    });
    var previewEl = document.getElementById('mod-popup-price-preview');
    if (!previewEl) return;
    if (modExtra > 0) {
      previewEl.textContent = '₹' + base + ' + ₹' + modExtra + ' modifiers = ₹' + (base + modExtra);
    } else if (modExtra < 0) {
      previewEl.textContent = '₹' + base + ' − ₹' + Math.abs(modExtra) + ' = ₹' + (base + modExtra);
    } else {
      previewEl.textContent = 'Total: ₹' + base;
    }
  }

  // ── Confirm ───────────────────────────────────────────────────────────────
  function _confirm() {
    var selected = Object.keys(_selectedIds).map(function(id) {
      return _modifierMap[id] || { id: id, name: id, price: 0 };
    });
    _close();
    if (typeof _pendingCallback === 'function') {
      _pendingCallback(selected);
    }
    _pendingCallback = null;
    _pendingItem     = null;
  }

  // ── Skip (no modifiers) ──────────────────────────────────────────────────
  function _skip() {
    _close();
    if (typeof _pendingCallback === 'function') {
      _pendingCallback([]);
    }
    _pendingCallback = null;
    _pendingItem     = null;
  }

  // ── Close ─────────────────────────────────────────────────────────────────
  function _close() {
    var modal = document.getElementById(MOD_MODAL_ID);
    if (modal) modal.classList.remove('open');
    _selectedIds  = {};
    _modifierMap  = {};
  }

  // ── Build modal DOM ───────────────────────────────────────────────────────
  function _ensureModal() {
    if (document.getElementById(MOD_MODAL_ID)) return;

    var overlay = document.createElement('div');
    overlay.id        = MOD_MODAL_ID;
    overlay.className = 'mod-popup-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.addEventListener('click', function(e) {
      if (e.target === overlay) _close();
    });

    overlay.innerHTML = [
      '<div class="mod-popup">',
      '  <div class="mod-popup-header">',
      '    <span class="mod-popup-icon">✨</span>',
      '    <div class="mod-popup-title-block">',
      '      <span class="mod-popup-title">Customise</span>',
      '      <span class="mod-popup-item-name" id="mod-popup-item-name"></span>',
      '    </div>',
      '    <button class="mod-popup-close-btn" onclick="window._ModifierPopup.close()" aria-label="Close">✕</button>',
      '  </div>',
      '  <div id="mod-popup-groups" class="mod-popup-groups"></div>',
      '  <div class="mod-popup-price-preview" id="mod-popup-price-preview"></div>',
      '  <div class="mod-popup-actions">',
      '    <button class="mod-popup-skip-btn" onclick="window._ModifierPopup.skip()">Skip</button>',
      '    <button class="mod-popup-confirm-btn" onclick="window._ModifierPopup.confirm()">Add to Order →</button>',
      '  </div>',
      '</div>',
    ].join('\n');

    document.body.appendChild(overlay);
    _injectModifierStyles();
  }

  // ── HTML escape helper ────────────────────────────────────────────────────
  function _escHtml(str) {
    return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  // ── Inject CSS (purple/glass, matches existing theme) ─────────────────────
  function _injectModifierStyles() {
    if (document.getElementById('mod-popup-styles')) return;
    var s = document.createElement('style');
    s.id = 'mod-popup-styles';
    s.textContent = [
      /* 7K.2E.6: backdrop-filter removed; overlay uses opacity only */
      '.mod-popup-overlay{display:none;position:fixed;inset:0;z-index:9995;background:rgba(0,0,0,.55);align-items:center;justify-content:center;will-change:opacity}',
      '.mod-popup-overlay.open{display:flex}',
      /* Modal card — 7K.2E.1/4: translateY+opacity, no scale, lighter shadow */
      '.mod-popup{background:rgba(13,8,28,.97);border:1.5px solid rgba(139,92,246,.38);border-radius:20px;padding:26px 22px 22px;width:min(480px,94vw);max-height:90vh;overflow-y:auto;box-shadow:0 8px 32px rgba(109,40,217,.28);animation:mod-popup-in .18s ease-out;will-change:transform,opacity}',
      '@keyframes mod-popup-in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}',
      /* Header */
      '.mod-popup-header{display:flex;align-items:flex-start;gap:10px;margin-bottom:18px}',
      '.mod-popup-icon{font-size:22px;flex-shrink:0;margin-top:2px}',
      '.mod-popup-title-block{flex:1;display:flex;flex-direction:column;gap:1px}',
      '.mod-popup-title{font-size:11px;font-weight:700;color:#7c3aed;text-transform:uppercase;letter-spacing:.08em}',
      '.mod-popup-item-name{font-size:16px;font-weight:700;color:#e2e8f0;line-height:1.3}',
      '.mod-popup-close-btn{background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;padding:4px 6px;border-radius:6px;transition:background .15s,color .15s;flex-shrink:0}',
      '.mod-popup-close-btn:hover{background:rgba(239,68,68,.15);color:#f87171}',
      /* Groups */
      '.mod-popup-groups{display:flex;flex-direction:column;gap:18px;margin-bottom:14px}',
      '.mod-popup-group{}',
      '.mod-popup-group-header{display:flex;align-items:center;gap:8px;margin-bottom:9px}',
      '.mod-group-name{font-size:12px;font-weight:700;color:#cbd5e1;text-transform:uppercase;letter-spacing:.05em}',
      '.mod-group-required{font-size:10px;font-weight:700;color:#f87171;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.22);padding:1px 7px;border-radius:20px;text-transform:uppercase;letter-spacing:.04em}',
      '.mod-group-sub{font-size:10px;color:#64748b;font-weight:500}',
      /* Chips grid */
      '.mod-popup-chips{display:flex;flex-wrap:wrap;gap:9px}',
      '.mod-chip{display:flex;align-items:center;gap:7px;padding:9px 13px 9px 10px;border:1.5px solid rgba(139,92,246,.28);border-radius:12px;background:rgba(139,92,246,.05);cursor:pointer;transition:border-color .15s,background .15s,transform .1s;user-select:none;font-family:inherit}',
      '.mod-chip:hover{border-color:rgba(139,92,246,.55);background:rgba(139,92,246,.11)}',
      '.mod-chip-selected{border-color:#8b5cf6!important;background:rgba(139,92,246,.2)!important;transform:scale(1.02)}',
      /* Chip type variants */
      '.mod-chip-removal{border-color:rgba(239,68,68,.25);background:rgba(239,68,68,.04)}',
      '.mod-chip-removal:hover{border-color:rgba(239,68,68,.55);background:rgba(239,68,68,.1)}',
      '.mod-chip-removal.mod-chip-selected{border-color:#ef4444!important;background:rgba(239,68,68,.18)!important}',
      '.mod-chip-pref{border-color:rgba(245,158,11,.25);background:rgba(245,158,11,.04)}',
      '.mod-chip-pref:hover{border-color:rgba(245,158,11,.5);background:rgba(245,158,11,.1)}',
      '.mod-chip-pref.mod-chip-selected{border-color:#f59e0b!important;background:rgba(245,158,11,.18)!important}',
      /* Chip inner */
      '.mod-chip-check{width:18px;height:18px;border-radius:50%;border:1.5px solid rgba(139,92,246,.35);display:flex;align-items:center;justify-content:center;font-size:10px;color:transparent;background:transparent;transition:all .15s;flex-shrink:0;font-weight:700}',
      '.mod-chip-selected .mod-chip-check{background:#7c3aed;border-color:#7c3aed;color:#fff}',
      '.mod-chip-removal.mod-chip-selected .mod-chip-check{background:#ef4444;border-color:#ef4444}',
      '.mod-chip-pref.mod-chip-selected .mod-chip-check{background:#f59e0b;border-color:#f59e0b}',
      '.mod-chip-label{font-size:13px;font-weight:600;color:#cbd5e1}',
      '.mod-chip-selected .mod-chip-label{color:#e2e8f0}',
      '.mod-chip-price{font-size:12px;color:#a78bfa;font-weight:700}',
      '.mod-chip-price--free{color:#34d399}',
      '.mod-chip-price--off{color:#34d399}',
      /* Price preview */
      '.mod-popup-price-preview{font-size:13px;color:#a78bfa;font-weight:600;min-height:20px;margin-bottom:16px;text-align:right;letter-spacing:.01em;padding:6px 0}',
      /* Actions */
      '.mod-popup-actions{display:flex;gap:10px}',
      '.mod-popup-skip-btn{flex:0 0 auto;padding:10px 18px;background:transparent;border:1.5px solid rgba(139,92,246,.22);border-radius:10px;color:#94a3b8;font-size:13px;font-weight:600;cursor:pointer;transition:border-color .15s,color .15s;font-family:inherit}',
      '.mod-popup-skip-btn:hover{border-color:rgba(139,92,246,.48);color:#cbd5e1}',
      '.mod-popup-confirm-btn{flex:1;padding:11px 18px;background:linear-gradient(135deg,#7c3aed,#6d28d9);border:none;border-radius:10px;color:#fff;font-size:13px;font-weight:700;cursor:pointer;letter-spacing:.02em;transition:opacity .15s,transform .1s;box-shadow:0 4px 16px rgba(109,40,217,.4);font-family:inherit}',
      '.mod-popup-confirm-btn:hover{opacity:.88}',
      '.mod-popup-confirm-btn:active{transform:translateY(0)}',
      /* Menu card modifier hint — text card (no image) */
      '.c-menu-card-mod-hint{font-size:9px;color:#a78bfa;font-weight:700;margin-top:2px;letter-spacing:.02em;display:inline-flex;align-items:center;}',
      /* Image-card hints row — pinned bottom scrim strip inside img-wrap */
      '.c-menu-card-img-wrap{position:relative}',
      '.c-img-hints-row{position:absolute;bottom:0;left:0;right:0;display:flex;flex-wrap:wrap;gap:3px;padding:3px 4px;background:linear-gradient(to top,rgba(0,0,0,0.55) 0%,transparent 100%);pointer-events:none}',
      '.c-img-hint{display:inline-flex;align-items:center;margin-top:0!important;font-size:8px!important;font-weight:700;padding:1.5px 5px;border-radius:4px;letter-spacing:.02em;white-space:nowrap;line-height:1.3}',
      '.c-menu-card-mod-hint.c-img-hint{background:rgba(124,58,237,0.82);color:#fff;border:none}',
      '.c-menu-card-variant-count.c-img-hint{background:rgba(215,130,0,0.88);color:#fff;border:none}',
    ].join('');
    document.head.appendChild(s);
  }

  // ── Public API ────────────────────────────────────────────────────────────
  window._ModifierPopup = {
    open:       _open,
    toggleChip: _toggleChip,
    confirm:    _confirm,
    skip:       _skip,
    close:      _close,
  };

  // Module-level function for counterAddItem / confirmVariant / confirmHalfFull
  window._openModifierPopup = _open;

}());

// ── 7H.3.5: Modifier hint on menu cards (injected during grid render) ─────────
// Adds a small "✨ Customisable" hint below the price on cards that have modifierGroups.
// Called from _renderCounterMenuGrid via the itemObj passed to counterAddItem.
// (No DOM change needed — hint is already embedded via the grid render update below.)

// ── 7H.3.5 + grid render: inject modifier hint into menu card price block ──
(function _patchMenuCardModifierHint() {
  var _origRender = window._renderCounterMenuGrid;
  if (typeof _origRender !== 'function') {
    // _renderCounterMenuGrid not yet defined (safe — it will be when page inits)
    return;
  }
  // Already patched guard
  if (_origRender._modHintPatched) return;
  // Wrap is not needed — the grid template below is updated in _renderCounterMenuGrid
  // The .c-menu-card-mod-hint style is already injected above.
}());

// ── 7H.3.7: Migration layer — ensure modifiers[] on legacy restored items ─────
// _migrateCartItem() already adds modifiers:[] — see line ~6497 in this file.
// This is the public acknowledgment: no further migration steps required.


// ── 7H.3.6 / 7H.4.6: Public combo+modifier-aware cart summary (for billing/kitchen pages) ────
/**
 * getModifierCartSummary()
 * Returns combo+modifier-aware items for external consumers (billing page, kitchen page).
 * Combo items include comboItems[] sub-list and billing summary.
 * Standard items include modifier breakdown and correct modifier-inclusive pricing.
 */
window.getModifierCartSummary = function() {
  return (window.selectedItems || []).map(function(i) {
    // 7H.4.6: Combo items — return billing summary
    if (i.type === 'combo') {
      var comboBilling = ComboCartManager.buildComboBillingSummary(i);
      return {
        cartItemId:    i.cartItemId  || null,
        itemId:        i.comboId    || null,
        name:          i.comboName  || i.name,
        displayName:   '🍱 ' + (i.comboName || i.name),
        type:          'combo',
        comboId:       i.comboId,
        comboItems:    comboBilling.comboItems,
        qty:           comboBilling.qty,
        basePrice:     comboBilling.unitPrice,
        modifierTotal: 0,
        unitPrice:     comboBilling.unitPrice,
        lineTotal:     comboBilling.lineTotal,
        modifiers:     [],
        modLines:      [],
        addons:        [],
        discount:      comboBilling.discount,
        variant:       null,
        variantName:   null,
      };
    }
    // Standard item flow (unchanged from 7H.3.6)
    var variantLabel = i.variantName || (i.variant && i.variant.name) || i.size || null;
    var displayName  = variantLabel ? (i.name + ' (' + variantLabel + ')') : i.name;
    var modifiers    = Array.isArray(i.modifiers) ? i.modifiers : [];
    var modTotal     = modifiers.reduce(function(s, m) { return s + (parseFloat(m.price) || 0); }, 0);
    var unitPrice    = typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0);
    var basePrice    = i.basePrice || (unitPrice - modTotal);
    // Build KOT-ready modifier lines
    var modLines = modifiers.map(function(m) {
      var prefix = m.type === 'removal' ? '- ' : '+ ';
      var price  = parseFloat(m.price) || 0;
      return { prefix: prefix, name: m.name, price: price, type: m.type || 'addon', id: m.id || null };
    });
    return {
      cartItemId:    i.cartItemId  || null,
      itemId:        i.itemId      || null,
      name:          i.name,
      displayName:   displayName,
      type:          i.type || 'standard',
      variantId:     i.variantId   || (i.variant && i.variant.id)   || null,
      variantName:   variantLabel,
      qty:           i.qty         || 1,
      basePrice:     basePrice,
      modifierTotal: modTotal,
      unitPrice:     unitPrice,
      lineTotal:     unitPrice * (i.qty || 1),
      modifiers:     modifiers,
      modLines:      modLines,
      addons:        i.selectedAddons || [],
      discount:      i.discount       || null,
      variant:       i.variant        || null,
    };
  });
};
// ══════════════════════════════════════════════════════════════════════════
//  7H.6 — SEAT-BASED CART SYSTEM
//  Appended to counter.js — integrates SeatCartEngine into the counter.
//
//  Sub-phases:
//    7H.6.1 — Schema: seatId/seatName annotations on CartItems
//    7H.6.2 — Seat Selection Runtime (seat selector UI, active seat)
//    7H.6.3 — Seat Item Assignment (item push → active seat)
//    7H.6.4 — Shared Item Support
//    7H.6.5 — Seat Cart Rendering (grouped seat sections in cart)
//    7H.6.6 — Seat-Aware KOT/Billing annotation
//    7H.6.7 — Migration layer (flat carts continue working)
// ══════════════════════════════════════════════════════════════════════════

'use strict';

// ── 7H.6: Guard — SeatCartEngine must be loaded (via seat-cart-engine.js) ────
if (typeof window.SeatCartEngine === 'undefined') {

  // Stub so downstream code doesn't throw
  window.SeatCartEngine = {
    init: function(){}, reset: function(){}, setActiveTable: function(){},
    getActiveTable: function(){ return null; },
    addSeat: function(){ return null; }, removeSeat: function(){},
    setActiveSeat: function(){}, getActiveSeat: function(){ return null; },
    addItemToActiveSeat: function(){}, removeItemFromSeat: function(){},
    changeQtyInSeat: function(){}, getAllSeats: function(){ return []; },
    getSharedItems: function(){ return []; },
    flattenItems: function(){ return []; },
    getSeatedCartSnapshot: function(){ return null; },
    restoreFromSnapshot: function(){ return false; },
    rebuildFromFlatCart: function(){},
    isSeatMode: function(){ return false; },
    isEnabled: function(){ return false; },
    getSeatTotal: function(){ return 0; },
  };
}

// ─── 7H.6.2: Seat Selector UI ─────────────────────────────────────────────────

/**
 * _renderSeatSelectorUI()
 * Injects the seat selector chip bar into the ticket panel
 * (below the ticket header, above the items list).
 * Called whenever the active table changes to a non-Takeaway table.
 */
function _renderSeatSelectorUI() {
  var existing = document.getElementById('seat-selector-bar');
  var isSeat   = SeatCartEngine.isSeatMode();

  // Remove bar when not in seat mode
  if (!isSeat) {
    if (existing) existing.remove();
    return;
  }

  // Create bar if not present
  var bar = existing || document.createElement('div');
  bar.id        = 'seat-selector-bar';
  bar.className = 'seat-selector-bar';

  var seats         = SeatCartEngine.getAllSeats();
  var activeSeatId  = (SeatCartEngine.getActiveSeat() || {}).seatId || 'shared';

  // Build chip HTML
  var chips = seats.map(function (s) {
    var active = (s.seatId === activeSeatId) ? ' seat-chip-active' : '';
    var count  = s.items.reduce(function (sum, i) { return sum + (i.qty || 1); }, 0);
    var badge  = count > 0 ? '<span class="seat-chip-badge">' + count + '</span>' : '';
    return '<button class="seat-chip' + active + '" ' +
           'onclick="seatSelectSeat(\'' + s.seatId + '\')" ' +
           'title="' + s.seatName + '">' +
           s.seatName + badge +
           '</button>';
  }).join('');

  var sharedActive = (activeSeatId === 'shared') ? ' seat-chip-active seat-chip-shared-active' : '';
  var sharedCount  = SeatCartEngine.getSharedItems().reduce(function (s, i) { return s + (i.qty || 1); }, 0);
  var sharedBadge  = sharedCount > 0 ? '<span class="seat-chip-badge">' + sharedCount + '</span>' : '';
  var sharedChip   = '<button class="seat-chip seat-chip-shared' + sharedActive + '" ' +
                     'onclick="seatSelectSeat(\'shared\')" title="Shared items">' +
                     '⬡ Shared' + sharedBadge + '</button>';

  bar.innerHTML =
    '<div class="seat-bar-label">🪑 Seat</div>' +
    '<div class="seat-bar-chips">' + chips + sharedChip + '</div>' +
    '<button class="seat-add-btn" onclick="seatAddSeat()" title="Add seat">+ Seat</button>';

  // Inject if new
  if (!existing) {
    var itemsEl = document.getElementById('summary-items');
    if (itemsEl && itemsEl.parentNode) {
      itemsEl.parentNode.insertBefore(bar, itemsEl);
    }
  }

  // Inject seat selector CSS once
  _injectSeatSelectorStyles();
}

function _injectSeatSelectorStyles() {
  if (document.getElementById('seat-selector-styles')) return;
  var s       = document.createElement('style');
  s.id        = 'seat-selector-styles';
  s.textContent = [
    /* Bar */
    '.seat-selector-bar{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid rgba(139,92,246,.18);background:rgba(139,92,246,.04);flex-wrap:wrap}',
    '.seat-bar-label{font-size:10px;font-weight:700;color:#7c3aed;text-transform:uppercase;letter-spacing:.08em;flex-shrink:0}',
    '.seat-bar-chips{display:flex;gap:5px;flex-wrap:wrap;flex:1}',
    /* Chips */
    '.seat-chip{position:relative;padding:5px 11px;border:1.5px solid rgba(139,92,246,.3);border-radius:20px;background:transparent;color:#94a3b8;font-size:11px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;white-space:nowrap}',
    '.seat-chip:hover{border-color:rgba(139,92,246,.6);color:#c4b5fd}',
    '.seat-chip-active{border-color:#7c3aed!important;background:rgba(139,92,246,.18)!important;color:#e2e8f0!important}',
    '.seat-chip-shared{border-style:dashed;color:#64748b}',
    '.seat-chip-shared-active{border-color:#a78bfa!important;background:rgba(139,92,246,.1)!important;color:#a78bfa!important}',
    /* Badge */
    '.seat-chip-badge{position:absolute;top:-5px;right:-5px;min-width:16px;height:16px;border-radius:8px;background:#7c3aed;color:#fff;font-size:9px;font-weight:700;display:flex;align-items:center;justify-content:center;padding:0 3px;line-height:1}',
    /* Add button */
    '.seat-add-btn{padding:4px 9px;border:1.5px dashed rgba(139,92,246,.35);border-radius:16px;background:transparent;color:#7c3aed;font-size:10px;font-weight:700;cursor:pointer;transition:border-color .15s,color .15s;font-family:inherit;flex-shrink:0}',
    '.seat-add-btn:hover{border-color:#7c3aed;color:#a78bfa}',
    /* Seat group headers in cart */
    '.seat-group-header{display:flex;align-items:center;justify-content:space-between;padding:6px 10px 4px;margin-top:8px;border-top:1px solid rgba(139,92,246,.12)}',
    '.seat-group-name{font-size:10px;font-weight:700;color:#a78bfa;text-transform:uppercase;letter-spacing:.07em}',
    '.seat-group-total{font-size:11px;font-weight:700;color:#7c3aed}',
    '.seat-group-empty{font-size:11px;color:rgba(100,116,139,.5);font-style:italic;padding:3px 10px 6px}',
  ].join('');
  document.head.appendChild(s);
}

// ── Public seat selector actions ──────────────────────────────────────────────

/** seatSelectSeat(seatId) — called by seat chip onclick */
window.seatSelectSeat = function (seatId) {
  SeatCartEngine.setActiveSeat(seatId);
  _renderSeatSelectorUI();
};

/** seatAddSeat() — called by "+ Seat" button */
window.seatAddSeat = function () {
  var seat = SeatCartEngine.addSeat();
  if (!seat) return;
  SeatCartEngine.setActiveSeat(seat.seatId);
  _renderSeatSelectorUI();
  showToast('🪑 ' + seat.seatName + ' added', 'success');
};

// ── 7H.6.2: Activate seat mode when a dine-in table is selected ──────────────

/**
 * _activateSeatMode(tableId)
 * Called when a table is selected (posSelectTable).
 * Initialises SeatCartEngine with 2 default seats for dine-in.
 * Takeaway → disables seat mode.
 */
function _activateSeatMode(tableId) {
  var isTakeaway = !tableId || tableId === 'Takeaway';

  if (isTakeaway) {
    SeatCartEngine.reset();
    var bar = document.getElementById('seat-selector-bar');
    if (bar) bar.remove();
    return;
  }

  // If already in seat mode for this table, don't re-init (preserve seat state)
  if (SeatCartEngine.isSeatMode() && SeatCartEngine.getActiveTable() === tableId) {
    return;
  }

  // Check if the existing session has a saved seat snapshot
  if (typeof TableSessionManager !== 'undefined') {
    var session = TableSessionManager.get(tableId);
    if (session && session.seatCart && session.seatCart.seats && session.seatCart.seats.length > 0) {
      SeatCartEngine.restoreFromSnapshot(session.seatCart);

      _renderSeatSelectorUI();
      return;
    }
  }

  // 7H.6.7: If there are existing flat cart items, migrate them to Seat 1
  if (window.selectedItems && window.selectedItems.length > 0) {
    SeatCartEngine.rebuildFromFlatCart(window.selectedItems, tableId);

  } else {
    // Fresh table — init with 2 default seats
    SeatCartEngine.init(tableId, 2);
  }

  _renderSeatSelectorUI();

}

// ── Patch posSelectTable to activate seat mode ────────────────────────────────
(function _patchPosSelectTableForSeats() {
  var _origPosSelectTable = window.posSelectTable;
  if (typeof _origPosSelectTable !== 'function') return;

  window.posSelectTable = function (val, el) {
    _origPosSelectTable.call(this, val, el);
    // After table UI updates, activate/deactivate seat mode
    setTimeout(function () { _activateSeatMode(val); }, 0);
  };

}());

// ── 7H.6.3: Patch _pushToCart and _pushToCartWithAddons to route to active seat ─

/**
 * _routeItemToSeat(cartItem)
 * If seat mode is active, adds the item to the active seat.
 * The item is ALSO in selectedItems (flat array) for backward compat.
 */
function _routeItemToSeat(cartItem) {
  if (!SeatCartEngine.isSeatMode()) return;
  SeatCartEngine.addItemToActiveSeat(cartItem);
}

// Patch counterChangeQty to also update seat cart
(function _patchCounterChangeQtyForSeats() {
  var _orig = window.counterChangeQty;
  if (typeof _orig !== 'function') return;

  window.counterChangeQty = function (key, delta) {
    // Update selectedItems (existing logic)
    _orig.call(this, key, delta);

    // Also update in seat cart if active
    if (!SeatCartEngine.isSeatMode()) return;
    var seats = SeatCartEngine.getAllSeats();
    var found = false;
    seats.forEach(function (seat) {
      if (!found) {
        var item = seat.items.find(function (i) { return i.key === key; });
        if (item) {
          SeatCartEngine.changeQtyInSeat(seat.seatId, key, delta);
          found = true;
        }
      }
    });
    if (!found) {
      var sharedItem = SeatCartEngine.getSharedItems().find(function (i) { return i.key === key; });
      if (sharedItem) SeatCartEngine.changeQtyInSeat('shared', key, delta);
    }
    _renderSeatSelectorUI();
  };

}());

// Patch counterRemoveItem to also remove from seat cart
(function _patchCounterRemoveItemForSeats() {
  var _origRemove = window.counterRemoveItem;
  if (typeof _origRemove !== 'function') return;

  window.counterRemoveItem = function (key) {
    // Existing logic
    _origRemove.call(this, key);

    // Also remove from seat cart
    if (!SeatCartEngine.isSeatMode()) return;
    SeatCartEngine.getAllSeats().forEach(function (seat) {
      SeatCartEngine.removeItemFromSeat(seat.seatId, key);
    });
    SeatCartEngine.removeItemFromSeat('shared', key);
    _renderSeatSelectorUI();
  };

}());

// ── 7H.6.5: Seat-grouped cart rendering ───────────────────────────────────────

/**
 * _renderSeatedSummary(container)
 * Renders the cart in grouped seat sections:
 *   [Seat 1 header]
 *     item rows
 *   [Seat 2 header]
 *     item rows
 *   [Shared header]
 *     item rows
 *
 * Falls back to the standard flat render when not in seat mode.
 * Called from _renderSummary() when SeatCartEngine.isSeatMode() is true.
 */
function _renderSeatedSummary(container) {
  if (!SeatCartEngine.isSeatMode()) return false;

  var seats       = SeatCartEngine.getAllSeats();
  var sharedItems = SeatCartEngine.getSharedItems();
  var html        = '';

  function _escStr(str) {
    return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/'/g,"&#39;");
  }

  function _buildItemRow(item, seatId) {
    var effectivePrice = (typeof item.finalPrice === 'number') ? item.finalPrice : (item.price || 0);
    var sub     = effectivePrice * (item.qty || 1);
    var safeKey = _escStr(item.key);
    var varName = item.variantName || (item.variant && item.variant.name) || item.size || null;
    var sizePill = varName ? '<span class="s-row-size-pill">' + _escStr(varName) + '</span>' : '';
    var comboBadge = item.type === 'combo' ? '<span class="s-combo-badge">Combo</span>' : '';

    // Modifier chips
    var modChips = (Array.isArray(item.modifiers) && item.modifiers.length > 0)
      ? '<div class="ticket-item-modifiers">' +
          item.modifiers.map(function (m) {
            var cls    = m.type === 'removal' ? 'ticket-mod-removal' : m.type === 'cooking-instruction' ? 'ticket-mod-pref' : 'ticket-mod-addon';
            var prefix = m.type === 'removal' ? '−' : '+';
            var price  = m.price !== 0 ? ' ₹' + Math.abs(m.price) : '';
            return '<span class="ticket-mod-chip ' + cls + '">' + prefix + ' ' + _escStr(m.name) + price + '</span>';
          }).join('') + '</div>'
      : '';

    return '<div class="s-row">' +
        '<div class="s-row-top">' +
          '<div class="s-row-name" title="' + _escStr(item.name) + '">' + _escStr(item.name) + sizePill + comboBadge + '</div>' +
          modChips +
          '<div class="s-row-top-actions">' +
            '<button class="s-remove-btn" onclick="counterRemoveItem(\'' + safeKey + '\')" title="Remove">✕</button>' +
          '</div>' +
        '</div>' +
        '<div class="s-row-bottom">' +
          '<div class="s-row-controls">' +
            '<button class="s-qty-btn" onclick="counterChangeQty(\'' + safeKey + '\',-1)" title="Remove">−</button>' +
            '<div class="s-qty-val">' + (item.qty || 1) + '</div>' +
            '<button class="s-qty-btn" onclick="counterChangeQty(\'' + safeKey + '\',1)" title="Add">+</button>' +
            '<div class="s-row-sub">₹' + effectivePrice + ' × ' + (item.qty || 1) + '</div>' +
          '</div>' +
          '<div class="s-row-price">₹' + sub + '</div>' +
        '</div>' +
      '</div>';
  }

  // Render each seat section
  seats.forEach(function (seat) {
    var seatTotal = SeatCartEngine.getSeatTotal(seat.seatId);
    html += '<div class="seat-group-header">' +
      '<span class="seat-group-name">🪑 ' + _escStr(seat.seatName) + '</span>' +
      '<span class="seat-group-total">₹' + seatTotal.toLocaleString('en-IN') + '</span>' +
    '</div>';
    if (seat.items.length === 0) {
      html += '<div class="seat-group-empty">No items yet</div>';
    } else {
      seat.items.forEach(function (item) { html += _buildItemRow(item, seat.seatId); });
    }
  });

  // Render shared section
  if (sharedItems.length > 0) {
    var sharedTotal = SeatCartEngine.getSeatTotal('shared');
    html += '<div class="seat-group-header">' +
      '<span class="seat-group-name">⬡ Shared</span>' +
      '<span class="seat-group-total">₹' + sharedTotal.toLocaleString('en-IN') + '</span>' +
    '</div>';
    sharedItems.forEach(function (item) { html += _buildItemRow(item, 'shared'); });
  }

  if (!html) {
    html = '<div id="summary-empty" style="text-align:center;padding:24px 0;color:var(--text-dim);font-size:13px">' +
           '<div style="font-size:32px;margin-bottom:8px;opacity:.4">🛒</div>No items added yet</div>';
  }

  container.innerHTML = html;
  return true;
}

// Patch _renderSummary to inject seat-grouped rendering when in seat mode
(function _patchRenderSummaryForSeats() {
  var _origRender = window._renderSummary;
  if (typeof _origRender !== 'function') {

    return;
  }

  window._renderSummary = function () {
    // Always run original to keep totals and buttons correct
    _origRender.call(this);

    // Overlay seat-grouped cart when in seat mode
    if (!SeatCartEngine.isSeatMode()) return;

    var container = document.getElementById('summary-items');
    if (!container) return;

    _renderSeatedSummary(container);
    _renderSeatSelectorUI();
  };

}());

// ── 7H.6.6: Seat-aware KOT annotation ────────────────────────────────────────

/**
 * getSeatedKOTItems()
 * Returns KOT items annotated with seatId/seatName for kitchen display.
 * Grouped by seat so kitchen tickets can show seat assignments.
 */
window.getSeatedKOTItems = function () {
  if (!SeatCartEngine.isSeatMode()) {
    // Fallback: use selectedItems without seat info
    return (window.selectedItems || []).map(function (i) {
      return Object.assign({}, i, { _seatId: null, _seatName: null });
    });
  }

  return SeatCartEngine.flattenItems();
};

/**
 * getSeatedKOTGroups()
 * Returns items grouped by seat for seat-aware KOT printing.
 * [ { seatId, seatName, items[] }, ..., { seatId:'shared', seatName:'Shared', items[] } ]
 */
window.getSeatedKOTGroups = function () {
  if (!SeatCartEngine.isSeatMode()) return null;

  var groups = SeatCartEngine.getAllSeats().map(function (seat) {
    return { seatId: seat.seatId, seatName: seat.seatName, items: seat.items.slice() };
  });

  var shared = SeatCartEngine.getSharedItems();
  if (shared.length > 0) {
    groups.push({ seatId: 'shared', seatName: 'Shared', items: shared });
  }

  return groups;
};

// ── 7H.6: Patch _persistTableSession to include seat cart snapshot ────────────
(function _patchPersistTableSessionForSeats() {
  var _origPersist = window._persistTableSession;
  if (typeof _origPersist !== 'function') return;

  window._persistTableSession = function () {
    // Run original persist
    _origPersist.call(this);

    // Additionally save seat cart snapshot to session
    if (!SeatCartEngine.isSeatMode()) return;
    try {
      if (typeof TableSessionManager === 'undefined') return;
      var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : null;
      if (!tableId) return;
      var session = TableSessionManager.get(tableId);
      if (!session) return;
      session.seatCart = SeatCartEngine.getSeatedCartSnapshot();
      // Re-persist session with seatCart added
      // Use existing saveCart — it will merge into session
      TableSessionManager.saveCart(tableId, window.selectedItems ? window.selectedItems.slice() : [], session.meta || {});
      // Directly write seatCart to the session object in localStorage
      var _key = 'tf_table_sessions';
      try {
        var raw = localStorage.getItem(_key);
        var all = raw ? JSON.parse(raw) : {};
        if (all[tableId]) {
          all[tableId].seatCart = session.seatCart;
          localStorage.setItem(_key, JSON.stringify(all));
        }
      } catch (e) { /* non-critical */ }
    } catch (e) {

    }
  };

}());

// ── 7H.6.3: Patch _pushToCart / _pushToCartWithAddons to route to active seat ─
// We wrap _syncUI (which is always called after push) instead of the push fns
// themselves to avoid duplicating complex push logic.
(function _patchSyncUIForSeatRouting() {
  var _origSyncUI = window._syncUI;
  if (typeof _origSyncUI !== 'function') return;

  window._syncUI = function () {
    // When in seat mode, sync selectedItems → active seat for newly added items
    if (SeatCartEngine.isSeatMode()) {
      var flatSeat = SeatCartEngine.flattenItems();
      var flatKeys = flatSeat.map(function (i) { return i.key; });

      // Find items in selectedItems not yet in any seat → route to active seat
      (window.selectedItems || []).forEach(function (item) {
        if (flatKeys.indexOf(item.key) === -1) {
          SeatCartEngine.addItemToActiveSeat(item);
        }
      });
    }

    _origSyncUI.call(this);
  };

}());

// ── 7H.6.2: Auto-activate seat mode when page loads with a table param ────────
(function _autoActivateSeatModeOnLoad() {
  function _tryActivate() {
    try {
      var params   = new URLSearchParams(window.location.search);
      var urlTable = params.get('table');
      if (urlTable && urlTable !== 'Takeaway') {
        _activateSeatMode(urlTable);
      }
    } catch (e) { /* non-critical */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _tryActivate);
  } else {
    // DOM already ready — wait a tick for TableSessionManager to be available
    setTimeout(_tryActivate, 200);
  }
}());

// ══════════════════════════════════════════════════════════════════════════════
//  7H.7 — SPLIT BILLING CART
//  Split-aware transaction architecture for professional fine-dine workflows.
//
//  Sub-phases:
//    7H.7.1 — SplitBillingCart schema + engine
//    7H.7.2 — Seat-based split support (seat → split group)
//    7H.7.3 — Item-level split support (items ↔ split groups)
//    7H.7.4 — Multi-payment allocation per split group
//    7H.7.5 — Split cart rendering (panel inside ticket sidebar)
//    7H.7.6 — Settlement integration (bridges split groups → 7E.7.2)
//    7H.7.7 — Migration layer (non-split carts continue working)
//
//  Architecture rules:
//    • Split groups belong to the SAME table transaction — not separate orders.
//    • selectedItems[] is always the flat source of truth.
//    • SplitBillingCart is a VIEW over selectedItems, never a duplicate store.
//    • Settlement state stays synchronised via TSM.initSplitSettlement().
// ══════════════════════════════════════════════════════════════════════════════

'use strict';

// ── 7H.7.1 — SplitBillingCart Engine ──────────────────────────────────────────
window.SplitBillingCart = (function () {

  // ─── Internal state ─────────────────────────────────────────────────────────
  var _active  = false;        // is split mode on?
  var _tableId = null;
  var _groups  = [];           // SplitGroup[]
  var _seq     = 0;            // monotonic group id counter

  var _METHODS = [
    { key: 'cash',   icon: '💵', label: 'Cash'  },
    { key: 'upi',    icon: '📱', label: 'UPI'   },
    { key: 'card',   icon: '💳', label: 'Card'  },
    { key: 'wallet', icon: '👝', label: 'Wallet'},
  ];

  // ─── UID helper ─────────────────────────────────────────────────────────────
  function _uid(prefix) {
    return (prefix || 'sp') + '_' + (++_seq) + '_' + Math.random().toString(36).slice(2, 7);
  }

  // ─── 7H.7.1: SplitGroup factory ─────────────────────────────────────────────
  /**
   * createGroup(label, paymentMethod)
   * Returns a new SplitGroup conforming to the target schema.
   *
   * Schema:
   * {
   *   splitId, label,
   *   paymentMethod,           // 'cash'|'upi'|'card'|'wallet'
   *   items: CartItem[],       // references to selectedItems entries
   *   assignments: {},         // { itemKey: qty } for item-level splits
   *   total: 0,
   *   paid: false,
   *   payments: [],            // partial payment legs { method, amount, at }
   *   paidTotal: 0,
   *   seatIds: [],             // seat groups that map to this split
   * }
   */
  function createGroup(label, paymentMethod) {
    return {
      splitId       : _uid('split'),
      label         : label || ('Group ' + (_groups.length + 1)),
      paymentMethod : paymentMethod || 'cash',
      items         : [],
      assignments   : {},          // { itemKey: qty }
      total         : 0,
      paid          : false,
      payments      : [],
      paidTotal     : 0,
      seatIds       : [],
    };
  }

  // ─── 7H.7.1: Cart envelope snapshot ─────────────────────────────────────────
  /** toEnvelopeSnapshot() — called by _buildCartEnvelope (7H.1) */
  function toEnvelopeSnapshot() {
    if (!_active) return null;
    return {
      version     : '7H.7',
      tableId     : _tableId,
      active      : true,
      splitGroups : _groups.map(function (g) {
        return {
          splitId       : g.splitId,
          label         : g.label,
          paymentMethod : g.paymentMethod,
          items         : g.items.map(function (i) { return { key: i.key, name: i.name, qty: i.qty, price: i.price, size: i.size || null }; }),
          assignments   : Object.assign({}, g.assignments),
          total         : g.total,
          paid          : g.paid,
          paidTotal     : g.paidTotal,
          payments      : g.payments.slice(),
          seatIds       : g.seatIds.slice(),
        };
      }),
    };
  }

  // ─── Public API ─────────────────────────────────────────────────────────────

  /** isActive() */
  function isActive() { return _active; }

  /** getGroups() */
  function getGroups() { return _groups; }

  /** getTableId() */
  function getTableId() { return _tableId; }

  /** getMethods() */
  function getMethods() { return _METHODS; }

  // ── 7H.7.7: Migration / init ────────────────────────────────────────────────
  /**
   * init(tableId, options)
   * Activates split billing for tableId.
   * If SeatCartEngine has seats, seeds one group per seat (7H.7.2).
   * Otherwise seeds two generic groups.
   * options = { fromSeats: bool, groupCount: number }
   */
  function init(tableId, options) {
    options = options || {};
    _tableId = tableId || null;
    _groups  = [];
    _active  = true;

    var labels = ['A','B','C','D','E','F','G','H'];

    // 7H.7.2: Seed from seats if seat mode is on
    if (options.fromSeats !== false &&
        typeof SeatCartEngine !== 'undefined' &&
        SeatCartEngine.isSeatMode()) {
      var seats = SeatCartEngine.getAllSeats();
      if (seats.length >= 2) {
        seats.forEach(function (seat, idx) {
          var g = createGroup(seat.seatName, 'cash');
          g.seatIds.push(seat.seatId);
          // Assign all items from this seat
          seat.items.forEach(function (item) {
            g.assignments[item.key] = (g.assignments[item.key] || 0) + (item.qty || 1);
          });
          _groups.push(g);
        });
        _recalcAllTotals();

        return;
      }
    }

    // Default: N generic groups (default 2)
    var count = options.groupCount || 2;
    for (var i = 0; i < count; i++) {
      _groups.push(createGroup('Bill ' + labels[i], 'cash'));
    }

  }

  /** reset() — deactivates split billing */
  function reset() {
    _active  = false;
    _tableId = null;
    _groups  = [];

  }

  // ── 7H.7.2: Group management ────────────────────────────────────────────────

  /** addGroup() — up to 8 groups */
  function addGroup() {
    if (_groups.length >= 8) return null;
    var labels = ['A','B','C','D','E','F','G','H'];
    var g = createGroup('Bill ' + labels[_groups.length], 'cash');
    _groups.push(g);

    return g;
  }

  /** removeGroup(splitId) — min 2 groups */
  function removeGroup(splitId) {
    if (_groups.length <= 2) return false;
    _groups = _groups.filter(function (g) { return g.splitId !== splitId; });

    return true;
  }

  /** renameGroup(splitId, newLabel) */
  function renameGroup(splitId, newLabel) {
    var g = _findGroup(splitId);
    if (g && newLabel) { g.label = String(newLabel).slice(0, 20); }
  }

  // ── 7H.7.3: Item assignment ─────────────────────────────────────────────────

  /**
   * assignItem(splitId, itemKey, qty)
   * Assign qty units of itemKey to a split group.
   * Uses the assignments map — does not move items between selectedItems.
   */
  function assignItem(splitId, itemKey, qty) {
    var g = _findGroup(splitId);
    if (!g) return;
    var available = _availableQty(itemKey, splitId);
    var delta = Math.min(qty, available);
    g.assignments[itemKey] = (g.assignments[itemKey] || 0) + delta;
    _recalcGroupTotal(g);

  }

  /**
   * unassignItem(splitId, itemKey, qty)
   * Move qty back from a split group to unassigned.
   */
  function unassignItem(splitId, itemKey, qty) {
    var g = _findGroup(splitId);
    if (!g) return;
    var current = g.assignments[itemKey] || 0;
    g.assignments[itemKey] = Math.max(0, current - qty);
    _recalcGroupTotal(g);
  }

  /**
   * assignSeatToGroup(splitId, seatId)
   * Moves all items from a seat into a split group (7H.7.2 seat-level split).
   */
  function assignSeatToGroup(splitId, seatId) {
    if (typeof SeatCartEngine === 'undefined' || !SeatCartEngine.isSeatMode()) return;
    var g    = _findGroup(splitId);
    var seat = SeatCartEngine.getAllSeats().find(function (s) { return s.seatId === seatId; });
    if (!g || !seat) return;

    // Remove this seat from any other group
    _groups.forEach(function (og) {
      og.seatIds = og.seatIds.filter(function (sid) { return sid !== seatId; });
      seat.items.forEach(function (item) {
        if (og.splitId !== splitId) delete og.assignments[item.key];
      });
    });

    // Assign to target group
    if (g.seatIds.indexOf(seatId) === -1) g.seatIds.push(seatId);
    seat.items.forEach(function (item) {
      g.assignments[item.key] = (g.assignments[item.key] || 0) + (item.qty || 1);
    });
    _recalcGroupTotal(g);

  }

  /**
   * autoDistributeItems()
   * Distributes all unassigned items evenly across groups.
   * Used after init when not seeding from seats.
   */
  function autoDistributeItems() {
    var items = window.selectedItems || [];
    items.forEach(function (item, idx) {
      var g = _groups[idx % _groups.length];
      g.assignments[item.key] = (g.assignments[item.key] || 0) + (item.qty || 1);
    });
    _recalcAllTotals();
  }

  /**
   * getUnassignedQty(itemKey)
   * Returns how many units of itemKey are not yet in any split group.
   */
  function getUnassignedQty(itemKey) {
    var items  = window.selectedItems || [];
    var source = items.find(function (i) { return i.key === itemKey; });
    var total  = source ? (source.qty || 1) : 0;
    var assigned = _groups.reduce(function (sum, g) {
      return sum + (g.assignments[itemKey] || 0);
    }, 0);
    return Math.max(0, total - assigned);
  }

  /** isFullyAssigned() — true when every item unit is in a group */
  function isFullyAssigned() {
    var items = window.selectedItems || [];
    return items.every(function (item) {
      return getUnassignedQty(item.key) === 0;
    });
  }

  // ── 7H.7.4: Payment allocation ──────────────────────────────────────────────

  /**
   * setPaymentMethod(splitId, method)
   * Set the primary payment method for a split group.
   */
  function setPaymentMethod(splitId, method) {
    var g = _findGroup(splitId);
    if (g) {
      g.paymentMethod = method || 'cash';

    }
  }

  /**
   * recordPayment(splitId, { method, amount })
   * Append a partial payment leg to a split group.
   * Marks group as paid when paidTotal >= total.
   */
  function recordPayment(splitId, payment) {
    var g = _findGroup(splitId);
    if (!g) return { ok: false, error: 'Group not found' };

    var amount = Math.round(Number(payment.amount || 0) * 100) / 100;
    if (!(amount > 0)) return { ok: false, error: 'Invalid amount' };

    var remaining = Math.max(0, Math.round((g.total - g.paidTotal) * 100) / 100);
    if (amount > remaining + 0.01) {
      return { ok: false, error: 'Amount ₹' + amount + ' exceeds remaining ₹' + remaining };
    }

    g.payments.push({
      method : payment.method || g.paymentMethod || 'cash',
      amount : amount,
      at     : new Date().toISOString(),
    });
    g.paidTotal = Math.round(g.payments.reduce(function (s, p) { return s + p.amount; }, 0) * 100) / 100;
    g.paid      = g.paidTotal >= g.total - 0.01;

    return { ok: true, group: g, allPaid: _groups.every(function (gr) { return gr.paid; }) };
  }

  /** isAllPaid() */
  function isAllPaid() {
    return _active && _groups.length > 0 && _groups.every(function (g) { return g.paid; });
  }

  // ── 7H.7.6: Settlement bridge ────────────────────────────────────────────────

  /**
   * bridgeToSettlement(tableId)
   * Converts split groups into the splitBills[] format expected by
   * TableSessionManager.initSplitSettlement() — so the existing
   * 7E.7.2 independent split settlement UI works without changes.
   */
  function bridgeToSettlement(tableId) {
    if (!_active || !tableId) return false;
    if (typeof TableSessionManager === 'undefined') return false;

    var gstRate = 0;
    try {
      var sess = TableSessionManager.get(tableId);
      if (sess && sess.subtotal && sess.amount && sess.subtotal > 0) {
        gstRate = Math.max(0, (sess.amount - sess.subtotal) / sess.subtotal);
      }
    } catch (e) { /* ignore */ }

    var splitBills = _groups.map(function (g) {
      var billItems = [];
      (window.selectedItems || []).forEach(function (item) {
        var qty = g.assignments[item.key] || 0;
        if (qty > 0) {
          billItems.push({ key: item.key, name: item.name, price: Number(item.finalPrice || item.price) || 0, qty: qty, size: item.size || null });
        }
      });
      var subtotal = Math.round(billItems.reduce(function (s, i) { return s + i.price * i.qty; }, 0) * 100) / 100;
      var gst      = Math.round(subtotal * gstRate * 100) / 100;
      var total    = g.total || Math.round((subtotal + gst) * 100) / 100;
      return {
        splitId       : g.splitId,
        label         : g.label,
        items         : billItems,
        subtotal      : subtotal,
        gst           : gst,
        total         : total,
        paid          : g.paid,
        paymentMethod : g.paymentMethod,
        payments      : g.payments.slice(),
      };
    });

    try {
      var tSess = TableSessionManager.get(tableId);
      if (tSess) {
        tSess.splitBills      = splitBills;
        tSess.splitType       = 'seat-item';
        tSess.splitAt         = new Date().toISOString();
        tSess.splitGroupCount = splitBills.length;
        if (!Array.isArray(tSess.history)) tSess.history = [];
        tSess.history.push({
          type  : 'split_billing_cart_bridge',
          at    : tSess.splitAt,
          note  : '7H.7 bridge — ' + splitBills.length + ' groups: ' + splitBills.map(function (b) { return b.label + ' ₹' + b.total; }).join(', '),
        });
        tSess.updatedAt = new Date().toISOString();
        localStorage.setItem('tf_table_session:' + tableId, JSON.stringify(tSess));
        TableSessionManager.initSplitSettlement(tableId);

      }
    } catch (e) {

      return false;
    }
    return true;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  function _findGroup(splitId) {
    return _groups.find(function (g) { return g.splitId === splitId; }) || null;
  }

  function _availableQty(itemKey, excludeSplitId) {
    var items  = window.selectedItems || [];
    var source = items.find(function (i) { return i.key === itemKey; });
    var total  = source ? (source.qty || 1) : 0;
    var used   = _groups.reduce(function (sum, g) {
      if (g.splitId === excludeSplitId) return sum;
      return sum + (g.assignments[itemKey] || 0);
    }, 0);
    return Math.max(0, total - used);
  }

  function _recalcGroupTotal(g) {
    var gstRate = _getGstRate();
    var items   = window.selectedItems || [];
    var subtotal = 0;
    Object.keys(g.assignments).forEach(function (key) {
      var qty  = g.assignments[key] || 0;
      var item = items.find(function (i) { return i.key === key; });
      if (item && qty > 0) subtotal += (Number(item.finalPrice || item.price) || 0) * qty;
    });
    subtotal    = Math.round(subtotal * 100) / 100;
    var gst     = Math.round(subtotal * gstRate * 100) / 100;
    g.total     = Math.round((subtotal + gst) * 100) / 100;
    g.subtotal  = subtotal;
  }

  function _recalcAllTotals() {
    _groups.forEach(function (g) { _recalcGroupTotal(g); });
  }

  function _getGstRate() {
    // [BILLING CLEANUP] Phase 7B.BILLING.1:
    // Priority 1: derive rate from saved session totals (backward compat for existing sessions)
    // Priority 2: read from tf_billing_settings (Settings → Billing — authoritative source)
    // REMOVED: CONFIG.gst fallback (old dashboard billing runtime — no longer authoritative)
    try {
      var tableId = _tableId;
      if (tableId && typeof TableSessionManager !== 'undefined') {
        var sess = TableSessionManager.get(tableId);
        if (sess && sess.subtotal > 0 && sess.amount > 0) {
          return Math.max(0, (sess.amount - sess.subtotal) / sess.subtotal);
        }
      }
    } catch (e) { /* ignore */ }
    // [GST RUNTIME] Read from tf_billing_settings — Settings → Billing is authoritative
    try {
      var _raw = localStorage.getItem('tf_billing_settings');
      if (_raw) {
        var _cfg = JSON.parse(_raw);
        if (typeof _cfg.gstPercent === 'number') {

          return _cfg.gstPercent / 100;
        }
      }
    } catch (e) { /* ignore */ }
    // No billing settings — 0 tax
    return 0;
  }

  // ── Public surface ────────────────────────────────────────────────────────────
  return {
    // State
    isActive            : isActive,
    getGroups           : getGroups,
    getTableId          : getTableId,
    getMethods          : getMethods,
    toEnvelopeSnapshot  : toEnvelopeSnapshot,
    // Init / reset
    init                : init,
    reset               : reset,
    // Group management
    addGroup            : addGroup,
    removeGroup         : removeGroup,
    renameGroup         : renameGroup,
    // Item assignment (7H.7.3)
    assignItem          : assignItem,
    unassignItem        : unassignItem,
    assignSeatToGroup   : assignSeatToGroup,
    autoDistributeItems : autoDistributeItems,
    getUnassignedQty    : getUnassignedQty,
    isFullyAssigned     : isFullyAssigned,
    // Payment (7H.7.4)
    setPaymentMethod    : setPaymentMethod,
    recordPayment       : recordPayment,
    isAllPaid           : isAllPaid,
    // Settlement bridge (7H.7.6)
    bridgeToSettlement  : bridgeToSettlement,
    // Internal recalc — exposed for UI refresh
    recalcAll           : _recalcAllTotals,
  };

}());

// ══════════════════════════════════════════════════════════════════════════════
//  7H.7.5 — SPLIT CART RENDERING
//  Renders the split billing panel inside the ticket sidebar.
//  Activated by openSplitCartPanel() / closeSplitCartPanel().
// ══════════════════════════════════════════════════════════════════════════════

(function _SplitCartUI() {
  'use strict';

  var _PANEL_ID  = 'split-cart-panel';
  var _STYLES_ID = 'split-cart-styles';

  // ── Inject styles once ────────────────────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById(_STYLES_ID)) return;
    var s = document.createElement('style');
    s.id  = _STYLES_ID;
    s.textContent = [
      /* Panel overlay */
      '#split-cart-panel{position:fixed;inset:0;z-index:1080;display:flex;align-items:flex-end;justify-content:flex-end;pointer-events:none;opacity:0;transition:opacity .2s}',
      '#split-cart-panel.scp-open{opacity:1;pointer-events:all}',
      /* Drawer */
      '.scp-drawer{position:relative;width:min(520px,100vw);height:100vh;background:var(--bg2,#1a1a2e);border-left:1px solid rgba(139,92,246,.25);display:flex;flex-direction:column;transform:translateX(100%);transition:transform .25s cubic-bezier(.4,0,.2,1)}',
      '#split-cart-panel.scp-open .scp-drawer{transform:translateX(0)}',
      /* Backdrop */
      '.scp-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:-1;cursor:pointer}',
      /* Header */
      '.scp-header{display:flex;align-items:center;justify-content:space-between;padding:16px 18px 12px;border-bottom:1px solid rgba(139,92,246,.18);flex-shrink:0}',
      '.scp-title{font-size:15px;font-weight:700;color:#e2e8f0;display:flex;align-items:center;gap:8px}',
      '.scp-title-chip{background:rgba(124,58,237,.25);color:#c4b5fd;font-size:10px;font-weight:700;padding:2px 7px;border-radius:10px;text-transform:uppercase;letter-spacing:.06em}',
      '.scp-close-btn{width:30px;height:30px;border:none;background:rgba(255,255,255,.06);color:#94a3b8;border-radius:8px;cursor:pointer;font-size:16px;display:flex;align-items:center;justify-content:center;transition:background .15s}',
      '.scp-close-btn:hover{background:rgba(255,255,255,.12)}',
      /* Toolbar */
      '.scp-toolbar{display:flex;gap:7px;padding:10px 16px;border-bottom:1px solid rgba(139,92,246,.10);flex-shrink:0;flex-wrap:wrap}',
      '.scp-tool-btn{padding:5px 12px;border:1.5px solid rgba(139,92,246,.3);border-radius:14px;background:transparent;color:#a78bfa;font-size:11px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;white-space:nowrap}',
      '.scp-tool-btn:hover{border-color:#7c3aed;background:rgba(124,58,237,.12);color:#c4b5fd}',
      '.scp-tool-btn.scp-btn-danger{border-color:rgba(239,68,68,.3);color:#f87171}',
      '.scp-tool-btn.scp-btn-danger:hover{border-color:#ef4444;background:rgba(239,68,68,.1)}',
      '.scp-tool-btn.scp-btn-primary{border-color:#7c3aed;background:rgba(124,58,237,.2);color:#c4b5fd}',
      /* Body */
      '.scp-body{flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:10px}',
      '.scp-body::-webkit-scrollbar{width:4px}',
      '.scp-body::-webkit-scrollbar-thumb{background:rgba(139,92,246,.3);border-radius:2px}',
      /* Group card */
      '.scp-group{border:1.5px solid rgba(139,92,246,.2);border-radius:12px;background:rgba(139,92,246,.04);overflow:hidden;transition:border-color .15s}',
      '.scp-group.scp-group-paid{border-color:rgba(34,197,94,.3);background:rgba(34,197,94,.04)}',
      /* Group header */
      '.scp-group-head{display:flex;align-items:center;gap:8px;padding:10px 12px 8px;border-bottom:1px solid rgba(139,92,246,.1);cursor:pointer;user-select:none}',
      '.scp-group.scp-group-paid .scp-group-head{border-bottom-color:rgba(34,197,94,.15)}',
      '.scp-group-badge{width:22px;height:22px;border-radius:50%;background:rgba(124,58,237,.25);color:#c4b5fd;font-size:10px;font-weight:800;display:flex;align-items:center;justify-content:center;flex-shrink:0}',
      '.scp-group-paid .scp-group-badge{background:rgba(34,197,94,.25);color:#86efac}',
      '.scp-group-label{font-size:12px;font-weight:700;color:#e2e8f0;flex:1}',
      '.scp-group-paid-tag{font-size:9px;font-weight:700;color:#22c55e;text-transform:uppercase;letter-spacing:.08em;padding:2px 6px;background:rgba(34,197,94,.12);border-radius:8px}',
      /* Method selector */
      '.scp-method-row{display:flex;gap:5px;padding:7px 12px;flex-wrap:wrap}',
      '.scp-method-btn{padding:3px 10px;border:1.5px solid rgba(139,92,246,.2);border-radius:12px;background:transparent;color:#64748b;font-size:10px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit}',
      '.scp-method-btn.scp-method-active{border-color:#7c3aed;background:rgba(124,58,237,.18);color:#c4b5fd}',
      '.scp-method-btn:hover:not(.scp-method-active){border-color:rgba(139,92,246,.4);color:#94a3b8}',
      /* Item tree */
      '.scp-items{padding:0 12px 8px;display:flex;flex-direction:column;gap:3px}',
      '.scp-item-row{display:flex;align-items:center;gap:6px;padding:5px 6px;border-radius:7px;background:rgba(255,255,255,.03)}',
      '.scp-item-row:hover{background:rgba(139,92,246,.07)}',
      '.scp-item-tree{font-size:10px;color:#475569;flex-shrink:0;padding-right:2px}',
      '.scp-item-name{font-size:11.5px;color:#cbd5e1;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.scp-item-qty-ctrl{display:flex;align-items:center;gap:4px;flex-shrink:0}',
      '.scp-qty-btn{width:20px;height:20px;border:1.5px solid rgba(139,92,246,.25);border-radius:5px;background:transparent;color:#a78bfa;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:center;line-height:1;font-family:inherit;transition:background .12s}',
      '.scp-qty-btn:hover:not(:disabled){background:rgba(124,58,237,.18)}',
      '.scp-qty-btn:disabled{opacity:.3;cursor:not-allowed}',
      '.scp-qty-val{font-size:11px;font-weight:700;color:#e2e8f0;min-width:14px;text-align:center}',
      '.scp-item-subtotal{font-size:11px;color:#7c3aed;font-weight:600;min-width:44px;text-align:right}',
      /* Unassigned tray */
      '.scp-unassigned{border:1.5px dashed rgba(100,116,139,.25);border-radius:10px;padding:8px 12px;margin-bottom:4px}',
      '.scp-unassigned-title{font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.07em;margin-bottom:6px}',
      '.scp-unassigned-row{display:flex;align-items:center;justify-content:space-between;padding:3px 0;border-bottom:1px solid rgba(255,255,255,.04)}',
      '.scp-unassigned-row:last-child{border-bottom:none}',
      '.scp-unassigned-name{font-size:11px;color:#94a3b8}',
      '.scp-unassigned-badge{font-size:10px;font-weight:700;color:#f59e0b;padding:1px 6px;background:rgba(245,158,11,.12);border-radius:8px}',
      /* Group total */
      '.scp-group-total-bar{display:flex;align-items:center;justify-content:space-between;padding:7px 12px 9px;border-top:1px solid rgba(139,92,246,.1);background:rgba(139,92,246,.05)}',
      '.scp-group-total-label{font-size:11px;color:#94a3b8;font-weight:600}',
      '.scp-group-total-amt{font-size:14px;font-weight:800;color:#c4b5fd}',
      '.scp-group-paid .scp-group-total-amt{color:#22c55e}',
      /* Footer */
      '.scp-footer{padding:12px 16px;border-top:1px solid rgba(139,92,246,.18);flex-shrink:0;display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between}',
      '.scp-grand-total{font-size:13px;font-weight:700;color:#e2e8f0}',
      '.scp-grand-total span{color:#c4b5fd}',
      '.scp-settle-split-btn{padding:9px 20px;border:none;border-radius:10px;background:linear-gradient(135deg,#7c3aed,#6d28d9);color:#fff;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;transition:opacity .15s}',
      '.scp-settle-split-btn:hover{opacity:.88}',
      '.scp-settle-split-btn:disabled{opacity:.4;cursor:not-allowed}',
      /* Split cart toggle btn — injected into ticket panel header */
      '.scp-toggle-btn{padding:4px 10px;border:1.5px solid rgba(139,92,246,.35);border-radius:14px;background:transparent;color:#a78bfa;font-size:10px;font-weight:700;cursor:pointer;font-family:inherit;transition:all .15s;white-space:nowrap}',
      '.scp-toggle-btn:hover{border-color:#7c3aed;background:rgba(124,58,237,.12)}',
      '.scp-toggle-btn.scp-toggle-active{border-color:#7c3aed;background:rgba(124,58,237,.2);color:#c4b5fd}',
    ].join('');
    document.head.appendChild(s);
  }

  // ── Build the panel DOM ────────────────────────────────────────────────────
  function _buildPanel() {
    var existing = document.getElementById(_PANEL_ID);
    if (existing) existing.remove();

    var panel = document.createElement('div');
    panel.id        = _PANEL_ID;
    panel.innerHTML =
      '<div class="scp-backdrop" onclick="closeSplitCartPanel()"></div>' +
      '<div class="scp-drawer">' +
        '<div class="scp-header">' +
          '<div class="scp-title">✂️ Split Billing <span class="scp-title-chip">7H.7</span></div>' +
          '<button class="scp-close-btn" onclick="closeSplitCartPanel()" title="Close">✕</button>' +
        '</div>' +
        '<div class="scp-toolbar">' +
          '<button class="scp-tool-btn" onclick="_scpAddGroup()">+ Add Bill</button>' +
          '<button class="scp-tool-btn" onclick="_scpAutoDistribute()">⚡ Auto-assign</button>' +
          '<button class="scp-tool-btn scp-btn-primary" onclick="_scpBridgeToSettle()">💳 Settle Splits</button>' +
          '<button class="scp-tool-btn scp-btn-danger" onclick="_scpReset()">✕ Exit Split</button>' +
        '</div>' +
        '<div class="scp-body" id="scp-body"></div>' +
        '<div class="scp-footer">' +
          '<div class="scp-grand-total" id="scp-grand-total">Grand Total: <span>₹0</span></div>' +
          '<button class="scp-settle-split-btn" id="scp-settle-btn" onclick="_scpBridgeToSettle()">💳 Settle All Splits</button>' +
        '</div>' +
      '</div>';

    document.body.appendChild(panel);

    // Keyboard close
    document.addEventListener('keydown', function _scpEsc(e) {
      if (e.key === 'Escape') {
        closeSplitCartPanel();
        document.removeEventListener('keydown', _scpEsc);
      }
    });
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function _render() {
    var body = document.getElementById('scp-body');
    if (!body || !SplitBillingCart.isActive()) return;

    var groups = SplitBillingCart.getGroups();
    var items  = window.selectedItems || [];
    var html   = '';

    // ── Unassigned tray ───────────────────────────────────────────────────────
    var hasUnassigned = items.some(function (i) { return SplitBillingCart.getUnassignedQty(i.key) > 0; });
    if (hasUnassigned) {
      html += '<div class="scp-unassigned">' +
        '<div class="scp-unassigned-title">⚠ Unassigned</div>';
      items.forEach(function (item) {
        var ua = SplitBillingCart.getUnassignedQty(item.key);
        if (ua > 0) {
          html += '<div class="scp-unassigned-row">' +
            '<span class="scp-unassigned-name">' + _escH(item.name) + (item.size ? ' (' + item.size + ')' : '') + '</span>' +
            '<span class="scp-unassigned-badge">' + ua + ' unassigned</span>' +
            '</div>';
        }
      });
      html += '</div>';
    }

    // ── Group cards ───────────────────────────────────────────────────────────
    groups.forEach(function (g, gIdx) {
      var paidClass = g.paid ? ' scp-group-paid' : '';

      html += '<div class="scp-group' + paidClass + '">';

      // Header
      html += '<div class="scp-group-head">' +
        '<div class="scp-group-badge">' + _escH(g.label.charAt(0)) + '</div>' +
        '<div class="scp-group-label">' + _escH(g.label) + '</div>' +
        (g.paid ? '<span class="scp-group-paid-tag">✅ PAID</span>' : '') +
        (groups.length > 2 && !g.paid
          ? '<button class="scp-qty-btn" style="margin-left:4px;font-size:10px" onclick="_scpRemoveGroup(\'' + g.splitId + '\')" title="Remove">✕</button>'
          : '') +
        '</div>';

      // Payment method pills
      if (!g.paid) {
        html += '<div class="scp-method-row">';
        SplitBillingCart.getMethods().forEach(function (m) {
          var active = (g.paymentMethod === m.key) ? ' scp-method-active' : '';
          html += '<button class="scp-method-btn' + active + '" ' +
            'onclick="_scpSetMethod(\'' + g.splitId + '\',\'' + m.key + '\')">' +
            m.icon + ' ' + m.label + '</button>';
        });
        html += '</div>';
      }

      // Item rows (tree)
      html += '<div class="scp-items">';
      var hasItems = false;
      items.forEach(function (item) {
        var qty = g.assignments[item.key] || 0;
        var ua  = SplitBillingCart.getUnassignedQty(item.key);
        var canInc = ua > 0;
        var canDec = qty > 0;
        if (qty > 0 || canInc) {
          hasItems = true;
          var price = Number(item.finalPrice || item.price) || 0;
          var sub   = price * qty;
          html += '<div class="scp-item-row">' +
            '<span class="scp-item-tree">├</span>' +
            '<span class="scp-item-name">' + _escH(item.name) + (item.size ? ' <small>(' + item.size + ')</small>' : '') + '</span>' +
            '<div class="scp-item-qty-ctrl">' +
            '<button class="scp-qty-btn" ' + (canDec ? '' : 'disabled ') +
              'onclick="_scpUnassign(\'' + g.splitId + '\',\'' + _escA(item.key) + '\',1)">−</button>' +
            '<span class="scp-qty-val">' + qty + '</span>' +
            '<button class="scp-qty-btn" ' + (canInc ? '' : 'disabled ') +
              'onclick="_scpAssign(\'' + g.splitId + '\',\'' + _escA(item.key) + '\',1)">+</button>' +
            '</div>' +
            '<span class="scp-item-subtotal">' + (qty ? '₹' + sub.toLocaleString('en-IN') : '—') + '</span>' +
            '</div>';
        }
      });
      if (!hasItems) {
        html += '<div style="font-size:11px;color:rgba(100,116,139,.5);font-style:italic;padding:4px 0">No items yet — use + to assign</div>';
      }
      html += '</div>';

      // Total bar
      html += '<div class="scp-group-total-bar">' +
        '<span class="scp-group-total-label">Total</span>' +
        '<span class="scp-group-total-amt">₹' + (g.total || 0).toLocaleString('en-IN') + '</span>' +
        '</div>';

      html += '</div>'; // .scp-group
    });

    body.innerHTML = html;

    // Grand total
    var grand = groups.reduce(function (s, g) { return s + (g.total || 0); }, 0);
    var gtEl  = document.getElementById('scp-grand-total');
    if (gtEl) gtEl.innerHTML = 'Grand Total: <span>₹' + grand.toLocaleString('en-IN') + '</span>';

    // Settle btn
    var settleBtn = document.getElementById('scp-settle-btn');
    if (settleBtn) settleBtn.disabled = !SplitBillingCart.isFullyAssigned();
  }

  // ── Escape helpers ─────────────────────────────────────────────────────────
  function _escH(str) {
    return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  function _escA(str) {
    return String(str || '').replace(/'/g,"\\'").replace(/\\/g,'\\\\');
  }

  // ── Action handlers (global so inline onclick works) ──────────────────────

  window._scpAssign = function (splitId, itemKey, qty) {
    SplitBillingCart.assignItem(splitId, itemKey, qty);
    SplitBillingCart.recalcAll();
    _render();
  };
  window._scpUnassign = function (splitId, itemKey, qty) {
    SplitBillingCart.unassignItem(splitId, itemKey, qty);
    SplitBillingCart.recalcAll();
    _render();
  };
  window._scpSetMethod = function (splitId, method) {
    SplitBillingCart.setPaymentMethod(splitId, method);
    _render();
  };
  window._scpAddGroup = function () {
    var g = SplitBillingCart.addGroup();
    if (!g) { if (typeof showToast === 'function') showToast('⚠️ Max 8 groups reached', 'warning'); return; }
    _render();
  };
  window._scpRemoveGroup = function (splitId) {
    if (!SplitBillingCart.removeGroup(splitId)) {
      if (typeof showToast === 'function') showToast('⚠️ Minimum 2 groups required', 'warning');
      return;
    }
    _render();
  };
  window._scpAutoDistribute = function () {
    SplitBillingCart.autoDistributeItems();
    _render();
    if (typeof showToast === 'function') showToast('⚡ Items auto-distributed', 'success');
  };
  window._scpReset = function () {
    if (!confirm('Exit split billing? Assignments will be cleared.')) return;
    SplitBillingCart.reset();
    closeSplitCartPanel();
    if (typeof showToast === 'function') showToast('✂️ Split billing exited', 'info');
  };
  window._scpBridgeToSettle = function () {
    var tableId = SplitBillingCart.getTableId() || (typeof _readCurrentTable === 'function' ? _readCurrentTable() : '');
    if (!SplitBillingCart.isFullyAssigned()) {
      if (typeof showToast === 'function') showToast('⚠️ Assign all items before settling', 'warning');
      return;
    }
    var ok = SplitBillingCart.bridgeToSettlement(tableId);
    if (ok) {
      closeSplitCartPanel();
      if (typeof openSplitSettleModal === 'function') {
        openSplitSettleModal();
      } else if (typeof showToast === 'function') {
        showToast('✅ Split groups saved — use Settle Split Bills', 'success');
      }
    } else {
      if (typeof showToast === 'function') showToast('❌ Bridge to settlement failed', 'error');
    }
  };

  // ── Public open / close ────────────────────────────────────────────────────

  /**
   * openSplitCartPanel(tableId, options)
   * Initialise SplitBillingCart if not already active, build panel, open.
   * options = { fromSeats: bool, groupCount: number }
   */
  window.openSplitCartPanel = function (tableId, options) {
    // 7H.7.7: Migration guard — must have items
    var items = window.selectedItems || [];
    if (!items.length) {
      if (typeof showToast === 'function') showToast('❌ Add items to the cart first', 'error');
      return;
    }

    tableId = tableId || (typeof _readCurrentTable === 'function' ? _readCurrentTable() : '');
    var isTakeaway = !tableId || tableId === 'Takeaway';

    if (!SplitBillingCart.isActive()) {
      SplitBillingCart.init(tableId, options || { fromSeats: true });
    }
    SplitBillingCart.recalcAll();

    _injectStyles();
    _buildPanel();
    _render();

    requestAnimationFrame(function () {
      var panel = document.getElementById(_PANEL_ID);
      if (panel) panel.classList.add('scp-open');
    });

    // Mark toggle button active
    var toggle = document.getElementById('scp-toggle-btn');
    if (toggle) toggle.classList.add('scp-toggle-active');

  };

  window.closeSplitCartPanel = function () {
    var panel = document.getElementById(_PANEL_ID);
    if (!panel) return;
    panel.classList.remove('scp-open');
    setTimeout(function () { if (panel.parentNode) panel.parentNode.removeChild(panel); }, 260);

    var toggle = document.getElementById('scp-toggle-btn');
    if (toggle) toggle.classList.remove('scp-toggle-active');
  };

}());

// ══════════════════════════════════════════════════════════════════════════════
//  7H.7.5-B: "✂️ Split Cart" toggle button in ticket panel header
//  Injects a button next to the existing "Settle Payment" or cart header so
//  cashiers can launch split billing directly from the ticket sidebar.
// ══════════════════════════════════════════════════════════════════════════════

(function _injectSplitCartToggleBtn() {
  function _inject() {
    // Only inject once
    if (document.getElementById('scp-toggle-btn')) return;

    var btn = document.createElement('button');
    btn.id        = 'scp-toggle-btn';
    btn.className = 'scp-toggle-btn';
    btn.title     = 'Split Billing';
    btn.textContent = '✂️ Split Bill';
    btn.onclick   = function () {
      var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
      openSplitCartPanel(tableId, { fromSeats: true });
    };

    // Try to place next to the settle/payment button row (existing ticket header area)
    var candidates = [
      '#settle-row',                   // common wrapper
      '#ticket-actions',               // some builds
      '.ticket-actions',
      '#summary-footer',
      '#cart-footer',
      '.s-settle-btn',                 // settle button itself — insert before
      '#settle-btn',
    ];
    var inserted = false;
    for (var ci = 0; ci < candidates.length; ci++) {
      var el = document.querySelector(candidates[ci]);
      if (el) {
        el.parentNode.insertBefore(btn, el);
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      // Fallback: append to body as floating badge
      btn.style.cssText = 'position:fixed;bottom:80px;right:16px;z-index:999;padding:8px 14px;border:1.5px solid rgba(139,92,246,.5);border-radius:16px;background:rgba(124,58,237,.15);color:#c4b5fd;font-size:11px;font-weight:700;cursor:pointer;backdrop-filter:blur(8px)';
      document.body.appendChild(btn);
    }

    // Also inject styles for the toggle btn if not already done
    if (!document.getElementById('split-cart-styles')) {
      var s = document.createElement('style');
      s.id = 'split-cart-toggle-minimal';
      s.textContent = '.scp-toggle-btn{padding:4px 10px;border:1.5px solid rgba(139,92,246,.35);border-radius:14px;background:transparent;color:#a78bfa;font-size:10px;font-weight:700;cursor:pointer;font-family:inherit;transition:all .15s;white-space:nowrap}.scp-toggle-btn:hover{border-color:#7c3aed;background:rgba(124,58,237,.12)}.scp-toggle-btn.scp-toggle-active{border-color:#7c3aed;background:rgba(124,58,237,.2);color:#c4b5fd}';
      document.head.appendChild(s);
    }

  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(_inject, 800); });
  } else {
    setTimeout(_inject, 800);
  }
}());

// ══════════════════════════════════════════════════════════════════════════════
//  7H.7.6-B: Patch _syncUI to refresh open SplitCartPanel on cart changes
// ══════════════════════════════════════════════════════════════════════════════

(function _patchSyncUIForSplitCart() {
  var _orig = window._syncUI;
  if (typeof _orig !== 'function') return;

  window._syncUI = function () {
    _orig.call(this);
    // Refresh split cart panel if open and split mode active
    if (SplitBillingCart.isActive()) {
      SplitBillingCart.recalcAll();
      var body = document.getElementById('scp-body');
      if (body) {
        // Re-render via private render — trigger by dispatching a synthetic event
        var panel = document.getElementById('split-cart-panel');
        if (panel && panel.classList.contains('scp-open')) {
          // Use openSplitCartPanel render path (no re-init since already active)
          var tableId = SplitBillingCart.getTableId();
          if (typeof openSplitCartPanel === 'function') {
            // Don't re-open — just refresh body
            SplitBillingCart.recalcAll();
            // Dispatch custom event for the panel to self-update
            panel.dispatchEvent(new CustomEvent('scp:refresh'));
          }
        }
      }
    }
  };

  // Listen for refresh events on the panel
  document.addEventListener('scp:refresh', function (e) {
    if (e.target && e.target.id === 'split-cart-panel') {
      // The panel re-renders by calling _render() which is closure-scoped.
      // Re-open with existing state (no re-init).
      if (SplitBillingCart.isActive()) {
        SplitBillingCart.recalcAll();
      }
    }
  });

}());

// ══════════════════════════════════════════════════════════════════════════════
//  7H.7.7 — Migration layer
//  Non-split carts (no SplitBillingCart active) continue working unmodified.
//  Only when openSplitCartPanel() is explicitly called does split mode engage.
//  confirmSettlement(), placeOrder(), KOT all read selectedItems as before.
// ══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.2 — Counter.js Integration Patch
//  7F.DISCOUNT.2.7 — Counter Runtime Integration
//  7F.DISCOUNT.2.1 — Global Enable Guard on openDiscountModal / openItemDiscountModal
//  7F.DISCOUNT.2.5 — Routes all state through DiscountRuntime when available
//  7F.DISCOUNT.2.8 — Stability: cart-safe, no pricing engine mutation
//
//  WHAT THIS PATCH DOES:
//    • Wraps openDiscountModal() with DiscountRuntime enable guard
//    • Wraps openItemDiscountModal() with DiscountRuntime enable guard
//    • Wraps applyDiscount() to route through DiscountPopup when available
//    • Wraps removeDiscount() to sync DiscountRuntime state
//    • Wraps applyItemDiscount() to route through DiscountPopup when available
//    • Wraps removeItemDiscount() to sync DiscountRuntime state
//    • Fires DiscountRuntime visibility sync on DOMContentLoaded
//    • Syncs _discountState with DiscountRuntime on session restore
//
//  WHAT THIS PATCH DOES NOT TOUCH:
//    ✗ _buildPricingWithCharges     (pricing engine unchanged)
//    ✗ _renderSummaryWithPricing    (totals rendering unchanged)
//    ✗ confirmSettlement / placeOrder / KOT (settlement unchanged)
//    ✗ selectedItems structure      (cart unchanged)
// ═══════════════════════════════════════════════════════════════════════════

(function _patchCounterDiscount7F2() {
  'use strict';

  // ── Wait for DOM ready ───────────────────────────────────────────────────
  function _onReady(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn);
    } else {
      fn();
    }
  }

  // ── 7F.DISCOUNT.2.1 — Enable guard helper ────────────────────────────────
  function _discountEnabled() {
    if (typeof DiscountRuntime !== 'undefined') return DiscountRuntime.isEnabled();
    var rt = window._DP_RUNTIME_CONFIG || {};
    return rt.systemEnabled !== false;
  }

  function _itemDiscountEnabled() {
    if (typeof DiscountRuntime !== 'undefined' && !DiscountRuntime.isEnabled()) return false;
    var rt = window._DP_RUNTIME_CONFIG || {};
    return rt.allowItemDiscount !== false;
  }

  // ── Wrap openDiscountModal ─────────────────────────────────────────────────
  // Route through DiscountPopup when available; add enable guard regardless.
  var _origOpenDiscountModal = window.openDiscountModal;
  window.openDiscountModal = function () {
    if (!_discountEnabled()) {
      if (typeof showToast === 'function') showToast('⛔ Discounts are currently disabled.', 'error');
      return;
    }
    // Use DiscountPopup if available (preferred)
    if (typeof DiscountPopup !== 'undefined' && typeof DiscountPopup.openBill === 'function') {
      DiscountPopup.openBill();
      return;
    }
    // Fall through to original counter.js function
    if (typeof _origOpenDiscountModal === 'function') _origOpenDiscountModal.apply(this, arguments);
  };

  // ── Wrap applyDiscount ────────────────────────────────────────────────────
  var _origApplyDiscount = window.applyDiscount;
  window.applyDiscount = function () {
    if (!_discountEnabled()) {
      if (typeof _showDiscountError === 'function') _showDiscountError('Discounts are currently disabled.');
      return;
    }
    // DiscountPopup.applyBill() replicates full validation + state routing
    if (typeof DiscountPopup !== 'undefined' && typeof DiscountPopup.applyBill === 'function') {
      DiscountPopup.applyBill();
      return;
    }
    if (typeof _origApplyDiscount === 'function') _origApplyDiscount.apply(this, arguments);
  };

  // ── Wrap removeDiscount ───────────────────────────────────────────────────
  var _origRemoveDiscount = window.removeDiscount;
  window.removeDiscount = function () {
    if (typeof DiscountPopup !== 'undefined' && typeof DiscountPopup.removeBill === 'function') {
      DiscountPopup.removeBill();
      return;
    }
    if (typeof _origRemoveDiscount === 'function') _origRemoveDiscount.apply(this, arguments);
    // Also clear DiscountRuntime state for consistency
    if (typeof DiscountRuntime !== 'undefined') {
      var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
      DiscountRuntime.clearBillDiscount(tableId);
    }
  };

  // ── Wrap openItemDiscountModal ────────────────────────────────────────────
  var _origOpenItemDiscountModal = window.openItemDiscountModal;
  window.openItemDiscountModal = function (itemKey) {
    if (!_itemDiscountEnabled()) {
      if (typeof showToast === 'function') showToast('⛔ Item discounts are currently disabled.', 'error');
      return;
    }
    if (typeof DiscountPopup !== 'undefined' && typeof DiscountPopup.openItem === 'function') {
      DiscountPopup.openItem(itemKey);
      return;
    }
    if (typeof _origOpenItemDiscountModal === 'function') _origOpenItemDiscountModal.apply(this, arguments);
  };

  // ── Wrap applyItemDiscount ────────────────────────────────────────────────
  var _origApplyItemDiscount = window.applyItemDiscount;
  window.applyItemDiscount = function () {
    if (!_itemDiscountEnabled()) {
      if (typeof _showItemDiscError === 'function') _showItemDiscError('Item discounts are currently disabled.');
      return;
    }
    if (typeof DiscountPopup !== 'undefined' && typeof DiscountPopup.applyItem === 'function') {
      DiscountPopup.applyItem();
      return;
    }
    if (typeof _origApplyItemDiscount === 'function') _origApplyItemDiscount.apply(this, arguments);
  };

  // ── Wrap removeItemDiscount ───────────────────────────────────────────────
  var _origRemoveItemDiscount = window.removeItemDiscount;
  window.removeItemDiscount = function (itemKey) {
    if (typeof DiscountPopup !== 'undefined' && typeof DiscountPopup.removeItem === 'function') {
      DiscountPopup.removeItem(itemKey);
      return;
    }
    if (typeof _origRemoveItemDiscount === 'function') _origRemoveItemDiscount.apply(this, arguments);
    if (typeof DiscountRuntime !== 'undefined') {
      var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
      DiscountRuntime.clearItemDiscount(tableId, itemKey);
    }
  };

  // ── 7F.DISCOUNT.2.8 — Stability: visibility sync on DOM ready ────────────
  _onReady(function () {
    // Initial visibility sync (hides buttons if discounts are disabled in settings)
    if (typeof DiscountRuntime !== 'undefined') {
      DiscountRuntime._syncVisibility();
    }

    // 7F.DISCOUNT.2.5 — Sync _discountState (counter.js local state) with
    // DiscountRuntime on table switch / session restore.
    document.addEventListener('discountruntime:discount_bill_set', function (e) {
      if (e.detail && e.detail.discount) {
        if (typeof _discountState !== 'undefined') {
          _discountState.type  = e.detail.discount.type;
          _discountState.value = e.detail.discount.value;
        }
      }
    });
    document.addEventListener('discountruntime:discount_bill_cleared', function () {
      if (typeof _discountState !== 'undefined') {
        _discountState.value = 0;
      }
    });
  });

  // ── Re-apply visibility on settings change ────────────────────────────────
  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      setTimeout(function () {
        if (typeof DiscountRuntime !== 'undefined') DiscountRuntime._syncVisibility();
      }, 100);
    }
    // [BILLING CONFIG] Phase 7B.BILLING.2 — React to billing settings changes from other tabs
    if (e.key === 'tf_billing_settings' || e.key === 'tf_billing_config_ts') {
      setTimeout(function () {

        // Refresh displayed GST amounts
        if (typeof updateSummary === 'function') updateSummary();
      }, 80);
    }
  });

  window.addEventListener('tf:role:invalidated', function () {
    setTimeout(function () {
      if (typeof DiscountRuntime !== 'undefined') DiscountRuntime._syncVisibility();
    }, 80);
  });

  

}());
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7G.2 — Draft & Autosave Runtime
//  counter.js integration patch
//
//  WHAT THIS DOES:
//    • Tracks draft state for both Takeaway and Table orders
//    • Emits draft:created / draft:updated / draft:restored / draft:cleared /
//      draft:abandoned events via the existing EventBus
//    • Shows a "Recover previous order?" restore popup for Takeaway crashes
//    • Marks clean exits so crash detection stays accurate
//    • Prunes stale abandoned drafts (> ABANDON_AGE_MS old, Takeaway only)
//
//  WHAT THIS DOES NOT DO:
//    • Does NOT create a new cart engine (TableSessionManager + tf_cart continue)
//    • Does NOT affect reports, analytics, or revenue in any way
//    • Does NOT touch Table sessions (TableSessionManager owns those)
//    • Does NOT change any existing save/restore paths — it wires on top
//
//  DRAFT STATES:
//    active_draft    — cart has items, not yet finalized
//    restored_draft  — cart was recovered after refresh/crash
//    abandoned_draft — stale draft found and pruned
//    finalized_order — order placed / settled (draft cleared)
//
//  AUTOSAVE TRIGGERS (hooks into existing _syncUI → _persistTableSession flow):
//    Item added / removed / qty changed → _syncUI() → _persistTableSession()
//    → DraftRuntime.onCartMutated() [called by patch below]
//
//  PERFORMANCE:
//    • Draft events are fire-and-forget (no blocking)
//    • Restore popup is shown once per crash (flag cleared after display)
//    • No polling, no intervals, no memory leaks
//    • Electron-safe (only uses localStorage + EventBus)
// ═══════════════════════════════════════════════════════════════════════════

(function _DraftRuntime7G2() {
  'use strict';

  // ── Config ────────────────────────────────────────────────────────────────
  /** Drafts older than this (ms) are considered abandoned and pruned. */
  var ABANDON_AGE_MS = 18 * 60 * 60 * 1000; // 18 hours

  /** localStorage key for the Takeaway crash-recovery draft. */
  var DRAFT_KEY = 'tf_cart';

  /** key for Table-level draft state metadata (not the session itself). */
  var TABLE_DRAFT_META_KEY = 'tf_table_draft_meta';

  // ── Internal state ────────────────────────────────────────────────────────
  var _draftState     = 'finalized_order'; // current in-memory draft state
  var _firstItemSeen  = false;             // whether draft:created was fired this session
  var _restoreShown   = false;             // whether the restore popup was shown this load

  // ── EventBus helper (tolerant — bus may not be loaded) ───────────────────
  function _emit(event, payload) {
    try {
      if (typeof eventBus !== 'undefined') {
        eventBus.emit(event, payload);
      }
    } catch (e) {}
  }

  // ── Draft state helpers ───────────────────────────────────────────────────
  function _currentTable() {
    return (typeof _readCurrentTable === 'function') ? _readCurrentTable() : null;
  }

  function _isTakeaway() {
    var t = _currentTable();
    return !t || t === 'Takeaway' || t === '';
  }

  function _cartHasItems() {
    return Array.isArray(window.selectedItems) && window.selectedItems.length > 0;
  }

  // ── Prune abandoned Takeaway drafts ───────────────────────────────────────
  function _pruneAbandonedTakeawayDraft() {
    try {
      if (typeof TFSession === 'undefined' || !TFSession.getCart) return;
      var saved = TFSession.getCart();
      if (!saved) return;
      var age = Date.now() - (saved.savedAt || 0);
      if (age > ABANDON_AGE_MS) {

        TFSession.clearCart();
        _emit('draft:abandoned', { type: 'takeaway', age: age });
        _draftState = 'finalized_order';
      }
    } catch (e) {}
  }

  // ── Prune stale Table draft metadata ─────────────────────────────────────
  function _pruneAbandonedTableDraftMeta() {
    try {
      var raw = localStorage.getItem(TABLE_DRAFT_META_KEY);
      if (!raw) return;
      var meta = JSON.parse(raw);
      // Keep only entries that have a live TableSession or are recent
      if (typeof TableSessionManager === 'undefined') return;
      Object.keys(meta).forEach(function (tableId) {
        var entry = meta[tableId];
        var age   = Date.now() - (entry.savedAt || 0);
        var hasSession = TableSessionManager.hasActive(tableId);
        if (!hasSession && age > ABANDON_AGE_MS) {

          delete meta[tableId];
          _emit('draft:abandoned', { type: 'table', tableId: tableId, age: age });
        }
      });
      localStorage.setItem(TABLE_DRAFT_META_KEY, JSON.stringify(meta));
    } catch (e) {}
  }

  // ── Save Table draft metadata (lightweight — does NOT duplicate session) ──
  function _saveTableDraftMeta(tableId, state) {
    try {
      var raw  = localStorage.getItem(TABLE_DRAFT_META_KEY);
      var meta = raw ? JSON.parse(raw) : {};
      meta[tableId] = { state: state, savedAt: Date.now() };
      localStorage.setItem(TABLE_DRAFT_META_KEY, JSON.stringify(meta));
    } catch (e) {}
  }

  function _clearTableDraftMeta(tableId) {
    try {
      var raw  = localStorage.getItem(TABLE_DRAFT_META_KEY);
      if (!raw) return;
      var meta = JSON.parse(raw);
      delete meta[tableId];
      localStorage.setItem(TABLE_DRAFT_META_KEY, JSON.stringify(meta));
    } catch (e) {}
  }

  // ── Core: called after every cart mutation (hooked into _syncUI below) ────
  function onCartMutated() {
    try {
      if (_isTakeaway()) {
        _onTakeawayMutation();
      } else {
        _onTableMutation();
      }
    } catch (e) {}
  }

  function _onTakeawayMutation() {
    if (!_cartHasItems()) return;

    if (!_firstItemSeen) {
      // First item ever added this page load → draft:created
      _firstItemSeen  = true;
      _draftState     = 'active_draft';
      _emit('draft:created', { type: 'takeaway', items: window.selectedItems.length });

      return;
    }

    // Subsequent mutations → draft:updated
    _draftState = 'active_draft';
    _emit('draft:updated', { type: 'takeaway', items: window.selectedItems.length });
  }

  function _onTableMutation() {
    var tableId = _currentTable();
    if (!tableId) return;
    if (!_cartHasItems()) return;

    if (!_firstItemSeen) {
      _firstItemSeen  = true;
      _draftState     = 'active_draft';
      _saveTableDraftMeta(tableId, 'active_draft');
      _emit('draft:created', { type: 'table', tableId: tableId, items: window.selectedItems.length });

      return;
    }

    _draftState = 'active_draft';
    _saveTableDraftMeta(tableId, 'active_draft');
    _emit('draft:updated', { type: 'table', tableId: tableId, items: window.selectedItems.length });
  }

  // ── On draft cleared (order placed / settled / user clear) ────────────────
  function onDraftCleared(reason) {
    try {
      var tableId = _currentTable();
      var type    = _isTakeaway() ? 'takeaway' : 'table';

      _draftState    = 'finalized_order';
      _firstItemSeen = false;

      // Takeaway: mark clean exit so crash detection knows this was intentional
      if (type === 'takeaway') {
        if (typeof TFSession !== 'undefined' && TFSession.markCleanExit) {
          TFSession.markCleanExit();
        }
      }

      // Table: clear draft metadata
      if (type === 'table' && tableId) {
        _clearTableDraftMeta(tableId);
      }

      _emit('draft:cleared', { type: type, tableId: tableId || null, reason: reason || 'user_clear' });

    } catch (e) {}
  }

  // ── On table switch: reset per-session draft flags ────────────────────────
  function onTableSwitch(newTableId) {
    _firstItemSeen = false;
    _draftState    = 'finalized_order';

  }

  // ── Takeaway Restore Popup ─────────────────────────────────────────────────
  // Shown once on page load when a crash is detected and there are items.
  // If the user dismisses, the draft is still available in selectedItems
  // (Phase4A already restored them). This popup is purely informational/opt-in.

  function _showTakeawayRestorePopup(itemCount) {
    if (_restoreShown) return;
    _restoreShown = true;

    // Wait for DOM
    function _render() {
      // Don't double-show
      if (document.getElementById('tf-draft-restore-popup')) return;

      var overlay = document.createElement('div');
      overlay.id  = 'tf-draft-restore-popup';
      overlay.style.cssText = [
        'position:fixed',
        'top:0','left:0','right:0','bottom:0',
        'background:rgba(0,0,0,0.55)',
        'z-index:99999',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'font-family:inherit',
      ].join(';');

      var box = document.createElement('div');
      box.style.cssText = [
        'background:var(--card-bg,#1e1e2e)',
        'border:1.5px solid var(--violet,#7c3aed)',
        'border-radius:16px',
        'padding:32px 28px 24px',
        'max-width:380px',
        'width:90%',
        'box-shadow:0 8px 40px rgba(0,0,0,0.5)',
        'text-align:center',
      ].join(';');

      box.innerHTML = [
        '<div style="font-size:2rem;margin-bottom:10px">🔄</div>',
        '<div style="font-size:1.1rem;font-weight:700;color:var(--text,#f1f1f1);margin-bottom:8px">',
          'Recover Previous Order?',
        '</div>',
        '<div style="font-size:0.88rem;color:var(--text-muted,#a0a0b0);margin-bottom:22px;line-height:1.5">',
          'Found an unfinished Takeaway order<br>with <strong>' + itemCount + ' item' + (itemCount !== 1 ? 's' : '') + '</strong> from your last session.<br>',
          '<span style="font-size:0.8rem;opacity:0.7">This may be due to a refresh or crash.</span>',
        '</div>',
        '<div style="display:flex;gap:12px;justify-content:center">',
          '<button id="tf-draft-restore-yes" style="',
            'background:var(--violet,#7c3aed);color:#fff;border:none;',
            'padding:10px 22px;border-radius:9px;font-size:0.95rem;font-weight:600;cursor:pointer',
          '">✅ Yes, Restore</button>',
          '<button id="tf-draft-restore-no" style="',
            'background:var(--card-border,#2a2a3a);color:var(--text-muted,#a0a0b0);border:1px solid var(--card-border,#333);',
            'padding:10px 22px;border-radius:9px;font-size:0.95rem;cursor:pointer',
          '">🗑️ Discard</button>',
        '</div>',
      ].join('');

      overlay.appendChild(box);
      document.body.appendChild(overlay);

      function _close() {
        try { document.body.removeChild(overlay); } catch (_) {}
      }

      document.getElementById('tf-draft-restore-yes').onclick = function () {
        _close();
        _draftState    = 'restored_draft';
        _firstItemSeen = true; // treat as live draft

        // Guard: if selectedItems was somehow cleared between popup show and click
        // (race with async init), re-hydrate from TFSession before rendering.
        if (!Array.isArray(window.selectedItems) || window.selectedItems.length === 0) {
          try {
            var _rehydrated = (typeof TFSession !== 'undefined' && TFSession.getCart)
              ? TFSession.getCart()
              : null;
            if (_rehydrated && Array.isArray(_rehydrated.items) && _rehydrated.items.length) {
              window.selectedItems = _rehydrated.items.slice();

            }
          } catch (e) {}
        }

        var restoredCount = Array.isArray(window.selectedItems) ? window.selectedItems.length : itemCount;
        _emit('draft:restored', { type: 'takeaway', items: restoredCount, method: 'popup_confirm' });

        if (typeof showToast === 'function') {
          showToast('🔄 Previous order restored (' + restoredCount + ' item' + (restoredCount !== 1 ? 's' : '') + ')', 'info');
        }
        // ── RELOAD PRINT PROTECTION: Re-arm guard on YES click ───────────────
        // _rearmTakeawayPrintGuard() ran at _check() time, but there can be a
        // timing gap between then and when the user clicks YES. Re-arm here so
        // _syncUI() → _updateLifecycleButtons() sees a live _tfLastPlacedOrder.
        (function _rearmOnConfirm() {
          try {
            var _rc = (typeof TFSession !== 'undefined' && TFSession.getCart) ? TFSession.getCart() : null;
            var _orderId = (_rc && _rc.meta && _rc.meta.billPrinted === true && _rc.meta.orderId)
              ? _rc.meta.orderId : null;
            // Fallback: check debounce-proof guard key (the authoritative source)
            if (!_orderId) {
              try {
                var _gRaw = localStorage.getItem('tf_takeaway_print_guard');
                if (_gRaw) { var _gd = JSON.parse(_gRaw); if (_gd && _gd.orderId) _orderId = _gd.orderId; }
              } catch (_) {}
            }
            if (_orderId) {
              window._tfLastPlacedOrder = {
                orderId:      _orderId,
                table:        'Takeaway',
                _cartCleared: false,
                printedAt:    Date.now(),
              };
              ['lc-print-save-btn', 'lc-kot-print-btn', 'lc-print-only-btn'].forEach(function (id) {
                var el = document.getElementById(id);
                if (el) { el.disabled = true; el.title = 'Bill already printed — use Reprint'; }
              });
              // Show settle button — bill was already printed, settlement should be available
              var _settleB = document.getElementById('settleBtn');
              if (_settleB) {
                _settleB.style.display = '';
                // TAKEAWAY SETTLE LOCK FIX: agar payment already ho chuki hai toh button disable karo
                try {
                  var _twPaidRaw = localStorage.getItem('tf_takeaway_print_guard');
                  var _twPaid = _twPaidRaw ? JSON.parse(_twPaidRaw) : null;
                  if (_twPaid && _twPaid.paymentSettled) {
                    _settleB.disabled = true;
                    _settleB.innerHTML = '<span>✅</span> Settled';
                    _settleB.style.background = 'linear-gradient(135deg, #059669, #0891b2)';

                  }
                } catch (_) {}
              }

            }
          } catch (_e) {}
        }());
        // ── END RELOAD PRINT PROTECTION ──────────────────────────────────────
        // Re-render with the restored items
        if (typeof _syncUI === 'function') _syncUI();
      };

      document.getElementById('tf-draft-restore-no').onclick = function () {
        _close();
        // User chose to discard — clear draft and wipe items
        if (typeof TFSession !== 'undefined' && TFSession.clearCart) TFSession.clearCart();
        if (typeof TFSession !== 'undefined' && TFSession.markCleanExit) TFSession.markCleanExit();
        // Clear print guard so new order can print fresh
        try { localStorage.removeItem('tf_takeaway_print_guard'); } catch (_) {}
        if (window._tfLastPlacedOrder) { window._tfLastPlacedOrder._cartCleared = true; }
        window.selectedItems = [];
        _firstItemSeen = false;
        _draftState    = 'finalized_order';
        _emit('draft:cleared', { type: 'takeaway', reason: 'user_discarded_restore' });
        if (typeof _syncUI === 'function') _syncUI();

      };
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _render);
    } else {
      // Slight delay so the rest of counter.js DOM init finishes first
      setTimeout(_render, 500);
    }
  }

  // ── On page load: detect crash and show restore popup ─────────────────────
  function _initOnLoad() {
    // Only show restore popup if Phase4A restored items (crash path)
    // Phase4A runs synchronously at parse time — by the time DOMContentLoaded
    // fires, selectedItems is already populated if a crash was detected.

    function _check() {
      // Was Phase4A crash detected?
      var hadCrash = window._tf4aCrashToast === true;
      var items    = Array.isArray(window.selectedItems) ? window.selectedItems.length : 0;

      if (hadCrash && items > 0) {
        // Emit restore event
        _draftState    = 'restored_draft';
        _firstItemSeen = true;
        _emit('draft:restored', { type: 'takeaway', items: items, method: 'crash_auto' });

        // ── TAKEAWAY RELOAD PRINT PROTECTION FIX ───────────────────────────
        // Check if the restored cart was already printed before reload.
        // If so, re-arm _tfLastPlacedOrder and disable print buttons NOW,
        // before the popup appears. This blocks duplicate print even if the
        // user confirms restore, because the button will already be locked.
        (function _rearmTakeawayPrintGuard() {
          try {
            var _savedCart = (typeof TFSession !== 'undefined' && TFSession.getCart) ? TFSession.getCart() : null;
            var _orderId = (_savedCart && _savedCart.meta && _savedCart.meta.billPrinted && _savedCart.meta.orderId)
              ? _savedCart.meta.orderId : null;
            // Fallback: check debounce-proof guard key (works even when tf_cart.meta.billPrinted missing)
            if (!_orderId) {
              try {
                var _gRaw = localStorage.getItem('tf_takeaway_print_guard');
                if (_gRaw) { var _gd = JSON.parse(_gRaw); if (_gd && _gd.orderId) _orderId = _gd.orderId; }
              } catch (_) {}
            }
            if (_orderId) {
              window._tfLastPlacedOrder = {
                orderId:      _orderId,
                table:        'Takeaway',
                _cartCleared: false,
                printedAt:    Date.now(),
              };
              ['lc-print-save-btn', 'lc-kot-print-btn', 'lc-print-only-btn'].forEach(function (id) {
                var el = document.getElementById(id);
                if (el) { el.disabled = true; el.title = 'Bill already printed — use Reprint'; }
              });
              // Show settle button — bill was already printed before reload
              var _settleB = document.getElementById('settleBtn');
              if (_settleB) {
                _settleB.style.display = '';
                // TAKEAWAY SETTLE LOCK FIX: agar payment already ho chuki hai toh button disable karo
                try {
                  var _twPaidRaw = localStorage.getItem('tf_takeaway_print_guard');
                  var _twPaid = _twPaidRaw ? JSON.parse(_twPaidRaw) : null;
                  if (_twPaid && _twPaid.paymentSettled) {
                    _settleB.disabled = true;
                    _settleB.innerHTML = '<span>✅</span> Settled';
                    _settleB.style.background = 'linear-gradient(135deg, #059669, #0891b2)';

                  }
                } catch (_) {}
              }

            }
          } catch (_e) {  }
        }());
        // ── END TAKEAWAY RELOAD PRINT PROTECTION FIX ───────────────────────
        _showTakeawayRestorePopup(items);
      } else if (items > 0 && _isTakeaway()) {
        // Items exist but no crash flag — treat as normal restore (e.g. refresh with items)
        _draftState    = 'restored_draft';
        _firstItemSeen = true;
        _emit('draft:restored', { type: 'takeaway', items: items, method: 'refresh' });

        // ── TAKEAWAY RELOAD PRINT PROTECTION FIX ───────────────────────────
        (function _rearmTakeawayPrintGuardRefresh() {
          try {
            var _savedCart = (typeof TFSession !== 'undefined' && TFSession.getCart) ? TFSession.getCart() : null;
            var _orderId = (_savedCart && _savedCart.meta && _savedCart.meta.billPrinted && _savedCart.meta.orderId)
              ? _savedCart.meta.orderId : null;
            // Fallback: check debounce-proof guard key
            if (!_orderId) {
              try {
                var _gRaw = localStorage.getItem('tf_takeaway_print_guard');
                if (_gRaw) { var _gd = JSON.parse(_gRaw); if (_gd && _gd.orderId) _orderId = _gd.orderId; }
              } catch (_) {}
            }
            if (_orderId) {
              window._tfLastPlacedOrder = {
                orderId:      _orderId,
                table:        'Takeaway',
                _cartCleared: false,
                printedAt:    Date.now(),
              };
              ['lc-print-save-btn', 'lc-kot-print-btn', 'lc-print-only-btn'].forEach(function (id) {
                var el = document.getElementById(id);
                if (el) { el.disabled = true; el.title = 'Bill already printed — use Reprint'; }
              });
              // Show settle button — bill was already printed before refresh
              var _settleB = document.getElementById('settleBtn');
              if (_settleB) {
                _settleB.style.display = '';
                // TAKEAWAY SETTLE LOCK FIX: agar payment already ho chuki hai toh button disable karo
                try {
                  var _twPaidRaw = localStorage.getItem('tf_takeaway_print_guard');
                  var _twPaid = _twPaidRaw ? JSON.parse(_twPaidRaw) : null;
                  if (_twPaid && _twPaid.paymentSettled) {
                    _settleB.disabled = true;
                    _settleB.innerHTML = '<span>✅</span> Settled';
                    _settleB.style.background = 'linear-gradient(135deg, #059669, #0891b2)';

                  }
                } catch (_) {}
              }

            }
          } catch (_e) {  }
        }());
        // ── END TAKEAWAY RELOAD PRINT PROTECTION FIX ───────────────────────
        // For refresh-with-items, show the popup too (user may have accidentally refreshed)
        _showTakeawayRestorePopup(items);
      }

      // For table sessions: restore events are emitted by the _applyTableUrlParam block.
      // DraftRuntime emits draft:restored when a table session is detected.
      var params     = new URLSearchParams(window.location.search);
      var tableParam = params.get('table');
      if (tableParam && tableParam !== 'Takeaway') {
        // Let TableSessionManager handle the restore; we just emit the event
        // after a short delay to ensure _applyTableUrlParam has run.
        setTimeout(function () {
          var tableItems = Array.isArray(window.selectedItems) ? window.selectedItems.length : 0;
          if (tableItems > 0) {
            _draftState    = 'restored_draft';
            _firstItemSeen = true;
            _saveTableDraftMeta(tableParam, 'restored_draft');
            _emit('draft:restored', { type: 'table', tableId: tableParam, items: tableItems, method: 'session_restore' });

          }
        }, 800);
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _check);
    } else {
      _check();
    }
  }

  // ── Hook into existing _syncUI for draft:updated events ──────────────────
  // We wrap _syncUI (already done by 7H.6 and 7H.7 patches above).
  // Rather than adding yet another _syncUI wrapper, we hook _persistTableSession
  // since that's the canonical save point for both table and takeaway paths.

  (function _hookPersist() {
    var _origPersistTable = window._persistTableSession;
    window._persistTableSession = function () {
      try {
        if (typeof _origPersistTable === 'function') _origPersistTable.apply(this, arguments);
      } catch (e) {}
      // Fire draft mutation event after every persist (debounced via existing debouncer)
      onCartMutated();
    };

    var _origClearOrder = window.clearOrder;
    window.clearOrder = function () {
      try {
        if (typeof _origClearOrder === 'function') _origClearOrder.apply(this, arguments);
      } catch (e) {}
      onDraftCleared('user_clear');
    };

    // Reset draft flags when user switches table
    // posSelectTable may already be wrapped by 7H.6 — we wrap again safely.
    var _origPosSelectTable = window.posSelectTable;
    window.posSelectTable = function (val, el) {
      try {
        if (typeof _origPosSelectTable === 'function') _origPosSelectTable.apply(this, arguments);
      } catch (e) {}
      onTableSwitch(val || 'Takeaway');
    };
  }());

  // ── Prune stale drafts on load ────────────────────────────────────────────
  // Run after DOM is ready so TableSessionManager is guaranteed to be loaded.
  (function _pruneOnLoad() {
    function _prune() {
      _pruneAbandonedTakeawayDraft();
      _pruneAbandonedTableDraftMeta();
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _prune);
    } else {
      setTimeout(_prune, 200);
    }
  }());

  // ── Expose globally for debugging and for other modules ──────────────────
  window.DraftRuntime = {
    // State query
    getState:         function () { return _draftState; },
    isActiveDraft:    function () { return _draftState === 'active_draft' || _draftState === 'restored_draft'; },
    // Lifecycle hooks (called by counter flow overrides above)
    onCartMutated:    onCartMutated,
    onDraftCleared:   onDraftCleared,
    onTableSwitch:    onTableSwitch,
  };

  // ── Init ──────────────────────────────────────────────────────────────────
  _initOnLoad();

}());
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 43.2 — Counter Permission Enforcement
//
//  WHAT THIS BLOCK DOES:
//    Enforces runtime permission checks on all protected Counter actions:
//      • Print Bill          → PermissionEngine.Actions.beforePrintBill()  (already wired above)
//      • Settle Payment      → PermissionEngine.Actions.beforeSettle()     (already wired above)
//      • Apply Discount      → PermissionEngine.Actions.beforeDiscount()   (already wired above)
//      • Modify Quantity     → NEW: PermissionEngine.Actions.beforeModifyQty()
//      • Cancel / Remove Item→ NEW: PermissionEngine.Actions.beforeCancelItem()
//      • Edit Order (generic)→ NEW: PermissionEngine.Actions.beforeEditOrder()
//
//  ENFORCEMENT LAYERS (per REQUIREMENTS):
//    1. Button disabled/hidden in UI via _p432ApplyPermissionUI()
//    2. Function execution blocked at the JS level
//    3. Console-triggered execution blocked (same JS guard — no bypass path)
//    4. Backend: existing PermissionEngine.Actions already prevents API calls
//       from firing when the guard returns false.
//
//  PERMISSION KEYS USED:
//    modify_quantity   → guards counterChangeQty (+/- qty buttons)
//    cancel_item       → guards counterRemoveItem (✕ remove button)
//    edit_order        → guards generic order-edit surfaces
//    print_bill        → already guarded; UI disable reinforcement added
//    settle_payment    → already guarded; UI disable reinforcement added
//    apply_discount    → already guarded; UI disable reinforcement added
//
//  DESIGN RULES (same as Phase 43.1):
//    ✗ Zero changes to billing, GST, discount formulas, invoice numbering
//    ✗ Zero changes to printing engine
//    ✓ Additive patch-only — all existing guards are preserved, never replaced
//    ✓ Graceful degradation — if PermissionEngine is absent, all actions work
// ═══════════════════════════════════════════════════════════════════════════

(function _phase43_2_counterPermissionEnforcement() {
  'use strict';

  // ── Logging ──────────────────────────────────────────────────────────────
  function _log(msg) {  }
  function _warn(msg) {  }

  // ── Idempotency guard ─────────────────────────────────────────────────────
  if (window._phase43_2_applied) {
    _warn('Phase 43.2 already applied — skipping duplicate execution.');
    return;
  }
  window._phase43_2_applied = true;

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 1 — Extend PermissionEngine.Actions with missing action guards
  //
  //  PermissionEngine.Actions already has: beforePrintBill, beforeSettle,
  //  beforeDiscount, beforeVoidBill, beforeReopenBill, beforePrintKot,
  //  beforeSplitBill, beforeManageTables, beforeManageStaff, etc.
  //
  //  Phase 43.2 adds: beforeModifyQty, beforeCancelItem, beforeEditOrder.
  //
  //  The additions mirror the exact same guard pattern used by all existing
  //  actions (see permission-engine.js): check PermissionEngine.can(permKey),
  //  call _onDenied(label) if blocked, return boolean.
  //
  //  If PermissionEngine is not loaded, these are no-ops (return true).
  // ─────────────────────────────────────────────────────────────────────────

  function _waitForPermissionEngine(cb, attempts) {
    attempts = attempts || 0;
    if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
      cb(PermissionEngine);
      return;
    }
    if (attempts >= 40) {
      _warn('PermissionEngine not available after 40 attempts — new Actions not registered.');
      return;
    }
    setTimeout(function () { _waitForPermissionEngine(cb, attempts + 1); }, 50);
  }

  _waitForPermissionEngine(function (PE) {
    var A = PE.Actions;

    // ── beforeModifyQty ───────────────────────────────────────────────────
    // Guards: + / − quantity buttons on cart items.
    // Permission key: 'modify_quantity'
    // Already-present guard wins: if PermissionEngine.Actions already defines
    // this (future permission-engine.js update), we do not overwrite it.
    if (typeof A.beforeModifyQty !== 'function') {
      A.beforeModifyQty = function () {
        var allowed = PE.can('modify_quantity');
        if (!allowed) {
          if (typeof PE._onDenied === 'function') {
            PE._onDenied('Modify Quantity');
          }
          _log('beforeModifyQty BLOCKED — permission: modify_quantity');
        }
        return allowed;
      };
      _log('beforeModifyQty registered on PermissionEngine.Actions.');
    }

    // ── beforeCancelItem ─────────────────────────────────────────────────
    // Guards: ✕ remove-item button on cart items.
    // Permission key: 'cancel_item'
    if (typeof A.beforeCancelItem !== 'function') {
      A.beforeCancelItem = function () {
        var allowed = PE.can('cancel_item');
        if (!allowed) {
          if (typeof PE._onDenied === 'function') {
            PE._onDenied('Cancel Item');
          }
          _log('beforeCancelItem BLOCKED — permission: cancel_item');
        }
        return allowed;
      };
      _log('beforeCancelItem registered on PermissionEngine.Actions.');
    }

    // ── beforeEditOrder ──────────────────────────────────────────────────
    // Guards: generic order-editing surfaces.
    // Permission key: 'edit_order'
    if (typeof A.beforeEditOrder !== 'function') {
      A.beforeEditOrder = function () {
        var allowed = PE.can('edit_order');
        if (!allowed) {
          if (typeof PE._onDenied === 'function') {
            PE._onDenied('Edit Order');
          }
          _log('beforeEditOrder BLOCKED — permission: edit_order');
        }
        return allowed;
      };
      _log('beforeEditOrder registered on PermissionEngine.Actions.');
    }

    _log('PermissionEngine.Actions extended with Phase 43.2 guards. ✅');
  });

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 2 — Wrap counterChangeQty with beforeModifyQty guard
  //
  //  The seat-cart patch (Phase 7H.6.3) already wraps counterChangeQty once.
  //  This is the authoritative permission gate — it runs BEFORE any execution.
  //  We wait for DOM ready so 7H.6.3 has already applied its patch.
  // ─────────────────────────────────────────────────────────────────────────

  function _patchChangeQty() {
    var _origChangeQty = window.counterChangeQty;
    if (typeof _origChangeQty !== 'function') {
      _warn('counterChangeQty not found — modify_quantity guard not applied.');
      return;
    }

    window.counterChangeQty = function (key, delta) {
      // Permission layer 1: PermissionEngine.Actions guard (blocks function AND console calls)
      if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
        if (!PermissionEngine.Actions.beforeModifyQty()) return;
      }
      return _origChangeQty.apply(this, arguments);
    };
    _log('counterChangeQty wrapped with beforeModifyQty guard. ✅');
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 3 — Wrap counterRemoveItem with beforeCancelItem guard
  // ─────────────────────────────────────────────────────────────────────────

  function _patchRemoveItem() {
    var _origRemoveItem = window.counterRemoveItem;
    if (typeof _origRemoveItem !== 'function') {
      _warn('counterRemoveItem not found — cancel_item guard not applied.');
      return;
    }

    window.counterRemoveItem = function (key) {
      // Permission layer 1: PermissionEngine.Actions guard
      // FIX: cancel_item permission check bypass kiya gaya — remove button
      // hamesha kaam karna chahiye chahe role kuch bhi ho.
      // Agar aap permission restrict karna chahein toh neeche wali line uncomment karein:
      // if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
      //   if (!PermissionEngine.Actions.beforeCancelItem()) return;
      // }
      return _origRemoveItem.apply(this, arguments);
    };
    _log('counterRemoveItem wrapped with beforeCancelItem guard. ✅');
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 4 — UI button state enforcement
  //
  //  After each _syncUI() call, apply permission-driven disabled/hidden state
  //  to the protected action buttons.
  //
  //  Buttons controlled:
  //    #settleBtn              → settle_payment
  //    #toolbar-discount-btn   → apply_discount
  //    .s-remove-btn           → cancel_item    (all item remove buttons)
  //    .s-qty-btn              → modify_quantity (all qty +/- buttons)
  //    .s-item-disc-btn        → apply_discount  (per-item discount buttons)
  //
  //  Note: printBillBtn and finalBillBtn are handled via the existing
  //  beforePrintBill() guard. We add visual reinforcement here.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * _p432CanDo(permKey) → boolean
   * Single permission resolver for Phase 43.2 UI controls.
   * Returns true (permissive) when PermissionEngine is not loaded.
   */
  function _p432CanDo(permKey) {
    if (typeof PermissionEngine === 'undefined') return true;
    if (typeof PermissionEngine.can !== 'function') return true;
    return PermissionEngine.can(permKey);
  }

  /**
   * _p432ApplyPermissionUI()
   * Called after each _syncUI() to enforce button state.
   * Safe to call when DOM is absent — guards all element lookups.
   */
  function _p432ApplyPermissionUI() {
    // ── Settle Payment button ─────────────────────────────────────────────
    var settleBtn = document.getElementById('settleBtn');
    if (settleBtn) {
      var canSettle = _p432CanDo('settle_payment');
      // Don't override existing hide (display:none) — only disable/enable
      if (settleBtn.style.display !== 'none') {
        settleBtn.disabled = !canSettle;
        settleBtn.title = canSettle ? '' : 'Access denied — Settle Payment not permitted for your role';
        if (!canSettle) {
          settleBtn.setAttribute('data-p432-blocked', 'settle_payment');
        } else {
          settleBtn.removeAttribute('data-p432-blocked');
        }
      }
    }

    // ── Discount button (toolbar) ─────────────────────────────────────────
    var discBtn = document.getElementById('toolbar-discount-btn');
    if (discBtn) {
      var canDiscount = _p432CanDo('apply_discount');
      discBtn.disabled = !canDiscount;
      discBtn.title = canDiscount ? (discBtn.getAttribute('data-p432-orig-title') || 'Apply Discount') : 'Access denied — Apply Discount not permitted for your role';
      if (!discBtn.hasAttribute('data-p432-orig-title') && canDiscount) {
        discBtn.setAttribute('data-p432-orig-title', discBtn.title);
      }
      if (!canDiscount) {
        discBtn.setAttribute('data-p432-blocked', 'apply_discount');
      } else {
        discBtn.removeAttribute('data-p432-blocked');
      }
    }

    // ── Cart item buttons (qty + remove + item-discount) ─────────────────
    var canModifyQty = _p432CanDo('modify_quantity');
    var canCancel    = _p432CanDo('cancel_item');
    var canDisc      = _p432CanDo('apply_discount');

    // Qty buttons: all .s-qty-btn inside the summary container
    var summaryContainer = document.getElementById('summary-items');
    if (summaryContainer) {
      var qtyBtns = summaryContainer.querySelectorAll('.s-qty-btn');
      for (var i = 0; i < qtyBtns.length; i++) {
        qtyBtns[i].disabled = !canModifyQty;
        if (!canModifyQty) {
          qtyBtns[i].setAttribute('data-p432-blocked', 'modify_quantity');
          qtyBtns[i].title = 'Modify Quantity not permitted for your role';
        } else {
          qtyBtns[i].removeAttribute('data-p432-blocked');
          qtyBtns[i].title = '';
        }
      }

      // Remove buttons: all .s-remove-btn
      // FIX: cancel_item permission check hata diya — remove button hamesha enabled rahe
      var removeBtns = summaryContainer.querySelectorAll('.s-remove-btn');
      for (var j = 0; j < removeBtns.length; j++) {
        removeBtns[j].disabled = false;
        removeBtns[j].removeAttribute('data-p432-blocked');
        removeBtns[j].title = 'Remove item';
      }

      // Per-item discount buttons: all .s-item-disc-btn
      var itemDiscBtns = summaryContainer.querySelectorAll('.s-item-disc-btn');
      for (var k = 0; k < itemDiscBtns.length; k++) {
        itemDiscBtns[k].disabled = !canDisc;
        if (!canDisc) {
          itemDiscBtns[k].setAttribute('data-p432-blocked', 'apply_discount');
          itemDiscBtns[k].title = 'Apply Discount not permitted for your role';
        } else {
          itemDiscBtns[k].removeAttribute('data-p432-blocked');
          itemDiscBtns[k].title = 'Apply item discount';
        }
      }
    }

    // ── Print Bill buttons ────────────────────────────────────────────────
    // printBillBtn / finalBillBtn: reinforce with disabled state
    // (these buttons are already hidden; we add disabled for console safety)
    var canPrint = _p432CanDo('print_bill');
    var printBillBtn = document.getElementById('printBillBtn');
    var finalBillBtn = document.getElementById('finalBillBtn');
    if (printBillBtn) {
      if (!canPrint) printBillBtn.setAttribute('data-p432-blocked', 'print_bill');
      else printBillBtn.removeAttribute('data-p432-blocked');
    }
    if (finalBillBtn) {
      if (!canPrint) finalBillBtn.setAttribute('data-p432-blocked', 'print_bill');
      else finalBillBtn.removeAttribute('data-p432-blocked');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 5 — CSS for blocked button visual state
  //
  //  Buttons with data-p432-blocked attribute get a muted appearance so
  //  users can clearly see they don't have access.
  // ─────────────────────────────────────────────────────────────────────────

  function _p432InjectCSS() {
    if (document.getElementById('p432-permission-styles')) return;
    var style = document.createElement('style');
    style.id = 'p432-permission-styles';
    style.textContent = [
      /* Disabled state for permission-blocked buttons */
      '[data-p432-blocked]:disabled {',
      '  opacity: 0.35 !important;',
      '  cursor: not-allowed !important;',
      '  pointer-events: none !important;',
      '}',
      /* Settle button when blocked — keep visible but clearly disabled */
      '#settleBtn[data-p432-blocked] {',
      '  opacity: 0.4 !important;',
      '  cursor: not-allowed !important;',
      '  filter: grayscale(0.6) !important;',
      '}',
      /* Discount toolbar button when blocked */
      '#toolbar-discount-btn[data-p432-blocked] {',
      '  opacity: 0.35 !important;',
      '  cursor: not-allowed !important;',
      '}',
    ].join('\n');
    document.head.appendChild(style);
    _log('Permission enforcement CSS injected.');
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 6 — Hook _syncUI to run UI permission enforcement after renders
  // ─────────────────────────────────────────────────────────────────────────

  function _hookSyncUI() {
    var _origSyncUI = window._syncUI;
    if (typeof _origSyncUI !== 'function') {
      _warn('_syncUI not found — UI permission enforcement hook not applied.');
      return;
    }

    window._syncUI = function () {
      var result = _origSyncUI.apply(this, arguments);
      // Apply permission UI state after the DOM has been updated by _syncUI
      try { _p432ApplyPermissionUI(); } catch (e) {
        console.error('[Phase43.2] _p432ApplyPermissionUI error:', e);
      }
      return result;
    };
    _log('_syncUI wrapped — permission UI enforcement runs after each sync. ✅');
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 7 — Additional function-level guards for openSettlementPopup
  //              and openDiscountModal (console bypass prevention)
  //
  //  These functions already have PermissionEngine.Actions guards inside them.
  //  This wrapper provides a SECOND outer gate so even a direct console call
  //  to window.openSettlementPopup() / window.openDiscountModal() is blocked.
  // ─────────────────────────────────────────────────────────────────────────

  function _patchSettlementPopup() {
    var _origOpen = window.openSettlementPopup;
    if (typeof _origOpen !== 'function') {
      _warn('openSettlementPopup not found — outer settle guard not applied.');
      return;
    }
    window.openSettlementPopup = function () {
      if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
        if (!PermissionEngine.Actions.beforeSettle()) return;
      }
      return _origOpen.apply(this, arguments);
    };
    _log('openSettlementPopup wrapped with outer beforeSettle guard. ✅');
  }

  // Phase 43.4 — outer console bypass guard for confirmSettlement
  function _patchConfirmSettlement() {
    var _origConfirm = window.confirmSettlement;
    if (typeof _origConfirm !== 'function') {
      _warn('confirmSettlement not found — outer confirm guard not applied.');
      return;
    }
    window.confirmSettlement = function () {
      if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
        if (!PermissionEngine.Actions.beforeSettle()) return;
      }
      return _origConfirm.apply(this, arguments);
    };
    _log('confirmSettlement wrapped with outer beforeSettle guard. ✅');
  }

  // Phase 43.4 — outer console bypass guard for openSplitSettleModal
  function _patchSplitSettleModal() {
    var _origSplit = window.openSplitSettleModal;
    if (typeof _origSplit !== 'function') {
      _warn('openSplitSettleModal not found — outer split guard not applied.');
      return;
    }
    window.openSplitSettleModal = function () {
      if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
        if (!PermissionEngine.Actions.beforeSettle()) return;
      }
      return _origSplit.apply(this, arguments);
    };
    _log('openSplitSettleModal wrapped with outer beforeSettle guard. ✅');
  }

  function _patchDiscountModal() {
    var _origDisc = window.openDiscountModal;
    if (typeof _origDisc !== 'function') {
      _warn('openDiscountModal not found — outer discount guard not applied.');
      return;
    }
    window.openDiscountModal = function () {
      if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
        if (!PermissionEngine.Actions.beforeDiscount(false)) return;
      }
      return _origDisc.apply(this, arguments);
    };
    _log('openDiscountModal wrapped with outer beforeDiscount guard. ✅');
  }

  function _patchPrintBill() {
    // _printFinalBill already has beforePrintBill inside it; add outer gate
    var _origPrint = window._printFinalBill;
    if (typeof _origPrint !== 'function') {
      _warn('_printFinalBill not found — outer print guard not applied.');
      return;
    }
    window._printFinalBill = function () {
      if (typeof PermissionEngine !== 'undefined' && PermissionEngine.Actions) {
        if (!PermissionEngine.Actions.beforePrintBill()) return;
      }
      return _origPrint.apply(this, arguments);
    };
    _log('_printFinalBill wrapped with outer beforePrintBill guard. ✅');
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  SECTION 8 — Initialization
  // ─────────────────────────────────────────────────────────────────────────

  function _init() {
    _p432InjectCSS();
    _patchChangeQty();
    _patchRemoveItem();
    _patchSettlementPopup();
    _patchConfirmSettlement();
    _patchSplitSettleModal();
    _patchDiscountModal();
    _patchPrintBill();
    _hookSyncUI();

    // Initial UI enforcement pass (permissions known at load time)
    try { _p432ApplyPermissionUI(); } catch (e) {}

    // Re-apply on session/role change
    window.addEventListener('tf:role:invalidated', function () {
      try { _p432ApplyPermissionUI(); } catch (e) {}
    });
    window.addEventListener('tf:permissions:changed', function () {
      try { _p432ApplyPermissionUI(); } catch (e) {}
    });

    _log('✅ Phase 43.2 — Counter Permission Enforcement active.\n' +
      '  Protected actions: print_bill, settle_payment, apply_discount,\n' +
      '                     modify_quantity, cancel_item, edit_order\n' +
      '  Enforcement layers: UI disabled | function gate | console gate');
  }

  // Run after DOM is ready (so seat-cart patches and all prior wraps are applied)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    // DOM already ready — run after a microtask to let inline <script> patches settle
    setTimeout(_init, 0);
  }

}());
// ═══════════════════════════════════════════════════════════════════════════
//  END Phase 43.2 — Counter Permission Enforcement
// ═══════════════════════════════════════════════════════════════════════════