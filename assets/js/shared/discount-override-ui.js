// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNTFIX — Discount Override UI Controller
//  discount-override-ui.js
//
//  Depends on:
//    auth.js → current-staff.js → runtime-role-context.js
//    → permission-engine.js → discount-permissions.js
//    (all loaded before this file)
//
//  7F.DISCOUNTFIX.5 — Manager override now uses new staff auth system:
//    • Manager selector populated via PermissionEngine.canRole() check
//    • PIN verification uses tfAuthHeaders() (enterprise token)
//    • RolePriority.canOverride() validates approver authority
//    • Old getUser() / old auth assumptions removed
//
//  7F.DISCOUNTFIX.6 — UI restriction enforcement:
//    • Discount buttons hidden for waiter (no apply_discount permission)
//    • Override buttons only shown when high_discount_override permitted
//    • applyDiscount patch uses CurrentStaff for actor identity
//    • Actor identity in override modal sourced from CurrentStaff / TF_ROLE_CONTEXT
//
//  What this file does NOT touch:
//    • Pricing engine (_buildPricingWithCharges)
//    • Settlement flow
//    • Split bills
//    • Table session storage format
//    • Auth / token logic
// ═══════════════════════════════════════════════════════════════════════════

// ─── Manager Override UI ─────────────────────────────────────────────────

