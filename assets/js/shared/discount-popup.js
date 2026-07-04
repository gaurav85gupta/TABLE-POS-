// ═══════════════════════════════════════════════════════════════════════════
//  shared/discount-popup.js — TableFlow / NextGenAutomations POS
//  Phase 7F.DISCOUNT.2 — Core Discount Foundation
//
//  7F.DISCOUNT.2.6 — Lightweight Discount Popup
//  7F.DISCOUNT.2.1 — Enable guard (popup blocked when discounts disabled)
//  7F.DISCOUNT.2.4 — Safety validation before apply
//  7F.DISCOUNT.2.5 — Routes all state through DiscountRuntime
//  7F.DISCOUNT.2.7 — Counter runtime integration
//
//  WHAT THIS FILE IS:
//    A fast, lightweight popup controller.
//    Handles: percent input, flat input, apply, remove.
//
//  WHAT THIS FILE IS NOT:
//    ✗ No heavy animations
//    ✗ No nested flows
//    ✗ No advanced marketing UI
//    ✗ Not a permission layer (DiscountPermissions handles that)
//    ✗ Not a state store (DiscountRuntime handles that)
//
//  POPUP STRUCTURE (HTML IDs it expects):
//    Bill popup:
//      discount-modal-overlay      — overlay wrapper
//      discount-tab-percent        — percent tab
//      discount-tab-flat           — flat tab
//      discount-input-prefix       — % or ₹ prefix
//      discount-value-input        — number input
//      discount-remove-btn         — remove button
//      discount-error              — error display
//      dp-subtotal / dp-discount / dp-discount-label / dp-gst / dp-final
//      dp-discount-row             — preview row (opacity)
//    Item popup:
//      item-disc-modal-overlay
//      item-disc-modal-name / item-disc-modal-price
//      item-disc-tab-percent / item-disc-tab-flat
//      item-disc-input-prefix
//      item-disc-value-input
//      item-disc-remove-btn
//      item-disc-error
//      item-dp-base / item-dp-disc / item-dp-disc-label / item-dp-final
//      item-dp-disc-row
//
//  LOAD ORDER:
//    discount-permissions.js → discount-runtime.js → discount-popup.js
//    (before counter.js)
//
//  PUBLIC API:
//    DiscountPopup.openBill()                   — open bill discount popup
//    DiscountPopup.closeBill()                  — close bill discount popup
//    DiscountPopup.applyBill()                  — validate + apply bill discount
//    DiscountPopup.removeBill()                 — remove bill discount
//    DiscountPopup.openItem(itemKey)            — open item discount popup
//    DiscountPopup.closeItem()                  — close item discount popup
//    DiscountPopup.applyItem()                  — validate + apply item discount
//    DiscountPopup.removeItem(itemKey)          — remove item discount
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Cached DOM helper (7F.DISCOUNT.1.5 pattern) ─────────────────────────
  var _domCache = {};
  function _el(id) {
    if (!_domCache[id]) _domCache[id] = document.getElementById(id);
    return _domCache[id];
  }
  // Invalidate cache on role changes or DOM rebuilds
  if (typeof window !== 'undefined') {
    window.addEventListener('tf:role:invalidated', function () { _domCache = {}; });
    window.addEventListener('tf:route:changed',    function () { _domCache = {}; });
  }

  // ─── Bill discount popup state ────────────────────────────────────────────
  var _billState = {
    type: 'percent',   // 'percent' | 'flat'
  };

  // ─── Item discount popup state ────────────────────────────────────────────
  var _itemState = {
    itemKey  : null,
    itemName : '',
    basePrice: 0,
    type     : 'percent',
  };

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _showError(id, msg) {
    var e = _el(id);
    if (e) { e.textContent = msg || ''; e.style.display = msg ? '' : 'none'; }
  }

  function _clearError(id) { _showError(id, ''); }

  function _fmt(n) { return '₹' + (Number(n) || 0).toLocaleString('en-IN'); }

  // ─── Bill discount — open ─────────────────────────────────────────────────

  function openBill() {
    // 7F.DISCOUNT.2.1 — Enable guard
    if (typeof DiscountRuntime !== 'undefined' && !DiscountRuntime.isEnabled()) {
      if (typeof showToast === 'function') showToast('⛔ Discounts are currently disabled.', 'error');
      return;
    }

    // 7F.3.4 permission check (PermissionEngine)
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeDiscount(false)) return;
    }

    var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';

    // Restore existing bill discount from DiscountRuntime / session
    var existing = null;
    if (typeof DiscountRuntime !== 'undefined') {
      existing = DiscountRuntime.getBillDiscount(tableId);
    }
    if (!existing && tableId && typeof TableSessionManager !== 'undefined') {
      var pricing = TableSessionManager.getPricing(tableId);
      if (pricing && pricing.discount > 0 && pricing.discountType) {
        existing = { type: pricing.discountType, value: pricing.discountValue };
      }
    }

    _billState.type = (existing && existing.type) || 'percent';
    _switchBillTab(_billState.type, false);

    var inp = _el('discount-value-input');
    if (inp) inp.value = (existing && existing.value) ? existing.value : '';

    var removeBtn = _el('discount-remove-btn');
    if (removeBtn) removeBtn.style.display = (existing && existing.value > 0) ? '' : 'none';

    _clearError('discount-error');
    _previewBill();

    var overlay = _el('discount-modal-overlay');
    if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
    if (inp) setTimeout(function () { inp.focus(); inp.select(); }, 100);
  }

  function closeBill(evt) {
    if (evt && evt.target !== _el('discount-modal-overlay')) return;
    var overlay = _el('discount-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  // ─── Bill discount — tab switch ───────────────────────────────────────────

  function _switchBillTab(type, clearInput) {
    _billState.type = type;
    clearInput = (clearInput !== false);

    var tabPct  = _el('discount-tab-percent');
    var tabFlat = _el('discount-tab-flat');
    if (tabPct)  tabPct.classList.toggle('discount-type-active',  type === 'percent');
    if (tabFlat) tabFlat.classList.toggle('discount-type-active', type === 'flat');

    var prefix = _el('discount-input-prefix');
    if (prefix) prefix.textContent = (type === 'percent') ? '%' : '₹';

    var presets    = document.querySelectorAll('.discount-preset-btn');
    var pctLabels  = ['5%', '10%', '15%', '20%', '25%'];
    var flatLabels = ['₹50', '₹100', '₹200', '₹500', '₹1000'];
    presets.forEach(function (btn, i) {
      btn.textContent = (type === 'percent') ? pctLabels[i] : flatLabels[i];
      var rawVal = (type === 'percent')
        ? parseFloat(pctLabels[i])
        : parseFloat(flatLabels[i].replace('₹', ''));
      btn.onclick = (function (v) { return function () { _applyBillPreset(v); }; })(rawVal);
    });

    var inp = _el('discount-value-input');
    if (clearInput && inp) inp.value = '';
    _clearError('discount-error');
    _previewBill();
  }

  function _applyBillPreset(val) {
    var inp = _el('discount-value-input');
    if (inp) inp.value = val;
    _previewBill();
  }

  // ─── Bill discount — live preview ─────────────────────────────────────────

  function _previewBill() {
    var tableId  = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
    var subtotal = 0;

    if (tableId && typeof TableSessionManager !== 'undefined') {
      var sess = TableSessionManager.get(tableId);
      if (sess) subtotal = sess.subtotal || 0;
    }
    if (!subtotal && typeof selectedItems !== 'undefined' && selectedItems && selectedItems.length) {
      subtotal = selectedItems.reduce(function (s, i) {
        return s + (i.finalPrice !== undefined ? i.finalPrice : i.price) * (i.qty || 1);
      }, 0);
    }

    var value   = parseFloat((_el('discount-value-input') || {}).value) || 0;
    var type    = _billState.type;
    var gstRate = (typeof _getGSTRate === 'function') ? _getGSTRate() : 0;

    var discAmt = 0;
    if (typeof DiscountRuntime !== 'undefined') {
      discAmt = DiscountRuntime.computeAmount(type, value, subtotal);
    } else {
      discAmt = type === 'percent'
        ? Math.round(subtotal * Math.min(value, 100) / 100 * 100) / 100
        : Math.max(0, Math.min(value, subtotal));
    }

    var taxBase = Math.max(0, subtotal - discAmt);
    var gstAmt  = Math.round(taxBase * gstRate * 100) / 100;
    var final   = Math.round((taxBase + gstAmt) * 100) / 100;

    if (_el('dp-subtotal'))     _el('dp-subtotal').textContent     = _fmt(subtotal);
    if (_el('dp-discount'))     _el('dp-discount').textContent     = '–' + _fmt(discAmt);
    if (_el('dp-gst'))          _el('dp-gst').textContent          = _fmt(gstAmt);
    if (_el('dp-final'))        _el('dp-final').textContent        = _fmt(final);
    if (_el('dp-discount-label')) {
      _el('dp-discount-label').textContent = type === 'percent'
        ? 'Discount (' + value + '%)'
        : 'Discount';
    }
    var discRow = _el('dp-discount-row');
    if (discRow) discRow.style.opacity = discAmt > 0 ? '1' : '0.4';
  }

  // ─── Bill discount — apply ────────────────────────────────────────────────
  //
  // Phase 7F.DISCOUNT.5B — RESTORED: routes through DiscountPermissions.checkAndApplyDiscount()
  // so that cashier-over-limit triggers the manager override popup via onOverrideRequired.
  // Previously this function wrote directly to DiscountRuntime, skipping all permission checks
  // and the override flow entirely — that was the root cause of "popup never opens".

  function applyBill() {
    _clearError('discount-error');

    var tableId  = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';

    // Capture value + type NOW — before any modal closes and clears the input
    var value    = parseFloat((_el('discount-value-input') || {}).value);
    var type     = _billState.type;

    if (isNaN(value) || value < 0) {
      _showError('discount-error', 'Please enter a valid discount value.');
      return;
    }

    // Resolve subtotal
    var subtotal = 0;
    if (tableId && typeof TableSessionManager !== 'undefined') {
      var sess = TableSessionManager.get(tableId);
      if (sess) subtotal = sess.subtotal || 0;
    }
    if (!subtotal && typeof selectedItems !== 'undefined' && selectedItems && selectedItems.length) {
      subtotal = selectedItems.reduce(function (s, i) {
        return s + (i.finalPrice !== undefined ? i.finalPrice : i.price) * (i.qty || 1);
      }, 0);
    }

    // 7F.DISCOUNT.5B — If DiscountPermissions is available, route the full
    // permission + override flow through checkAndApplyDiscount().
    // This is the ONLY path that can open the manager override popup.
    if (typeof DiscountPermissions !== 'undefined' &&
        typeof DiscountPermissions.checkAndApplyDiscount === 'function') {

      var request = {
        type    : type,
        value   : value,
        subtotal: subtotal,
        tableId : tableId,
        scope   : 'order',
      };

      DiscountPermissions.checkAndApplyDiscount(request, {

        onApproved: function (decision) {
          _applyBillDecision(decision, type, value, subtotal, tableId);
        },

        onDenied: function (reason) {
          _showError('discount-error', reason);
        },

        // 7F.DISCOUNT.5B — This callback is the restored override popup trigger.
        // Called when cashier limit is exceeded and a manager override is available.
        onOverrideRequired: function (resolve, reject) {
          // Close bill discount modal before opening override modal
          var discModal = _el('discount-modal-overlay');
          if (discModal) discModal.classList.remove('open');

          // Resolve actor identity for the override modal header
          var actor = { name: '', role: '' };
          if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
            var op = CurrentStaff.get();
            if (op) actor = op;
          }
          if (!actor.name && typeof TF_ROLE_CONTEXT !== 'undefined' && typeof TF_ROLE_CONTEXT.role === 'function') {
            actor.name = TF_ROLE_CONTEXT.role() || 'Staff';
            actor.role = TF_ROLE_CONTEXT.role() || '';
          }

          var discStr   = (type === 'percent') ? (value + '%') : ('₹' + value);
          var checkResult = DiscountPermissions.check(request);
          var limit     = checkResult.limit;
          var limitLabel = (type === 'percent')
            ? (limit + '%')
            : (limit === Infinity ? 'unlimited' : '₹' + (limit || 0).toLocaleString('en-IN'));

          if (typeof DiscountOverrideUI === 'undefined') {
            // Safety fallback — DiscountOverrideUI not loaded
            reject(new Error('Override UI not available. Please contact a manager.'));
            return;
          }

          DiscountOverrideUI.open(
            {
              requestedBy    : actor.name || 'Current user',
              discountSummary: discStr + ' (' + type + ') on table ' + (tableId || '—'),
              limitText      : 'Your limit: ' + limitLabel + '. Entered: ' + discStr,
            },
            function (approvalData) {
              resolve(Object.assign({}, approvalData, { reason: approvalData.reason }));
            },
            reject
          );
        },
      });

      return;  // checkAndApplyDiscount handles everything asynchronously
    }

    // ── Fallback path: DiscountPermissions not loaded — apply directly ──────
    // 7F.DISCOUNT.2.4 — Centralized validation
    var validation = (typeof DiscountRuntime !== 'undefined')
      ? DiscountRuntime.validate({ type: type, value: value, base: subtotal, scope: 'bill' })
      : { ok: !isNaN(value) && value >= 0 && (type !== 'flat' || value <= subtotal), error: 'Invalid discount.' };

    if (!validation.ok) {
      _showError('discount-error', validation.error);
      return;
    }

    _applyBillDecision(
      { discountType: type, discountValue: value, discountAmount: 0, override: null, approved: true, appliedBy: { id: '', name: '', role: '' } },
      type, value, subtotal, tableId
    );
  }

  // ─── Internal: commit an approved bill discount to state + UI ─────────────
  //
  // Called by both the approved-inline path and the override-approved path.
  // Keeps the write logic in one place so both paths stay in sync.

  function _applyBillDecision(decision, type, value, subtotal, tableId) {
    var discType  = (decision && decision.discountType)  || type;
    var discValue = (decision && decision.discountValue) || value;

    // 7F.DISCOUNT.2.3 — Write through DiscountRuntime (persists to TableSessionManager)
    if (typeof DiscountRuntime !== 'undefined') {
      var result = DiscountRuntime.setBillDiscount(tableId, {
        type    : discType,
        value   : discValue,
        subtotal: subtotal,
        note    : 'Applied from counter discount popup' + (decision.override ? ' (manager override)' : ''),
      });
      if (!result.ok) {
        _showError('discount-error', result.error);
        return;
      }
    } else {
      if (tableId && typeof TableSessionManager !== 'undefined') {
        TableSessionManager.saveDiscount(tableId, {
          type      : discType,
          value     : discValue,
          note      : 'Applied from counter',
          appliedBy : decision.appliedBy,
          override  : decision.override,
        });
      }
    }

    // Sync _discountState (counter.js expects this for takeaway reads)
    if (typeof _discountState !== 'undefined') {
      _discountState.type  = discType;
      _discountState.value = discValue;
    }

    // Toolbar badge
    var btn = document.getElementById('toolbar-discount-btn');
    if (btn) {
      btn.classList.add('discount-active');
      var lbl = document.getElementById('toolbar-discount-label');
      if (lbl) lbl.textContent = discType === 'percent' ? (discValue + '%') : ('₹' + discValue);
    }

    if (typeof _renderSummaryWithPricing === 'function') _renderSummaryWithPricing();

    var discStr = discType === 'percent' ? (discValue + '%') : ('₹' + discValue);
    var suffix  = (decision.override && decision.override.approvedBy)
      ? ' ✓ override by ' + decision.override.approvedBy.name
      : '';
    if (typeof showToast === 'function') {
      showToast('🏷️ Discount applied — ' + discStr + suffix, 'success');
    }

    // Analytics hook
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartDiscountApplied(discType, discValue, tableId || null); } catch (e) {}
    }

    // ── Phase 7F.DISCOUNT.DEBUG.1 — Audit + Activity Pipeline Bridge ──────
    (function _auditAndLog() {
      try {
        var actor = (decision && decision.appliedBy) || null;
        if (!actor || !actor.role) {
          if (typeof CurrentStaff !== 'undefined' && CurrentStaff.get) actor = CurrentStaff.get();
        }
        if (!actor && typeof TF_ROLE_CONTEXT !== 'undefined') {
          try {
            var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
            actor = {
              id  : (u && (u.userId || u.id)) || '',
              name: (u && (u.fullName || u.name || u.userId)) || (TF_ROLE_CONTEXT.role ? TF_ROLE_CONTEXT.role() : 'Staff'),
              role: TF_ROLE_CONTEXT.role ? TF_ROLE_CONTEXT.role() : 'cashier',
            };
          } catch (_a) {}
        }
        actor = actor || { id: '', name: 'Staff', role: 'cashier' };

        var discountAmount = 0;
        if (discType === 'percent') {
          discountAmount = Math.round(subtotal * (Math.min(discValue, 100) / 100) * 100) / 100;
        } else {
          discountAmount = Math.min(discValue, subtotal);
        }

        // Path 1: DiscountPermissions.audit() — preferred
        if (typeof DiscountPermissions !== 'undefined' && typeof DiscountPermissions.audit === 'function') {
          // Only call audit if decision doesn't already have an auditId (avoid double-audit)
          if (!decision.auditId) {
            var auditDecision = Object.assign({
              discountType  : discType,
              discountValue : discValue,
              discountAmount: discountAmount,
              scope         : 'order',
              tableId       : tableId || null,
              itemKey       : null,
              appliedBy     : actor,
              appliedAt     : new Date().toISOString(),
              override      : decision.override || null,
              approved      : true,
              note          : 'Discount applied by ' + actor.name,
            }, decision.auditId ? { auditId: decision.auditId } : {});
            DiscountPermissions.audit(auditDecision);
          }
          console.log('[DiscountAnalytics] ✅ DiscountPermissions.audit() called — DISCOUNT_APPROVED emitted → Intelligence pipeline.');
        } else if (typeof eventBus !== 'undefined') {
          eventBus.emit('DISCOUNT_APPROVED', {
            tableId      : tableId || null,
            auditId      : 'dsc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            appliedBy    : actor,
            discountType : discType,
            discountValue: discValue,
            override     : decision.override || null,
            at           : new Date().toISOString(),
          });
          console.log('[DiscountAnalytics] ✅ DISCOUNT_APPROVED emitted directly (DiscountPermissions not loaded).');
        }

        if (typeof ActivityLogger !== 'undefined' && ActivityLogger.Actions && typeof ActivityLogger.Actions.applyDiscount === 'function') {
          ActivityLogger.Actions.applyDiscount({
            tableId : tableId || null,
            metadata: {
              discountType  : discType,
              discountValue : discValue,
              discountAmount: discountAmount,
              isHighOverride: !!(decision.override),
            },
          });
        }

      } catch (auditErr) {
        console.warn('[DiscountAnalytics] Audit bridge error (non-fatal):', auditErr);
      }
    }());
    // ── End Phase 7F.DISCOUNT.DEBUG.1 audit bridge ───────────────────────

    var overlay = _el('discount-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  // ─── Bill discount — remove ────────────────────────────────────────────────

  function removeBill() {
    var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';

    if (typeof DiscountRuntime !== 'undefined') {
      DiscountRuntime.clearBillDiscount(tableId);
    } else if (tableId && typeof TableSessionManager !== 'undefined') {
      TableSessionManager.removeDiscount(tableId);
    }

    if (typeof _discountState !== 'undefined') {
      _discountState.value = 0;
    }

    var btn = document.getElementById('toolbar-discount-btn');
    if (btn) {
      btn.classList.remove('discount-active');
      var lbl = document.getElementById('toolbar-discount-label');
      if (lbl) lbl.textContent = 'Discount';
    }

    if (typeof _renderSummaryWithPricing === 'function') _renderSummaryWithPricing();
    if (typeof showToast === 'function') showToast('🏷️ Discount removed', 'info');

    var overlay = _el('discount-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  Item discount popup
  // ═══════════════════════════════════════════════════════════════════════════

  function openItem(itemKey) {
    // 7F.DISCOUNT.2.1 — Enable guard
    if (typeof DiscountRuntime !== 'undefined' && !DiscountRuntime.isEnabled()) {
      if (typeof showToast === 'function') showToast('⛔ Discounts are currently disabled.', 'error');
      return;
    }

    var rt = global._DP_RUNTIME_CONFIG || {};
    if (rt.allowItemDiscount === false) {
      if (typeof showToast === 'function') showToast('⛔ Item discounts are disabled in Settings.', 'error');
      return;
    }

    if (!itemKey) return;
    if (typeof selectedItems === 'undefined' || !selectedItems) return;

    var item = selectedItems.find(function (i) { return i.key === itemKey; });
    if (!item) { if (typeof showToast === 'function') showToast('Item not found in cart', 'error'); return; }

    _itemState.itemKey   = itemKey;
    _itemState.itemName  = item.name + (item.size ? ' (' + item.size + ')' : '');
    _itemState.basePrice = item.basePrice || item.price || 0;
    _itemState.type      = (item.discount && item.discount.type) || 'percent';

    var nameEl  = _el('item-disc-modal-name');
    var priceEl = _el('item-disc-modal-price');
    if (nameEl)  nameEl.textContent  = _itemState.itemName;
    if (priceEl) priceEl.textContent = _fmt(_itemState.basePrice);

    var inp = _el('item-disc-value-input');
    if (inp) inp.value = (item.discount && item.discount.value) ? item.discount.value : '';

    var removeBtn = _el('item-disc-remove-btn');
    if (removeBtn) removeBtn.style.display = (item.discount && item.discount.amount > 0) ? '' : 'none';

    _switchItemTab(_itemState.type, false);
    _clearError('item-disc-error');
    _previewItem();

    var overlay = _el('item-disc-modal-overlay');
    if (overlay) requestAnimationFrame(function () { overlay.classList.add('open'); });
    if (inp) setTimeout(function () { inp.focus(); inp.select(); }, 100);
  }

  function closeItem(evt) {
    if (evt && evt.target !== _el('item-disc-modal-overlay')) return;
    var overlay = _el('item-disc-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  function _switchItemTab(type, clearInput) {
    _itemState.type = type;
    clearInput = (clearInput !== false);

    var tabPct  = _el('item-disc-tab-percent');
    var tabFlat = _el('item-disc-tab-flat');
    if (tabPct)  tabPct.classList.toggle('discount-type-active',  type === 'percent');
    if (tabFlat) tabFlat.classList.toggle('discount-type-active', type === 'flat');

    var prefix = _el('item-disc-input-prefix');
    if (prefix) prefix.textContent = (type === 'percent') ? '%' : '₹';

    var presets    = document.querySelectorAll('.item-disc-preset-btn');
    var pctLabels  = ['5%', '10%', '15%', '20%', '25%'];
    var flatLabels = ['₹10', '₹20', '₹50', '₹100', '₹200'];
    presets.forEach(function (btn, i) {
      btn.textContent = (type === 'percent') ? pctLabels[i] : flatLabels[i];
      var rawVal = (type === 'percent')
        ? parseFloat(pctLabels[i])
        : parseFloat(flatLabels[i].replace('₹', ''));
      btn.onclick = (function (v) { return function () { _applyItemPreset(v); }; })(rawVal);
    });

    var inp = _el('item-disc-value-input');
    if (clearInput && inp) inp.value = '';
    _clearError('item-disc-error');
    _previewItem();
  }

  function _applyItemPreset(val) {
    var inp = _el('item-disc-value-input');
    if (inp) inp.value = val;
    _previewItem();
  }

  function _previewItem() {
    var value     = parseFloat((_el('item-disc-value-input') || {}).value) || 0;
    var type      = _itemState.type;
    var basePrice = _itemState.basePrice;

    var discAmt = (typeof DiscountRuntime !== 'undefined')
      ? DiscountRuntime.computeAmount(type, value, basePrice)
      : (type === 'percent'
          ? Math.round(basePrice * Math.min(value, 100) / 100 * 100) / 100
          : Math.max(0, Math.min(value, basePrice)));

    var finalPrice = Math.max(0, Math.round((basePrice - discAmt) * 100) / 100);

    if (_el('item-dp-base'))   _el('item-dp-base').textContent   = _fmt(basePrice);
    if (_el('item-dp-disc'))   _el('item-dp-disc').textContent   = '–' + _fmt(discAmt);
    if (_el('item-dp-final'))  _el('item-dp-final').textContent  = _fmt(finalPrice);
    if (_el('item-dp-disc-label')) {
      _el('item-dp-disc-label').textContent = type === 'percent' ? 'Discount (' + value + '%)' : 'Discount';
    }
    var discRow = _el('item-dp-disc-row');
    if (discRow) discRow.style.opacity = discAmt > 0 ? '1' : '0.4';
  }

  function applyItem() {
    _clearError('item-disc-error');

    var itemKey   = _itemState.itemKey;
    var value     = parseFloat((_el('item-disc-value-input') || {}).value);
    var type      = _itemState.type;
    var basePrice = _itemState.basePrice;

    if (!itemKey) { _showError('item-disc-error', 'No item selected.'); return; }

    // 7F.DISCOUNT.2.4 — Centralized validation
    var validation = (typeof DiscountRuntime !== 'undefined')
      ? DiscountRuntime.validate({ type: type, value: value, base: basePrice, scope: 'item' })
      : { ok: !isNaN(value) && value >= 0, error: 'Invalid discount.' };

    if (!validation.ok) {
      _showError('item-disc-error', validation.error);
      return;
    }

    // Update selectedItems
    if (typeof selectedItems === 'undefined' || !selectedItems) {
      _showError('item-disc-error', 'Cart unavailable.'); return;
    }
    var item = selectedItems.find(function (i) { return i.key === itemKey; });
    if (!item) { _showError('item-disc-error', 'Item not found.'); return; }

    if (typeof item.basePrice !== 'number') item.basePrice = Number(item.price) || 0;

    var discAmt = (typeof DiscountRuntime !== 'undefined')
      ? DiscountRuntime.computeAmount(type, value, item.basePrice)
      : Math.round(item.basePrice * (value / 100) * 100) / 100;

    item.discount   = { type: type, value: value, amount: discAmt, appliedAt: new Date().toISOString() };
    item.finalPrice = Math.max(0, Math.round((item.basePrice - discAmt) * 100) / 100);

    // Persist to TableSessionManager
    var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
    if (tableId && typeof TableSessionManager !== 'undefined') {
      var result = TableSessionManager.saveItemDiscount(tableId, itemKey, {
        type: type, value: value, note: 'Applied from counter item discount popup',
      });
      if (result && !result.ok) {
        _showError('item-disc-error', result.error || 'Failed to apply discount.');
        return;
      }
      // Sync selectedItems from session cart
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

    // Write through DiscountRuntime for state tracking
    if (typeof DiscountRuntime !== 'undefined') {
      DiscountRuntime.setItemDiscount(tableId, itemKey, {
        type: type, value: value, basePrice: item.basePrice,
      });
    }

    if (typeof _syncUI === 'function') _syncUI();

    if (typeof showToast === 'function') {
      showToast('🏷️ Item discount: ' + (type === 'percent' ? value + '%' : '₹' + value) + ' on ' + _itemState.itemName, 'success');
    }

    var overlay = _el('item-disc-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  function removeItem(itemKey) {
    var key = itemKey || _itemState.itemKey;
    if (!key) return;

    if (typeof selectedItems === 'undefined' || !selectedItems) return;
    var item = selectedItems.find(function (i) { return i.key === key; });
    if (!item) return;

    var itemName = item.name + (item.size ? ' (' + item.size + ')' : '');

    item.finalPrice = item.basePrice || item.price;
    item.discount   = null;

    var tableId = typeof _readCurrentTable === 'function' ? _readCurrentTable() : '';
    if (tableId && typeof TableSessionManager !== 'undefined') {
      var result = TableSessionManager.removeItemDiscount(tableId, key);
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

    if (typeof DiscountRuntime !== 'undefined') {
      DiscountRuntime.clearItemDiscount(tableId, key);
    }

    if (typeof _syncUI === 'function') _syncUI();
    if (typeof showToast === 'function') showToast('🏷️ Item discount removed from ' + itemName, 'info');

    var overlay = _el('item-disc-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.DiscountPopup = {
    // Bill popup
    openBill        : openBill,
    closeBill       : closeBill,
    applyBill       : applyBill,
    removeBill      : removeBill,
    switchBillTab   : _switchBillTab,
    applyBillPreset : _applyBillPreset,
    previewBill     : _previewBill,
    // Item popup
    openItem        : openItem,
    closeItem       : closeItem,
    applyItem       : applyItem,
    removeItem      : removeItem,
    switchItemTab   : _switchItemTab,
    applyItemPreset : _applyItemPreset,
    previewItem     : _previewItem,
  };

  console.log('[DiscountPopup] ✅ Phase 7F.DISCOUNT.2.6 — Lightweight popup loaded.',
    '| DiscountRuntime:', (typeof DiscountRuntime !== 'undefined' ? '✅' : '⚠️ not yet loaded'));

}(window));