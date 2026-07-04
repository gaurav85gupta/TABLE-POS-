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