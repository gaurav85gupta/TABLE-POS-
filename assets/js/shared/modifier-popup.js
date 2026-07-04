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

  console.log('[ModifierRuntime 7G.3.A] Loaded. counterAddItem and confirmVariant patched.');

})();