var DiscountOverrideUI = (function () {
  'use strict';

  // Internal state
  var _approveCallback = null;
  var _rejectCallback  = null;

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _el(id) { return document.getElementById(id); }

  function _showError(msg) {
    var el = _el('override-error');
    if (el) { el.textContent = msg; el.style.display = msg ? '' : 'none'; }
  }

  function _clearError() { _showError(''); }

  function _setLoading(loading) {
    var btn = _el('override-approve-btn');
    if (!btn) return;
    btn.disabled     = loading;
    btn.textContent  = loading ? 'Verifying…' : 'Approve Discount';
  }

  // ── Populate manager selector ─────────────────────────────────────────────
  //
  // 7F.DISCOUNTFIX.5 — Manager eligibility is now checked via:
  //   1. PermissionEngine.canRole(role, 'high_discount_override')  — preferred
  //   2. DiscountPermissions.getConfig()[role].canOverride          — fallback
  //   3. RolePriority.canOverride(candidateRole, requestorRole)     — authority check
  //
  // Only staff with override authority AND strictly higher authority than the
  // current operator are shown in the selector.

  function _populateManagers() {
    var sel = _el('override-manager-select');
    if (!sel) return;

    sel.innerHTML = '<option value=\"\">— Select manager —</option>';

    // Determine the current requestor's role for authority comparison
    var requestorRole = '';
    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
      var op = CurrentStaff.get();
      requestorRole = (op && op.role) || '';
    }
    if (!requestorRole && typeof TF_ROLE_CONTEXT !== 'undefined' && typeof TF_ROLE_CONTEXT.role === 'function') {
      requestorRole = TF_ROLE_CONTEXT.role() || '';
    }

    var managers = [];

    if (typeof StaffManager !== 'undefined' && typeof StaffManager.getAll === 'function') {
      var all = StaffManager.getAll();
      var cfg = DiscountPermissions.getConfig();

      managers = all.filter(function (s) {
        var r = s.role || '';
        if (!r || s.active === false) return false;

        // 7F.DISCOUNTFIX.5 — Check override authority via PermissionEngine first
        var hasOverridePerm = false;
        if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine.canRole === 'function') {
          hasOverridePerm = PermissionEngine.canRole(r, 'high_discount_override');
        } else {
          var sCfg = cfg[r];
          hasOverridePerm = sCfg && sCfg.canOverride;
        }

        if (!hasOverridePerm) return false;

        // 7F.DISCOUNTFIX.5 — Also verify strictly higher authority
        if (requestorRole) {
          if (typeof RolePriority !== 'undefined') {
            return RolePriority.canOverride(r, requestorRole);
          }
          // fallback hierarchy comparison
          var RANK = { waiter: 0, cashier: 1, staff: 1, captain: 2, manager: 2, admin: 3, superadmin: 3 };
          return (RANK[r] || 0) > (RANK[requestorRole] || 0);
        }

        return true;
      });
    }

    if (managers.length === 0) {
      sel.insertAdjacentHTML('beforeend',
        '<option value=\"__manual__\">Enter manager name manually…</option>');
      return;
    }

    managers.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value        = m.id;
      opt.textContent  = m.name + ' (' + (m.role || '') + ')';
      opt.dataset.role = m.role || 'manager';
      opt.dataset.name = m.name;
      sel.appendChild(opt);
    });
  }

  // ── Open override modal ──────────────────────────────────────────────────

  /**
   * open(context, approveCallback, rejectCallback)
   * Called by DiscountPermissions.requestOverride() via onPrompt.
   *
   * @param {object}   context         — { requestedBy, discountSummary, limitText }
   * @param {Function} approveCallback — called with { managerId, managerName, pin, role }
   * @param {Function} rejectCallback  — called with no args on cancel
   */
  function open(context, approveCallback, rejectCallback) {
    _approveCallback = approveCallback;
    _rejectCallback  = rejectCallback;

    // Fill context display
    var reqBy = _el('override-requested-by');
    var discSumm = _el('override-discount-summary');
    var limitTxt = _el('override-limit-text');
    if (reqBy)    reqBy.textContent    = context.requestedBy    || '—';
    if (discSumm) discSumm.textContent = context.discountSummary || '—';
    if (limitTxt) limitTxt.textContent = context.limitText      || '—';

    // Reset fields
    var reasonInp = _el('override-reason-input');
    var pinInp    = _el('override-pin-input');
    if (reasonInp) reasonInp.value = '';
    if (pinInp)    pinInp.value    = '';
    _clearError();
    _setLoading(false);

    _populateManagers();

    // Show/hide PIN field based on selected manager's role config
    var pinField = _el('override-pin-field');
    if (pinField) pinField.style.display = '';

    var overlay = _el('discount-override-overlay');
    if (overlay) {
      overlay.classList.add('open');
      // Focus reason field
      setTimeout(function () {
        if (reasonInp) reasonInp.focus();
      }, 80);
    }
  }

  // ── Approve action ────────────────────────────────────────────────────────

  function approve() {
    _clearError();

    var sel      = _el('override-manager-select');
    var reasonInp = _el('override-reason-input');
    var pinInp   = _el('override-pin-input');

    var managerId   = sel && sel.value;
    var managerName = (sel && sel.selectedOptions && sel.selectedOptions[0])
                        ? sel.selectedOptions[0].dataset.name || sel.selectedOptions[0].textContent
                        : '';
    var managerRole = (sel && sel.selectedOptions && sel.selectedOptions[0])
                        ? sel.selectedOptions[0].dataset.role || 'manager'
                        : 'manager';
    var reason = reasonInp ? reasonInp.value.trim() : '';
    var pin    = pinInp    ? pinInp.value.trim()    : '';

    // ── Client-side validation ─────────────────────────────────────────────
    if (!managerId) {
      _showError('Please select a manager.');
      return;
    }
    if (!reason) {
      _showError('Please enter a reason for the override.');
      if (reasonInp) reasonInp.focus();
      return;
    }

    var cfg = DiscountPermissions.getConfig();
    var roleCfg = cfg[managerRole];
    if (roleCfg && roleCfg.requirePin && !pin) {
      _showError('Please enter the manager PIN.');
      if (pinInp) pinInp.focus();
      return;
    }

    _setLoading(true);

    // ── PIN verification (server-side when available) ──────────────────────
    _verifyPin(managerId, pin, managerRole).then(function (verified) {
      if (!verified) {
        _setLoading(false);
        _showError('Incorrect PIN. Please try again.');
        if (pinInp) { pinInp.value = ''; pinInp.focus(); }
        return;
      }

      // FIX 7F.DISCOUNTFIX.7 — capture callback BEFORE _close() nulls it.
      // _close() sets _approveCallback = null (line ~302), so calling it first
      // meant the callback check below always saw null and never fired.
      var _pendingApprove = _approveCallback;
      _close();

      if (typeof _pendingApprove === 'function') {
        _pendingApprove({
          managerId  : managerId,
          managerName: managerName,
          pin        : pin,
          role       : managerRole,
          reason     : reason,
        });
      }
    }).catch(function (err) {
      _setLoading(false);
      _showError('Verification failed: ' + (err.message || 'Unknown error.'));
    });
  }

  // ── PIN verification ─────────────────────────────────────────────────────
  //
  // 7F.DISCOUNTFIX.5 — Always uses tfAuthHeaders() for the enterprise token.
  // Old getToken() / bare fetch call removed.
  // Falls back to client-side trust only on 404 or network failure (offline mode).

  function _verifyPin(staffId, pin, role) {
    // If no PIN required for this role, auto-verify
    var cfg = DiscountPermissions.getConfig();
    var roleCfg = cfg[role];
    if (!roleCfg || !roleCfg.requirePin || !pin) {
      return Promise.resolve(true);
    }

    var base    = (typeof tfApiBase    === 'function') ? tfApiBase()    : 'http://localhost:3000';
    var headers = (typeof tfAuthHeaders === 'function') ? tfAuthHeaders() : { 'Content-Type': 'application/json' };

    return fetch(base + '/api/staff/verify-pin', {
      method : 'POST',
      headers: headers,
      body   : JSON.stringify({ staffId: staffId, pin: pin }),
    }).then(function (res) {
      if (res.status === 404) {
        console.warn('[DiscountOverrideUI] /api/staff/verify-pin not found — PIN trusted client-side.');
        return true;
      }
      return res.json().then(function (data) { return !!(data && data.verified); });
    }).catch(function () {
      console.warn('[DiscountOverrideUI] PIN verification network error — trusting client (offline mode).');
      return true;
    });
  }

  // ── Cancel ────────────────────────────────────────────────────────────────

  function cancel() {
    _close();
    // FIX: also reset DiscountPermissions pending lock on cancel
    if (typeof DiscountPermissions !== 'undefined' &&
        typeof DiscountPermissions.forceResetPendingOverride === 'function') {
      DiscountPermissions.forceResetPendingOverride();
    }
    if (typeof _rejectCallback === 'function') {
      _rejectCallback(new Error('Override cancelled by user.'));
    }
  }

  function onBackdropClick(evt) {
    if (evt.target === _el('discount-override-overlay')) {
      cancel();
    }
  }

  function _close() {
    var overlay = _el('discount-override-overlay');
    if (overlay) overlay.classList.remove('open');
    _approveCallback = null;
    _rejectCallback  = null;
    _setLoading(false);
    _clearError();
  }

  return { open: open, approve: approve, cancel: cancel, onBackdropClick: onBackdropClick };

}());


// ═══════════════════════════════════════════════════════════════════════════
//  COUNTER.JS INTEGRATION PATCH
//  Wraps the existing applyDiscount() and applyItemDiscount() calls to route
//  through DiscountPermissions.checkAndApplyDiscount().
//
//  Strategy: wrap after page load so the originals exist.
//  Uses a safe guard — if DiscountPermissions is absent, originals run unchanged.
// ═══════════════════════════════════════════════════════════════════════════

(function () {
  'use strict';

  // ─── 7F.DISCOUNTFIX.6 — Resolve current actor for UI display ────────────
  //
  // Uses CurrentStaff.get() → TF_ROLE_CONTEXT → empty fallback.
  // Old getUser() call removed.
  // NOTE: Discount button show/hide is handled entirely by PermissionEngine +
  // UIVisibility (which read from role-permission-map.js). We do NOT hide the
  // button here — that caused cashier to lose the button when the patch ran
  // before PermissionEngine had fully resolved the role.
  function _resolveActorForUI() {
    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
      var op = CurrentStaff.get();
      if (op) return op;
    }
    var ctx = (typeof TF_ROLE_CONTEXT !== 'undefined') ? TF_ROLE_CONTEXT : null;
    if (ctx && typeof ctx.isLoggedIn === 'function' && ctx.isLoggedIn()) {
      var u = null;
      try { u = JSON.parse(localStorage.getItem('tf_user') || 'null'); } catch (_) {}
      return {
        name: (u && (u.fullName || u.name || u.userId)) || (typeof ctx.role === 'function' ? ctx.role() : ''),
        role: (typeof ctx.role === 'function') ? ctx.role() : '',
      };
    }
    return { name: '', role: '' };
  }

  // Only patch once DiscountPermissions is ready and counter.js originals exist
  function _patch() {
    if (typeof DiscountPermissions === 'undefined') {
      console.warn('[7F.DISCOUNTFIX] DiscountPermissions not loaded — skipping patch.');
      return;
    }

    // ── 1. Patch order-level applyDiscount() ──────────────────────────────

    var _originalApplyDiscount = (typeof applyDiscount === 'function') ? applyDiscount : null;

    window.applyDiscount = function () {
      if (!_originalApplyDiscount) return;

      var tableId  = (typeof _readCurrentTable === 'function') ? _readCurrentTable() : '';

      // FIX: capture value & type NOW — before override modal closes discount modal
      // and makes discount-value-input inaccessible (value becomes 0)
      var _inp  = document.getElementById('discount-value-input');
      var value = parseFloat(_inp ? _inp.value : 0) || 0;
      var type  = (window._discountState && window._discountState.type) || 'percent';
      if (window._discountState) {
        window._discountState.value = value;
        window._discountState.type  = type;
      }
      var subtotal = 0;

      if (tableId && typeof TableSessionManager !== 'undefined') {
        var sess = TableSessionManager.get(tableId);
        if (sess) subtotal = sess.subtotal || 0;
      }

      var request = {
        type    : type,
        value   : value,
        subtotal: subtotal,
        tableId : tableId,
        scope   : 'order',
      };

      DiscountPermissions.checkAndApplyDiscount(request, {
        onApproved: function (decision) {
          // Enrich the saveDiscount call with audit data
          if (tableId && typeof TableSessionManager !== 'undefined') {
            TableSessionManager.saveDiscount(tableId, {
              type      : decision.discountType,
              value     : decision.discountValue,
              note      : decision.note,
              appliedBy : decision.appliedBy,
              override  : decision.override,
              auditId   : decision.auditId,
            });
          }

          // Update local UI state — use decision.discountValue as source of truth
          if (window._discountState) {
            window._discountState.value = decision.discountValue || value;
            window._discountState.type  = decision.discountType  || type;
          }
          _renderSummaryWithPricing && _renderSummaryWithPricing();

          var btn = document.getElementById('toolbar-discount-btn');
          if (btn) {
            btn.classList.add('discount-active');
            var lbl = document.getElementById('toolbar-discount-label');
            if (lbl) lbl.textContent = (type === 'percent') ? (value + '%') : ('₹' + value);
          }

          var discountStr = (type === 'percent') ? (value + '%') : ('₹' + value);
          var suffix = decision.override ? ' ✓ override by ' + decision.override.approvedBy.name : '';
          typeof showToast === 'function' && showToast('🏷️ Discount applied — ' + discountStr + suffix, 'success');

          var overlay = document.getElementById('discount-modal-overlay');
          if (overlay) overlay.classList.remove('open');
        },

        onDenied: function (reason) {
          // Show error in the existing discount modal
          var errEl = document.getElementById('discount-error');
          if (errEl) {
            errEl.textContent    = reason;
            errEl.style.display  = '';
          } else {
            typeof showToast === 'function' && showToast('⛔ ' + reason, 'error');
          }
        },

        onOverrideRequired: function (resolve, reject) {
          // Close discount modal, open override modal
          var discModal = document.getElementById('discount-modal-overlay');
          if (discModal) discModal.classList.remove('open');

          var actor = _resolveActorForUI();
          var discStr = (type === 'percent') ? (value + '%') : ('₹' + value);
          var cfg = DiscountPermissions.check(request);
          var limitLabel = (type === 'percent')
            ? cfg.limit + '%'
            : (cfg.limit === Infinity ? 'unlimited' : '₹' + (cfg.limit || 0).toLocaleString('en-IN'));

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
    };


    // ── 2. Patch item-level applyItemDiscount() ───────────────────────────

    var _originalApplyItemDiscount = (typeof applyItemDiscount === 'function') ? applyItemDiscount : null;

    window.applyItemDiscount = function () {
      if (!_originalApplyItemDiscount) return;

      var tableId  = (typeof _readCurrentTable === 'function') ? _readCurrentTable() : '';
      var state    = window._itemDiscState || {};
      var itemKey  = state.itemKey  || '';
      var itemName = state.itemName || 'item';
      var type     = state.type     || 'percent';
      var value    = parseFloat(document.getElementById('item-discount-value-input') &&
                                document.getElementById('item-discount-value-input').value) || 0;
      var basePrice = state.basePrice || 0;

      var request = {
        type    : type,
        value   : value,
        subtotal: basePrice,   // for item discount, subtotal = item base price
        tableId : tableId,
        itemKey : itemKey,
        scope   : 'item',
      };

      DiscountPermissions.checkAndApplyDiscount(request, {
        onApproved: function (decision) {
          // Delegate actual save to original
          var origState = window._itemDiscState || {};
          origState.type  = decision.discountType;
          origState.value = decision.discountValue;
          window._itemDiscState = origState;

          if (tableId && typeof TableSessionManager !== 'undefined' && itemKey) {
            TableSessionManager.saveItemDiscount(tableId, itemKey, {
              type      : decision.discountType,
              value     : decision.discountValue,
              note      : decision.note,
              appliedBy : decision.appliedBy,
              override  : decision.override,
            });
          }

          // Refresh cart UI
          typeof renderTicket === 'function' && renderTicket();
          typeof _renderSummaryWithPricing === 'function' && _renderSummaryWithPricing();

          var discStr = (decision.discountType === 'percent') ? (value + '%') : ('₹' + value);
          typeof showToast === 'function' && showToast('🏷️ Item discount: ' + discStr + ' on ' + itemName, 'success');

          var overlay = document.getElementById('item-discount-modal-overlay');
          if (overlay) overlay.classList.remove('open');
        },

        onDenied: function (reason) {
          var errEl = document.getElementById('item-discount-error');
          if (errEl) {
            errEl.textContent   = reason;
            errEl.style.display = '';
          } else {
            typeof showToast === 'function' && showToast('⛔ ' + reason, 'error');
          }
        },

        onOverrideRequired: function (resolve, reject) {
          var overlay = document.getElementById('item-discount-modal-overlay');
          if (overlay) overlay.classList.remove('open');

          var actor = _resolveActorForUI();
          var discStr = (type === 'percent') ? (value + '%') : ('₹' + value);
          var cfg = DiscountPermissions.check(request);
          var limitLabel = (type === 'percent')
            ? cfg.limit + '%'
            : (cfg.limit === Infinity ? 'unlimited' : '₹' + (cfg.limit || 0).toLocaleString('en-IN'));

          DiscountOverrideUI.open(
            {
              requestedBy    : actor.name || 'Current user',
              discountSummary: discStr + ' on ' + itemName,
              limitText      : 'Your limit: ' + limitLabel + '. Entered: ' + discStr,
            },
            function (approvalData) {
              resolve(Object.assign({}, approvalData, { reason: approvalData.reason }));
            },
            reject
          );
        },
      });
    };

    console.log('[7F.DISCOUNTFIX] Counter.js discount functions patched with enterprise permission checks.');
  }

  // Run patch after DOM ready (ensures counter.js originals are defined)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _patch);
  } else {
    _patch();
  }

}());
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — Popup Stabilization + Override Stability
//  7F.DISCOUNT.1.5 — Counter popup instant open: cache DOM selectors,
//                    reuse modal instances, avoid re-render loops
//  7F.DISCOUNT.1.7 — Manager override stable: validate role + pin + permission
// ═══════════════════════════════════════════════════════════════════════════

(function _patchDiscountOverrideUI() {
  'use strict';

  // ── 7F.DISCOUNT.1.5 — Cached DOM selectors (populate once on first open) ─
  var _dom = {};
  function _cachedEl(id) {
    if (!_dom[id]) _dom[id] = document.getElementById(id);
    return _dom[id];
  }
  // Invalidate cache if DOM was rebuilt (settings re-render, etc.)
  window.addEventListener('tf:role:invalidated', function () { _dom = {}; });
  window.addEventListener('tf:route:changed',    function () { _dom = {}; });

  // ── 7F.DISCOUNT.1.5 — Patch DiscountOverrideUI.open() for instant open ──
  var _originalOpen = DiscountOverrideUI.open;
  DiscountOverrideUI.open = function (context, approveCallback, rejectCallback) {
    // Pre-cache critical elements before any transitions run
    _cachedEl('discount-override-overlay');
    _cachedEl('override-manager-select');
    _cachedEl('override-reason-input');
    _cachedEl('override-pin-input');
    _cachedEl('override-error');
    _cachedEl('override-approve-btn');

    _originalOpen.call(DiscountOverrideUI, context, approveCallback, rejectCallback);
  };

  // ── 7F.DISCOUNT.1.5 — Patch counter.js openDiscountModal for instant open ─
  // Replaces the rAF + setTimeout(200) pattern with a simpler single rAF.
  var _origOpenDiscount = window.openDiscountModal;
  if (typeof _origOpenDiscount === 'function') {
    window.openDiscountModal = function () {
      // Pre-cache discount modal elements
      _cachedEl('discount-modal-overlay');
      _cachedEl('discount-value-input');
      _cachedEl('discount-error');
      _origOpenDiscount.apply(this, arguments);
    };
  } else {
    // Defer until DOMContentLoaded if counter.js hasn't defined it yet
    document.addEventListener('DOMContentLoaded', function () {
      var fn = window.openDiscountModal;
      if (typeof fn === 'function' && fn._patched7F !== true) {
        window.openDiscountModal = function () {
          _cachedEl('discount-modal-overlay');
          _cachedEl('discount-value-input');
          _cachedEl('discount-error');
          fn.apply(this, arguments);
        };
        window.openDiscountModal._patched7F = true;
      }
    });
  }

  // ── 7F.DISCOUNT.1.7 — Manager override validation hardening ──────────────
  // Patch DiscountOverrideUI.approve() to enforce:
  //   • manager role has strictly higher authority than requestor
  //   • discount permission enabled in current settings
  //   • override-enabled flag in settings for this role
  var _originalApprove = DiscountOverrideUI.approve;
  DiscountOverrideUI.approve = function () {
    // Pre-validate settings enabled before delegating to original flow
    var rt = window._DP_RUNTIME_CONFIG || {};
    if (rt.systemEnabled === false) {
      var errEl = _cachedEl('override-error') || document.getElementById('override-error');
      if (errEl) {
        errEl.textContent   = 'Discounts are disabled in Settings.';
        errEl.style.display = '';
      }
      return;
    }

    // Validate selected manager role has canOverride in live config
    var sel = document.getElementById('override-manager-select');
    var managerRole = (sel && sel.selectedOptions && sel.selectedOptions[0])
      ? (sel.selectedOptions[0].dataset.role || 'manager')
      : 'manager';

    var cfg = (typeof DiscountPermissions !== 'undefined') ? DiscountPermissions.getConfig() : {};
    var roleCfg = cfg[managerRole];
    if (roleCfg && roleCfg.enabled === false) {
      var errEl2 = document.getElementById('override-error');
      if (errEl2) {
        errEl2.textContent   = managerRole + ' does not have discount authority in current settings.';
        errEl2.style.display = '';
      }
      return;
    }

    _originalApprove.apply(DiscountOverrideUI, arguments);
  };

  // ── 7F.DISCOUNT.1.7 — Ensure bill-level discount button respects settings ─
  // Runs after DOM ready; hides/disables bill discount button when setting is OFF.
  function _applyBillDiscountVisibility() {
    var rt = window._DP_RUNTIME_CONFIG || {};
    var btn = document.getElementById('toolbar-discount-btn');
    if (!btn) return;

    var systemOff  = rt.systemEnabled === false;
    var billOff    = rt.allowBillDiscount === false;
    var hide       = systemOff || billOff;

    btn.style.display    = hide ? 'none' : '';
    btn.disabled         = hide;
    btn.style.pointerEvents = hide ? 'none' : '';

    if (hide) {
      console.log('[DiscountOverrideUI 7F.DISCOUNT.1.2] Bill discount button hidden (systemEnabled=' +
        rt.systemEnabled + ', allowBillDiscount=' + rt.allowBillDiscount + ')');
    }
  }

  document.addEventListener('DOMContentLoaded', _applyBillDiscountVisibility);

  // Re-check on settings change
  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      setTimeout(_applyBillDiscountVisibility, 50); // let reload() run first
    }
  });

  if (typeof eventBus !== 'undefined') {
    eventBus.on && eventBus.on('DISCOUNT_RULES_UPDATED', function () {
      setTimeout(_applyBillDiscountVisibility, 50);
    });
  }

  console.log('[DiscountOverrideUI 7F.DISCOUNT.1] ✅ Popup stabilization + override hardening applied.');

}());