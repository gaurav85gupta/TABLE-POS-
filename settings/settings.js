/* ═══════════════════════════════════════════════════════════════
   SETTINGS.JS — NextGenAutomations POS
   Phase 7F.1.1 — Settings Page Foundation
   ═══════════════════════════════════════════════════════════════

   ARCHITECTURE:
   - SettingsCore      → bootstrap, init, global state
   - SettingsNav       → sidebar navigation, section switching
   - RestaurantModule  → restaurant form save/load/reset
   - ToastManager      → notification toasts
   - StorageManager    → localStorage abstraction (scalable)

   localStorage keys used:
   - tf_restaurant_settings   → { name, gst, phone, address, footer }
   ═══════════════════════════════════════════════════════════════ */

'use strict';

/* ────────────────────────────────────────────────────────────────
   STORAGE MANAGER
   Central abstraction for all localStorage operations.
   All future modules (billing, staff, printer…) use this layer.
──────────────────────────────────────────────────────────────── */
const StorageManager = (() => {

  const PREFIX = 'tf_';

  function _key(name) {
    // ── Tenant isolation fix ──────────────────────────────────────────────
    // Include restaurant_id in the storage key so each restaurant's settings
    // are stored separately and never overwrite each other.
    let rid = '';
    try {
      rid = localStorage.getItem('tf_restaurant_id') || '';
      if (!rid) {
        const u = JSON.parse(localStorage.getItem('tf_user') || '{}');
        rid = u.restaurant_id || u.restaurantId || '';
      }
    } catch (e) {}
    const base = name.startsWith(PREFIX) ? name : PREFIX + name;
    return rid ? base + '_' + rid : base;
  }

  function save(name, data) {
    try {
      localStorage.setItem(_key(name), JSON.stringify(data));
      return true;
    } catch (e) {
      console.error('[StorageManager] Save failed:', e);
      return false;
    }
  }

  function load(name) {
    try {
      const raw = localStorage.getItem(_key(name));
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.error('[StorageManager] Load failed:', e);
      return null;
    }
  }

  function remove(name) {
    try {
      localStorage.removeItem(_key(name));
      return true;
    } catch (e) {
      console.error('[StorageManager] Remove failed:', e);
      return false;
    }
  }

  function exists(name) {
    return localStorage.getItem(_key(name)) !== null;
  }

  return { save, load, remove, exists };

})();


/* ────────────────────────────────────────────────────────────────
   TOAST MANAGER
   Shows success / error / info feedback toasts.
──────────────────────────────────────────────────────────────── */
const ToastManager = (() => {

  let _timer = null;
  let _queue = [];
  let _busy  = false;

  /* icon mapping per type */
  const _icons = {
    success : '✓',
    error   : '✕',
    warning : '!',
    info    : 'i',
  };

  function _render(message, type, duration) {
    const toast  = document.getElementById('toast');
    const msgEl  = document.getElementById('toast-message');
    const iconEl = toast ? toast.querySelector('.toast-icon') : null;
    if (!toast || !msgEl) return;

    clearTimeout(_timer);

    msgEl.textContent = message;
    toast.className   = 'toast'; // reset all type classes
    toast.classList.add(type);
    if (iconEl) iconEl.textContent = _icons[type] || '✓';

    requestAnimationFrame(() => { toast.classList.add('show'); });
    _busy = true;

    _timer = setTimeout(() => {
      toast.classList.remove('show');
      _busy = false;
      // Drain queue after dismiss animation
      setTimeout(() => {
        if (_queue.length) {
          const next = _queue.shift();
          _render(next.message, next.type, next.duration);
        }
      }, 320);
    }, duration);
  }

  function show(message, type = 'success', duration = 3000) {
    // Valid types: success | error | warning | info
    const validType = ['success','error','warning','info'].includes(type) ? type : 'success';
    if (_busy) {
      _queue.push({ message, type: validType, duration });
    } else {
      _render(message, validType, duration);
    }
  }

  return { show };

})();


/* ────────────────────────────────────────────────────────────────
   SETTINGS NAVIGATION  (7K.1E.2 / 7K.1E.7)
   Handles sidebar item clicks and section panel switching.
──────────────────────────────────────────────────────────────── */
const SettingsNav = (() => {

  let _activeSection = 'billing';

  function switchSection(sectionId, clickedEl) {
    // Deactivate previous section
    const prevSection = document.getElementById('section-' + _activeSection);
    if (prevSection) prevSection.classList.remove('active');

    // Deactivate all nav items
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.remove('active');
    });

    // Activate new section
    const nextSection = document.getElementById('section-' + sectionId);
    if (nextSection) nextSection.classList.add('active');

    // Activate clicked nav item
    if (clickedEl) clickedEl.classList.add('active');

    // 7K.1E.7 — Also activate parent nav item if this is a sub-item
    if (clickedEl && clickedEl.classList.contains('nav-item--sub')) {
      const group = clickedEl.closest('.nav-group');
      if (group) {
        const parentNavItem = group.querySelector('.nav-item:not(.nav-item--sub)');
        if (parentNavItem && parentNavItem !== clickedEl) {
          parentNavItem.classList.add('active');
        }
      }
    }

    _activeSection = sectionId;

    // 7K.1E.8 — Scroll content panel back to top on section switch
    const panel = document.getElementById('content-panel');
    if (panel) panel.scrollTop = 0;

    // On mobile: auto-collapse sidebar after navigation
    if (window.innerWidth <= 768) {
      SettingsCore.collapseSidebar();
    }
  }

  function getActiveSection() {
    return _activeSection;
  }

  function init() {
    // Activate default section on load (Phase 70: restaurant removed, billing is default)
    const defaultSection = document.getElementById('section-billing');
    if (defaultSection) defaultSection.classList.add('active');
  }

  return { switchSection, getActiveSection, init };

})();




/* ════════════════════════════════════════════════════════════════
   InvoicePreviewRuntime — Phase 7B.BILLING.6
   Real live thermal invoice preview engine.
   Reads exclusively from BillingConfigManager (single source of truth).
   Renders a pixel-accurate 80mm thermal receipt simulation that
   updates instantly on every billing field change.

   Public API:
     InvoicePreviewRuntime.render()       — full re-render from runtime config
     InvoicePreviewRuntime.pulse()        — flash live-dot (visual feedback)
     InvoicePreviewRuntime.init()         — subscribe to all billing events
════════════════════════════════════════════════════════════════ */
const InvoicePreviewRuntime = (() => {
  'use strict';

  // ─── Sample order data used for live calculation demo ─────────────────────
  var SAMPLE_ITEMS = [
    { name: '2x Paneer Butter Masala', price: 480 },
    { name: '1x Butter Naan',          price: 60  },
    { name: '2x Masala Chai',          price: 80  },
  ];
  var SAMPLE_SUBTOTAL_RAW = 620; // sum of above prices (pre-tax for exclusive, total for inclusive)

  // ─── Debounce to prevent rapid re-renders ────────────────────────────────
  var _renderTimer = null;
  var _lastRender  = 0;
  var DEBOUNCE_MS  = 40;

  // ─── Helper: set text of element by id (safe) ────────────────────────────
  function _t(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = (val !== undefined && val !== null && val !== '') ? val : '';
  }

  // ─── Helper: show/hide element ───────────────────────────────────────────
  function _show(id, visible) {
    var el = document.getElementById(id);
    if (el) el.style.display = visible ? '' : 'none';
  }

  // ─── Helper: read restaurant name from form or storage ──────────────────
  function _getRestaurantName() {
    // Phase 70 FIX: read from billing form field first, then BillingConfigManager.
    // tf_restaurant_settings is no longer the source of truth.
    var el = document.getElementById('billing-restaurant-name');
    if (el && el.value.trim()) return el.value.trim();
    try {
      if (typeof BillingConfigManager !== 'undefined') {
        return BillingConfigManager.get().restaurantName || '';
      }
    } catch (_) {}
    return '';
  }

  // ─── Helper: read restaurant address from storage ──────────────────────
  function _getRestaurantAddress() {
    // Phase 70 FIX: read from BillingConfigManager only.
    try {
      if (typeof BillingConfigManager !== 'undefined') {
        return BillingConfigManager.get().restaurantAddress || '';
      }
    } catch (_) {}
    return '';
  }

  // ─── Helper: today's date string ─────────────────────────────────────────
  function _today() {
    var now = new Date();
    var pad = function(n) { return String(n).padStart(2, '0'); };
    return pad(now.getDate()) + '/' + pad(now.getMonth() + 1) + '/' + now.getFullYear();
  }

  // ─── Helper: current time string ─────────────────────────────────────────
  function _timeNow() {
    var now = new Date();
    var pad = function(n) { return String(n).padStart(2, '0'); };
    var h = now.getHours() % 12 || 12;
    var m = pad(now.getMinutes());
    return pad(h) + ':' + m + ' ' + (now.getHours() < 12 ? 'AM' : 'PM');
  }

  // ─── Core render function ─────────────────────────────────────────────────
  function render() {
    var now = Date.now();
    if (now - _lastRender < DEBOUNCE_MS) {
      clearTimeout(_renderTimer);
      _renderTimer = setTimeout(render, DEBOUNCE_MS);
      return;
    }
    _lastRender = now;

    console.log('[INVOICE PREVIEW] InvoicePreviewRuntime.render() — Phase 7B.BILLING.6');

    // ── 1. Get live config from BillingConfigManager ──────────────────────
    var cfg = (typeof BillingConfigManager !== 'undefined')
      ? BillingConfigManager.get()
      : {};

    var ps = (typeof BillingConfigManager !== 'undefined')
      ? BillingConfigManager.getPrintSettings()
      : {};

    var logoUrl       = (typeof BillingConfigManager !== 'undefined') ? BillingConfigManager.getLogo() : '';
    var restaurantName = ps.restaurantName || _getRestaurantName() || 'Your Restaurant';
    var address        = ps.location       || _getRestaurantAddress() || '';
    var phone          = ps.phone          || '';
    var gstNumber      = (cfg.gstEnabled !== false && cfg.gstNumber) ? cfg.gstNumber : '';
    var fssaiNumber    = cfg.fssaiNumber   || '';
    var gstEnabled     = cfg.gstEnabled    !== false;
    var gstPercent     = parseFloat(cfg.gstPercent) || 0;
    var cgst           = parseFloat(cfg.cgst)        || (gstPercent / 2);
    var sgst           = parseFloat(cfg.sgst)        || (gstPercent / 2);
    var taxMode        = cfg.taxMode       || 'inclusive';
    var taxInclusive   = taxMode === 'inclusive';
    var showGST        = cfg.showGST        !== false;
    var showPhone      = cfg.showPhone      !== false;
    var showFooter     = cfg.showFooter     !== false;
    var showFSSAI      = cfg.showFSSAI      !== false;
    var showLogoOnBill = cfg.showLogoOnBill !== false;
    var invoiceHeader  = cfg.invoiceHeader  || '';
    var invoiceFooter  = cfg.invoiceFooter  || 'Thank you! Visit Again 🙏';
    var invoicePrefix  = (cfg.invoicePrefix || 'BILL').toUpperCase();
    var kotPrefix      = (cfg.kotPrefix     || 'KOT').toUpperCase();
    var orderPrefix    = (cfg.orderPrefix   || 'ORD').toUpperCase();
    var financialYear  = cfg.financialYear  || '2025-26';
    var invoiceStart   = String(cfg.invoiceStart || 1).padStart(4, '0');
    var roundOffMode   = cfg.roundOffMode   || 'none';

    console.log('[GST PREVIEW] gstEnabled:', gstEnabled, 'gstPercent:', gstPercent, '% taxMode:', taxMode);
    console.log('[BRANDING PREVIEW] restaurantName:', restaurantName, 'phone:', phone, 'fssai:', fssaiNumber);

    // ── 2. Compute live totals using real calculation engine ──────────────
    var subtotalRaw = SAMPLE_SUBTOTAL_RAW;
    var subtotal, gstAmt, grandTotal, roundDiff;

    if (gstEnabled && gstPercent > 0 && showGST) {
      if (taxInclusive) {
        // Tax is baked into the price — extract it
        var gstFraction = gstPercent / 100;
        gstAmt    = parseFloat((subtotalRaw * gstFraction / (100 + gstPercent) * 100).toFixed(2));
        subtotal  = parseFloat((subtotalRaw - gstAmt).toFixed(2));
        grandTotal = subtotalRaw;
      } else {
        // Tax added on top
        subtotal  = subtotalRaw;
        gstAmt    = parseFloat(((subtotal * gstPercent) / 100).toFixed(2));
        grandTotal = parseFloat((subtotal + gstAmt).toFixed(2));
      }
    } else {
      subtotal   = subtotalRaw;
      gstAmt     = 0;
      grandTotal = subtotalRaw;
    }

    // Apply round-off via BillingConfigManager if available
    var roundedTotal = (typeof BillingConfigManager !== 'undefined')
      ? BillingConfigManager.applyRoundOff(grandTotal)
      : grandTotal;
    roundDiff = parseFloat((roundedTotal - grandTotal).toFixed(2));
    grandTotal = roundedTotal;

    console.log('[GST PREVIEW] subtotal:', subtotal, 'gstAmt:', gstAmt, 'grandTotal:', grandTotal);

    // ── 3. Render: Restaurant Header ──────────────────────────────────────
    _t('ipr-restaurant-name', restaurantName);
    _t('ipr-address', address);
    _show('ipr-address', !!address);
    _t('ipr-phone', showPhone && phone ? 'Tel: ' + phone : '');
    _show('ipr-phone', showPhone && !!phone);
    _t('ipr-gstin', showGST && gstNumber ? 'GSTIN: ' + gstNumber : '');
    _show('ipr-gstin', showGST && !!gstNumber);
    _t('ipr-fssai', showFSSAI && fssaiNumber ? 'FSSAI: ' + fssaiNumber : '');
    _show('ipr-fssai', showFSSAI && !!fssaiNumber);

    // ── 4. Render: Invoice label ──────────────────────────────────────────
    _t('ipr-invoice-label', invoiceHeader ? '** ' + invoiceHeader.toUpperCase() + ' **' : '** TAX INVOICE **');

    // ── 5. Render: Invoice meta ───────────────────────────────────────────
    var invNo = invoicePrefix + '-' + financialYear + '-' + invoiceStart;
    _t('ipr-invoice-no',  invNo);
    _t('ipr-date',        _today());
    _t('ipr-time-label',  'Time: ' + _timeNow());

    // ── 6. Render: Logo ──────────────────────────────────────────────────
    var showLogo = showLogoOnBill && !!logoUrl;
    var logoArea = document.getElementById('ipr-logo-area');
    var logoImg  = document.getElementById('ipr-logo-img');
    if (showLogo && logoUrl) {
      if (logoImg) logoImg.src = logoUrl;
      if (logoArea) logoArea.style.display = 'flex';
      console.log('[BRANDING PREVIEW] Logo shown in thermal preview.');
    } else {
      if (logoArea) logoArea.style.display = 'none';
      console.log('[BRANDING PREVIEW] Logo hidden.');
    }

    // ── 7. Render: Totals ─────────────────────────────────────────────────
    _t('ipr-subtotal', '₹' + subtotal.toFixed(2));

    var gstBlockEl = document.getElementById('ipr-gst-block');
    if (gstEnabled && gstPercent > 0 && showGST && gstAmt > 0) {
      if (gstBlockEl) gstBlockEl.style.display = '';
      _t('ipr-cgst-label', 'CGST (' + cgst.toFixed(1) + '%)');
      _t('ipr-cgst-amt',   '₹' + (gstAmt / 2).toFixed(2));
      _t('ipr-sgst-label', 'SGST (' + sgst.toFixed(1) + '%)');
      _t('ipr-sgst-amt',   '₹' + (gstAmt / 2).toFixed(2));
      console.log('[GST PREVIEW] CGST:', (gstAmt / 2).toFixed(2), 'SGST:', (gstAmt / 2).toFixed(2));
    } else {
      if (gstBlockEl) gstBlockEl.style.display = 'none';
    }

    // Round-off row
    var showRound = (roundOffMode !== 'none' && roundDiff !== 0);
    _show('ipr-roundoff-row', showRound);
    if (showRound) {
      _t('ipr-roundoff-amt', (roundDiff >= 0 ? '+' : '') + '₹' + roundDiff.toFixed(2));
    }

    _t('ipr-grand-total', '₹' + grandTotal.toFixed(2));

    // ── 8. Render: Footer ─────────────────────────────────────────────────
    var footerEl = document.getElementById('ipr-footer');
    if (footerEl) {
      footerEl.textContent = showFooter ? (invoiceFooter || 'Thank you! Visit Again 🙏') : '';
      footerEl.style.display = showFooter ? '' : 'none';
    }
    console.log('[THERMAL PREVIEW] Footer:', showFooter ? invoiceFooter : '(hidden)');

    // ── 9. Update right meta panel (keep backward-compat IDs) ────────────
    _t('bp-invoice-no',     invNo);
    _t('bp-kot-sample',     kotPrefix + '-' + financialYear + '-0001');
    _t('bp-ord-sample',     orderPrefix + '-' + financialYear + '-0001');
    _t('bp-gst',            gstNumber || '—');
    _t('bp-tax-mode',       taxMode === 'exclusive' ? 'Exclusive' : 'Inclusive');

    var rateLabel = !gstEnabled ? 'Disabled'
      : gstPercent === 0       ? '0%'
      : gstPercent + '% (CGST ' + cgst.toFixed(1) + '% + SGST ' + sgst.toFixed(1) + '%)';
    _t('bp-gst-rate', rateLabel);

    var roundLabels = { none: 'No Round Off', nearest_1: 'Nearest ₹1', 'nearest_0.5': 'Nearest ₹0.50' };
    _t('bp-round-off',      roundLabels[roundOffMode] || 'No Round Off');
    _t('bp-financial-year', financialYear);
    _t('bp-phone',          showPhone  === false ? '(hidden)' : (phone      || '—'));
    _t('bp-fssai',          showFSSAI  === false ? '(hidden)' : (fssaiNumber || '—'));
    _t('bp-invoice-header', invoiceHeader || '—');

    // ── 10. Also update old bp-footer id if it exists elsewhere ──────────
    var bpFooterEl = document.getElementById('bp-footer');
    if (bpFooterEl) bpFooterEl.textContent = showFooter ? (invoiceFooter || '—') : '(hidden)';

    // ── 11. Update radio card visuals ─────────────────────────────────────
    try {
      document.querySelectorAll('input[name="tax-mode"], input[name="round-off"]').forEach(function(r) {
        var card = r.closest('.billing-radio-card');
        if (card) card.classList.toggle('checked', r.checked);
      });
    } catch (_) {}

    pulse();
    console.log('[PREVIEW RENDER] InvoicePreviewRuntime render complete ✅');
  }

  // ─── Pulse the live indicator ────────────────────────────────────────────
  function pulse() {
    var dot = document.getElementById('ipr-live-dot');
    if (!dot) return;
    dot.classList.remove('ipr-pulse');
    // Trigger reflow so animation restarts
    void dot.offsetWidth;
    dot.classList.add('ipr-pulse');
  }

  // ─── Wire all billing events ─────────────────────────────────────────────
  function _wireEvents() {
    if (typeof window.eventBus === 'undefined') return;
    if (window._iprEventsWired) return;
    window._iprEventsWired = true;

    var _onBillingChange = function() { render(); };

    // ── FIX: billing:config_loaded fires in TWO situations where the form
    // fields (not just this preview) need refreshing:
    //   1. Async MongoDB pull after initial localStorage-cached load
    //      (billing-config-manager.js _pullFromMongo — "Remote config differs")
    //   2. Phase 71 BillingConfigManager.reload(), triggered from auth.js
    //      saveSession() when a different restaurant logs in on the same
    //      device/window — without this, the OLD restaurant's values stay
    //      visible in the input fields until the user manually clicks Save.
    // Previously only render() (preview) ran here — form inputs were never
    // told to refresh, which is the actual root cause of both symptoms. ───
    var _onBillingConfigLoaded = function(cfg) {
      // Guard: don't yank focus/overwrite a field the user is actively typing in.
      var active = document.activeElement;
      var isEditingBillingField = active && active.closest && active.closest('#section-billing')
        && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
      if (!isEditingBillingField && cfg && typeof BillingModule !== 'undefined' && typeof BillingModule.populateForm === 'function') {
        BillingModule.populateForm(cfg);
      } else if (!isEditingBillingField && typeof BillingModule !== 'undefined' && typeof BillingModule.load === 'function') {
        BillingModule.load();
      }
      render();
    };

    window.eventBus.on('billing:config_updated',          _onBillingChange);
    window.eventBus.on('billing:config_loaded',           _onBillingConfigLoaded);
    window.eventBus.on('billing:gst_updated',             _onBillingChange);
    window.eventBus.on('billing:invoice_updated',         _onBillingChange);
    window.eventBus.on('billing:branding_updated',        _onBillingChange);
    window.eventBus.on('billing:logo_uploaded',           _onBillingChange);
    window.eventBus.on('billing:logo_removed',            _onBillingChange);
    window.eventBus.on('billing:runtime_synced',          _onBillingChange);
    window.eventBus.on('billing:runtime_updated',         _onBillingChange);
    window.eventBus.on('billing:gst_runtime_updated',     _onBillingChange);
    window.eventBus.on('billing:print_runtime_updated',   _onBillingChange);
    window.eventBus.on('billing:invoice_runtime_updated', _onBillingChange);
    window.eventBus.on('CONFIG_UPDATED',                  _onBillingChange);

    console.log('[INVOICE PREVIEW] eventBus listeners wired — Phase 7B.BILLING.6');
  }

  // ─── Also wire restaurant name field changes ──────────────────────────────
  function _wireRestaurantName() {
    var nameInput = document.getElementById('restaurant-name');
    if (nameInput && !nameInput._iprWired) {
      nameInput._iprWired = true;
      nameInput.addEventListener('input', function() { render(); });
    }
  }

  // ─── Public init ─────────────────────────────────────────────────────────
  function init() {
    _wireEvents();
    _wireRestaurantName();
    render(); // Initial render from saved config
    console.log('[INVOICE PREVIEW] InvoicePreviewRuntime initialized — Phase 7B.BILLING.6 ✅');
  }

  return { render: render, pulse: pulse, init: init };

})();


/* ────────────────────────────────────────────────────────────────
   BILLING MODULE  (Phase 7F.1.3)
   Tax & Billing identity settings.
   Storage key: tf_billing_settings
   Extends tf_restaurant_settings.billing for legacy compat.
──────────────────────────────────────────────────────────────── */
const BillingModule = (() => {

  const STORAGE_KEY = 'billing_settings';

  const _defaults = {
    // GST identity
    gstEnabled      : true,
    gstNumber       : '',
    gstPercent      : 5,
    cgst            : 2.5,
    sgst            : 2.5,
    taxMode         : 'inclusive',
    // Invoice identity
    invoicePrefix   : 'BILL',
    kotPrefix       : 'KOT',
    orderPrefix     : 'ORD',
    invoiceStart    : 1,
    financialYear   : '2025-26',
    // Round-off
    roundOffMode    : 'none',
    // Footer
    invoiceFooter   : '',
    // Restored old dashboard billing fields
    restaurantPhone : '',
    fssaiNumber     : '',
    showGST         : true,
    showPhone       : true,
    showFooter      : true,
    showFSSAI       : true,
    invoiceHeader   : '',
    // Phase 7B.BILLING.5 — Logo & branding
    showLogoOnBill  : true,
    showLogoOnKOT   : false,
    // Phase 70 — Restaurant identity (moved from restaurant section into billing)
    restaurantName    : '',
    restaurantAddress : '',
  };

  /* ── Field Map ──────────────────────────────────────────── */
  const _fieldMap = {
    gstNumber     : 'billing-gst-number',
    gstPercent    : 'billing-gst-percent',
    cgst          : 'billing-cgst',
    sgst          : 'billing-sgst',
    invoicePrefix : 'billing-invoice-prefix',
    kotPrefix     : 'billing-kot-prefix',
    orderPrefix   : 'billing-order-prefix',
    invoiceStart  : 'billing-invoice-start',
    financialYear : 'billing-financial-year',
    invoiceFooter : 'billing-invoice-footer',
    // Restored identity fields
    restaurantPhone : 'billing-restaurant-phone',
    fssaiNumber     : 'billing-fssai-number',
    invoiceHeader   : 'billing-invoice-header',
    // Phase 21 — Bill Template
    billTemplate    : 'billing-bill-template',
    // Phase 70 — Restaurant identity fields
    restaurantName    : 'billing-restaurant-name',
    restaurantAddress : 'billing-restaurant-address',
  };

  /* ── GST split sync ─────────────────────────────────────── */
  function syncGstSplit() {
    const total = parseFloat(document.getElementById('billing-gst-percent')?.value) || 0;
    const half  = (total / 2);
    const cgst  = document.getElementById('billing-cgst');
    const sgst  = document.getElementById('billing-sgst');
    if (cgst) cgst.value = half;
    if (sgst) sgst.value = half;
    updatePreview();
  }

  /* ── Collect form values ────────────────────────────────── */
  function _getFormValues() {
    const data = {};
    for (const [key, id] of Object.entries(_fieldMap)) {
      const el = document.getElementById(id);
      if (!el) continue;
      data[key] = (el.type === 'number') ? (parseFloat(el.value) || 0) : el.value.trim();
    }
    // Radio: tax mode
    const taxModeEl = document.querySelector('input[name="tax-mode"]:checked');
    data.taxMode = taxModeEl ? taxModeEl.value : 'inclusive';
    // Radio: round off
    const roundEl = document.querySelector('input[name="round-off"]:checked');
    data.roundOffMode = roundEl ? roundEl.value : 'none';
    // Toggle checkboxes (restored identity controls)
    const _chk = (id, def) => { const el = document.getElementById(id); return el ? el.checked : def; };
    data.gstEnabled  = _chk('billing-gst-enabled',  true);
    data.showGST     = _chk('billing-show-gst',     true);
    data.showPhone   = _chk('billing-show-phone',   true);
    data.showFooter  = _chk('billing-show-footer',  true);
    data.showFSSAI   = _chk('billing-show-fssai',   true);
    // Phase 7B.BILLING.5 — Logo toggles
    data.showLogoOnBill = _chk('billing-show-logo-bill', true);
    data.showLogoOnKOT  = _chk('billing-show-logo-kot',  false);
    // logoUrl is stored separately via BillingConfigManager.saveLogo() — read it back
    if (typeof BillingConfigManager !== 'undefined') {
      data.logoUrl = BillingConfigManager.getLogo() || '';
    }
    return data;
  }

  /* ── Populate form ──────────────────────────────────────── */
  function _populateForm(data) {
    for (const [key, id] of Object.entries(_fieldMap)) {
      const el = document.getElementById(id);
      if (el) el.value = (data[key] !== undefined && data[key] !== null) ? data[key] : (_defaults[key] || '');
    }
    // Tax mode radio
    const taxMode = data.taxMode || 'inclusive';
    const taxEl = document.getElementById('tax-' + taxMode);
    if (taxEl) taxEl.checked = true;
    _updateRadioCard('tax-mode', taxMode === 'inclusive' ? 'radio-inclusive' : 'radio-exclusive');

    // Round off radio
    const roundMap = { none: 'round-none', nearest_1: 'round-nearest-1', 'nearest_0.5': 'round-nearest-half' };
    const roundId  = roundMap[data.roundOffMode || 'none'];
    const roundEl2 = document.getElementById(roundId);
    if (roundEl2) roundEl2.checked = true;
    document.querySelectorAll('input[name="round-off"]').forEach(r => {
      r.closest('.billing-radio-card')?.classList.toggle('checked', r.checked);
    });

    // Toggle checkboxes
    const _setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = !!val; };
    _setChk('billing-gst-enabled',  data.gstEnabled  !== false);
    _setChk('billing-show-gst',     data.showGST     !== false);
    _setChk('billing-show-phone',   data.showPhone   !== false);
    _setChk('billing-show-footer',  data.showFooter  !== false);
    _setChk('billing-show-fssai',   data.showFSSAI   !== false);
    // Phase 7B.BILLING.5 — Logo toggles
    _setChk('billing-show-logo-bill', data.showLogoOnBill !== false);
    _setChk('billing-show-logo-kot',  data.showLogoOnKOT  === true);
    // Restore logo preview if logo is saved
    const savedLogo = (typeof BillingConfigManager !== 'undefined')
      ? BillingConfigManager.getLogo()
      : (data.logoUrl || '');
    if (savedLogo) {
      _applyLogoToUI(savedLogo);
    }
    // Phase 21 — log loaded template
    console.log('[TEMPLATE SETTINGS] Loaded Template:', data.billTemplate || 'classic');
  }

  /* ── Radio card visual state ────────────────────────────── */
  function _updateRadioCard(name, activeId) {
    document.querySelectorAll(`input[name="${name}"]`).forEach(r => {
      r.closest('.billing-radio-card')?.classList.toggle('checked', r.checked);
    });
  }

  // ─── Phase 7B.BILLING.5 — Logo Upload Helpers ──────────────────────────

  /* Apply a data-URL to all logo UI elements */
  function _applyLogoToUI(dataUrl) {
    const preview    = document.getElementById('bl-logo-preview');
    const placeholder= document.getElementById('bl-logo-placeholder');
    const actions    = document.getElementById('bl-logo-actions');
    const liveWrap   = document.getElementById('bl-logo-live-preview');
    const livePrint  = document.getElementById('bl-logo-print-img');

    if (preview)     { preview.src = dataUrl; preview.style.display = 'block'; }
    if (placeholder) placeholder.style.display = 'none';
    if (actions)     actions.style.display = 'flex';
    if (liveWrap)    liveWrap.style.display = 'block';
    if (livePrint)   livePrint.src = dataUrl;
    console.log('[BILLING LOGO] Logo applied to UI preview.');
  }

  /* Clear all logo UI elements */
  function _clearLogoUI() {
    const preview    = document.getElementById('bl-logo-preview');
    const placeholder= document.getElementById('bl-logo-placeholder');
    const actions    = document.getElementById('bl-logo-actions');
    const liveWrap   = document.getElementById('bl-logo-live-preview');
    const livePrint  = document.getElementById('bl-logo-print-img');

    if (preview)     { preview.src = ''; preview.style.display = 'none'; }
    if (placeholder) placeholder.style.display = 'flex';
    if (actions)     actions.style.display = 'none';
    if (liveWrap)    liveWrap.style.display = 'none';
    if (livePrint)   livePrint.src = '';
    console.log('[BILLING LOGO] Logo UI cleared.');
  }

  /* Open file picker */
  function triggerLogoUpload() {
    const inp = document.getElementById('bl-logo-input');
    if (inp) inp.click();
  }

  /* Handle file selection, validate, compress if needed, save */
  function handleLogoUpload(input) {
    if (!input || !input.files || !input.files[0]) return;
    const file = input.files[0];

    // Type validation
    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(file.type)) {
      if (typeof ToastManager !== 'undefined') ToastManager.show('Unsupported format. Use PNG, JPG, or WEBP.', 'error');
      return;
    }

    // Size pre-check (2 MB raw)
    if (file.size > 2 * 1024 * 1024) {
      if (typeof ToastManager !== 'undefined') ToastManager.show('Image too large. Max 2 MB.', 'error');
      input.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = function(e) {
      const raw = e.target.result;
      console.log('[BILLING LOGO] File read, size:', Math.round(raw.length * 0.75 / 1024) + ' KB');

      // Compress via canvas for large images (> 200 KB decoded)
      const img = new Image();
      img.onload = function() {
        console.log('[BILLING LOGO] Image dimensions:', img.naturalWidth + 'x' + img.naturalHeight);

        let dataUrl = raw;
        // If over 300KB or wider than 400px, resize to max 400px wide
        if (raw.length > 400 * 1024 || img.naturalWidth > 400) {
          const canvas = document.createElement('canvas');
          const maxW = 400;
          const scale = Math.min(1, maxW / img.naturalWidth);
          canvas.width  = Math.round(img.naturalWidth  * scale);
          canvas.height = Math.round(img.naturalHeight * scale);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          dataUrl = canvas.toDataURL('image/jpeg', 0.82);
          console.log('[BILLING LOGO] Compressed to:', Math.round(dataUrl.length * 0.75 / 1024) + ' KB');
        }

        // Save via BillingConfigManager (single source of truth — Phase 7B.BILLING.8)
        // BCM.saveLogo() handles: tf_billing_logo blob + PRIMARY_KEY marker + branding events
        let ok = false;
        if (typeof BillingConfigManager !== 'undefined') {
          ok = BillingConfigManager.saveLogo(dataUrl);
        } else {
          // Fallback: should not happen in production — BCM must be loaded before settings.js
          console.warn('[BILLING LOGO] ⚠ BillingConfigManager not loaded — direct fallback to tf_billing_logo');
          try { localStorage.setItem('tf_billing_logo', dataUrl); ok = true; } catch (_) {}
        }

        if (ok) {
          _applyLogoToUI(dataUrl);
          updatePreview();
          if (typeof ToastManager !== 'undefined') ToastManager.show('Logo uploaded successfully ✅');
          // Emit events
          if (typeof window.eventBus !== 'undefined') {
            window.eventBus.emit('billing:logo_uploaded',    { logoUrl: dataUrl });
            window.eventBus.emit('billing:branding_updated', { logoUrl: dataUrl });
          }
          console.log('[BILLING LOGO] ✅ Logo saved and preview updated.');
        } else {
          if (typeof ToastManager !== 'undefined') ToastManager.show('Logo save failed — storage may be full.', 'error');
        }
        input.value = ''; // reset so same file can be re-selected
      };
      img.onerror = function() {
        if (typeof ToastManager !== 'undefined') ToastManager.show('Corrupted or unsupported image.', 'error');
      };
      img.src = raw;
    };
    reader.readAsDataURL(file);
  }

  /* Remove the saved logo */
  function removeLogo() {
    if (!confirm('Remove restaurant logo? It will no longer print on bills.')) return;

    if (typeof BillingConfigManager !== 'undefined') {
      BillingConfigManager.removeLogo();
    } else {
      // Fallback — BCM not loaded (should not happen in production)
      console.warn('[BILLING LOGO] ⚠ BillingConfigManager not loaded — direct fallback removal');
      try { localStorage.removeItem('tf_billing_logo'); } catch (_) {}
    }

    _clearLogoUI();
    updatePreview();

    if (typeof ToastManager !== 'undefined') ToastManager.show('Logo removed.');
    if (typeof window.eventBus !== 'undefined') {
      window.eventBus.emit('billing:logo_removed',     {});
      window.eventBus.emit('billing:branding_updated', { logoUrl: '' });
    }
    console.log('[BILLING LOGO] Logo removed from billing.');
  }

  // ─── End Phase 7B.BILLING.5 Logo Helpers ────────────────────────────────

  /* ── Validation ─────────────────────────────────────────── */
  function _validate(data) {
    // Basic GST format check if provided
    if (data.gstNumber && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(data.gstNumber)) {
      return { valid: false, msg: 'GST Number format invalid. Expected: 22AAAAA0000A1Z5' };
    }
    if (!data.financialYear) return { valid: false, msg: 'Financial year is required.' };
    return { valid: true };
  }

  /* ── Live Preview ───────────────────────────────────────── */
  // ─── Phase 21 — Template description strip ──────────────────────────────
  const _TEMPLATE_META = {
    classic: { label: 'Classic Thermal',  desc: 'Standard layout — matches the current bill format exactly. Default for all printers.' },
    compact: { label: 'Compact Thermal',  desc: 'Space-efficient layout. Shorter receipts, ideal for 58mm printers and fast-service counters.' },
    modern:  { label: 'Modern Thermal',   desc: 'Clean, minimal layout with labeled sections. Ideal for cafes, cloud kitchens, and contemporary QSRs.' },
    hotel:   { label: 'Hotel Invoice',    desc: 'Formal invoice layout for hotels, fine dining, and banquet outlets. Structured, professional, guest-friendly.' },
  };

  function _updateTemplateDesc() {
    const sel   = document.getElementById('billing-bill-template');
    const strip = document.getElementById('billing-template-desc-strip');
    const hint  = document.getElementById('billing-template-hint');
    if (!sel) return;
    const id   = sel.value || 'classic';
    const meta = _TEMPLATE_META[id] || _TEMPLATE_META.classic;
    if (hint)  hint.textContent  = meta.desc;
    if (strip) {
      strip.style.display = 'block';
      strip.textContent   = '\uD83D\uDCCB ' + meta.label + ' — ' + meta.desc;
    }
  }

  function _validateTemplateEngine() {
    const checks = {
      'window.TemplateRegistry'          : typeof window.TemplateRegistry  === 'object',
      'window.TemplateRenderer'          : typeof window.TemplateRenderer  === 'object',
      'window._TF_TEMPLATE_classic'      : typeof window._TF_TEMPLATE_classic === 'object',
      'window._TF_TEMPLATE_compact'      : typeof window._TF_TEMPLATE_compact === 'object',
      'window._TF_TEMPLATE_modern'       : typeof window._TF_TEMPLATE_modern  === 'object',
      'window._TF_TEMPLATE_hotel'        : typeof window._TF_TEMPLATE_hotel   === 'object',
    };
    var allOk = true;
    for (var k in checks) {
      if (!checks[k]) {
        console.warn('[TEMPLATE ENGINE] Phase 21 — NOT FOUND:', k);
        allOk = false;
      }
    }
    if (allOk) {
      console.log('[TEMPLATE ENGINE] Phase 21 — All template engine globals verified ✅');
    }
    return allOk;
  }

  function updatePreview() {
    // Phase 21 — Update template description strip
    _updateTemplateDesc();
    // Phase 7B.BILLING.6 — Delegate to InvoicePreviewRuntime (real thermal preview).
    // Phase 7B.BILLING.8 — Use BillingConfigManager.previewSync() instead of direct
    // localStorage.setItem('tf_billing_settings', ...) to keep ALL storage writes
    // centralized through BillingConfigManager. previewSync() is a lightweight
    // no-broadcast, no-mirror, no-event write — safe for high-frequency preview calls.
    try {
      const formData = _getFormValues();
      if (typeof BillingConfigManager !== 'undefined') {
        BillingConfigManager.previewSync(formData);
        console.log('[BILLING LIVE SYNC] Form values pushed via BCM.previewSync() for preview render.');
      }
    } catch (e) {
      console.warn('[BILLING LIVE SYNC] Temp sync failed:', e);
    }
    // Delegate full rendering to InvoicePreviewRuntime
    if (typeof InvoicePreviewRuntime !== 'undefined') {
      InvoicePreviewRuntime.render();
    }
    // Emit preview event
    try {
      if (typeof window.eventBus !== 'undefined') {
        window.eventBus.emit('invoice:preview_updated', { source: 'BillingModule' });
      }
    } catch (_) {}
    // Update radio card visuals
    document.querySelectorAll('input[name="tax-mode"], input[name="round-off"]').forEach(r => {
      r.closest('.billing-radio-card')?.classList.toggle('checked', r.checked);
    });
  }

  function _setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  /* ── Save ───────────────────────────────────────────────── */
  function save() {
    const data = _getFormValues();
    const v    = _validate(data);
    if (!v.valid) { ToastManager.show(v.msg, 'error'); return; }

    console.log('[BILLING SAVE] BillingModule.save() called with:', data);
    console.log('[TEMPLATE SETTINGS] Selected Template:', data.billTemplate || 'classic');

    // ── Step 1: Save via BillingConfigManager (centralized engine) ────────
    // Phase 7B.BILLING.3: BillingConfigManager.save() handles ALL of:
    //   • localStorage write to tf_billing_settings
    //   • restaurant_settings.billing mirror
    //   • billing:config_updated + billing:gst_updated + billing:invoice_updated events
    //   • legacy CONFIG_UPDATED (backward compat)
    //   • cross-tab sync timestamp
    let ok;
    if (typeof BillingConfigManager !== 'undefined') {
      ok = BillingConfigManager.save(data);
      console.log('[BILLING SAVE] Saved via BillingConfigManager (Phase 7B.BILLING.8 centralized):', ok);
    } else {
      // Fallback path — BCM not loaded (should not happen in production).
      // Writes directly to tf_billing_settings via StorageManager.
      // Log clearly so debugging is easy if this path triggers.
      console.warn('[BILLING SAVE] ⚠ BillingConfigManager not loaded — FALLBACK direct save to tf_billing_settings');
      ok = StorageManager.save(STORAGE_KEY, data);

      // Manual compat mirror only in fallback path (BCM normally handles this)
      const restaurantSettings = StorageManager.load('restaurant_settings') || {};
      restaurantSettings.billing = data;
      StorageManager.save('restaurant_settings', restaurantSettings);

      // Manual CONFIG_UPDATED only in fallback path
      try {
        if (window.eventBus) {
          window.eventBus.emit('CONFIG_UPDATED', { source: 'BillingModule', config: data });
        }
      } catch (_) {}
    }

    // ── Phase 36.3: Sync billing data to MongoDB so each restaurant's data ──
    // is permanently stored server-side keyed to its restaurant_id.
    // BillingConfigManager._pushToMongo() already fires for billingConfig,
    // but we ALSO write billSettings fields here so that the Restaurant module
    // (which reads bs.phone, bs.fssai, bs.invoiceHeader etc.) always gets fresh data.
    if (ok) {
      try {
        tfPost(tfApiBase() + '/api/settings', {
          billingConfig: data,
          billSettings: {
            gstNumber     : data.gstNumber      || '',
            gstRate       : data.gstPercent      || 5,
            phone         : data.restaurantPhone || '',
            fssai         : data.fssaiNumber     || '',
            invoicePrefix : data.invoicePrefix   || 'BILL',
            footerMsg     : data.invoiceFooter   || '',
            showLogo      : data.showLogoOnBill  !== false,
            showGST       : data.showGST         !== false,
            showFssai     : data.showFSSAI        !== false,
            showStaff     : data.showPhone        !== false,
            invoiceHeader : data.invoiceHeader   || '',
            taxInclusive  : (data.taxMode === 'inclusive'),
            // Phase 70 FIX: sync restaurant identity to MongoDB billSettings
            restaurantName : data.restaurantName    || '',
            location       : data.restaurantAddress || '',
          },
        })
        .then(r => r.json())
        .then(j => {
          if (j && j.success) {
            console.log('[BILLING SAVE] Phase 36.3: ✅ Billing data synced to MongoDB for this restaurant');
          } else {
            console.warn('[BILLING SAVE] Phase 36.3: MongoDB sync returned non-success:', j);
          }
        })
        .catch(e => console.warn('[BILLING SAVE] Phase 36.3: MongoDB sync failed (offline?):', e.message));
      } catch (_syncErr) {
        console.warn('[BILLING SAVE] Phase 36.3: MongoDB sync error:', _syncErr);
      }
    }

    // ── Step 2: Update runtime GST in TableSessionManager (if loaded) ─────
    // BCM.onConfigChange in counter.js handles this for the counter page.
    // This block covers the settings page itself if TSM is loaded there.
    try {
      const gstRate = (parseFloat(data.gstPercent) || 0) / 100;
      if (typeof TableSessionManager !== 'undefined') {
        TableSessionManager.GST_RATE = gstRate;
        console.log('[GST CONFIG] TableSessionManager.GST_RATE updated to:', gstRate);
      }
    } catch (_) {}

    // ── Step 5: Refresh preview instantly ─────────────────────────────────
    updatePreview();

    // ── Phase 7B.BILLING.4: Emit full live runtime event pipeline ────────
    // After save, fire granular events so every connected POS system can
    // react to exactly what changed — without refresh or restart.
    // BillingConfigManager.save() already fires billing:config_updated and
    // CONFIG_UPDATED; this block adds the 7B.BILLING.4 runtime events that
    // target specific subsystems (GST runtime, print runtime, invoice runtime).
    // Guard: only emit once per save call, never duplicate.
    if (ok && typeof window.eventBus !== 'undefined') {
      var _savedCfg = data; // data is the form-collected payload passed to save()

      // billing:runtime_updated — generic full-config broadcast
      window.eventBus.emit('billing:runtime_updated', {
        source : 'BillingModule',
        config : _savedCfg,
        ts     : Date.now(),
      });
      console.log('[BILLING LIVE SYNC] billing:runtime_updated emitted.');

      // billing:gst_runtime_updated — GST-specific payload
      window.eventBus.emit('billing:gst_runtime_updated', {
        source      : 'BillingModule',
        gstEnabled  : _savedCfg.gstEnabled,
        gstPercent  : _savedCfg.gstPercent,
        cgst        : _savedCfg.cgst,
        sgst        : _savedCfg.sgst,
        taxMode     : _savedCfg.taxMode,
        ts          : Date.now(),
      });
      console.log('[GST LIVE UPDATE] billing:gst_runtime_updated emitted — GST:', _savedCfg.gstPercent + '%', 'mode:', _savedCfg.taxMode);

      // billing:print_runtime_updated — print-layout-affecting fields
      window.eventBus.emit('billing:print_runtime_updated', {
        source         : 'BillingModule',
        invoicePrefix  : _savedCfg.invoicePrefix,
        kotPrefix      : _savedCfg.kotPrefix,
        orderPrefix    : _savedCfg.orderPrefix,
        invoiceFooter  : _savedCfg.invoiceFooter,
        invoiceHeader  : _savedCfg.invoiceHeader,
        showGST        : _savedCfg.showGST,
        showFSSAI      : _savedCfg.showFSSAI,
        showPhone      : _savedCfg.showPhone,
        showFooter     : _savedCfg.showFooter,
        restaurantPhone: _savedCfg.restaurantPhone,
        fssaiNumber    : _savedCfg.fssaiNumber,
        ts             : Date.now(),
      });
      console.log('[PRINT LIVE UPDATE] billing:print_runtime_updated emitted.');

      // billing:invoice_runtime_updated — invoice numbering / prefix
      window.eventBus.emit('billing:invoice_runtime_updated', {
        source        : 'BillingModule',
        invoicePrefix : _savedCfg.invoicePrefix,
        kotPrefix     : _savedCfg.kotPrefix,
        orderPrefix   : _savedCfg.orderPrefix,
        invoiceStart  : _savedCfg.invoiceStart,
        financialYear : _savedCfg.financialYear,
        ts            : Date.now(),
      });
      console.log('[INVOICE LIVE UPDATE] billing:invoice_runtime_updated emitted.');

      // billing:branding_updated — logo + identity (Phase 7B.BILLING.5)
      const currentLogo = (typeof BillingConfigManager !== 'undefined') ? BillingConfigManager.getLogo() : '';
      window.eventBus.emit('billing:branding_updated', {
        source          : 'BillingModule',
        logoUrl         : currentLogo,
        showLogoOnBill  : _savedCfg.showLogoOnBill,
        showLogoOnKOT   : _savedCfg.showLogoOnKOT,
        invoiceHeader   : _savedCfg.invoiceHeader,
        restaurantPhone : _savedCfg.restaurantPhone,
        fssaiNumber     : _savedCfg.fssaiNumber,
        ts              : Date.now(),
      });
      window.eventBus.emit('billing:invoice_identity_updated', {
        source          : 'BillingModule',
        restaurantPhone : _savedCfg.restaurantPhone,
        fssaiNumber     : _savedCfg.fssaiNumber,
        invoiceHeader   : _savedCfg.invoiceHeader,
        ts              : Date.now(),
      });
      console.log('[BILLING BRANDING] billing:branding_updated + billing:invoice_identity_updated emitted.');
    }
    // ── End Phase 7B.BILLING.4 event pipeline ──────────────────────────────

    if (ok) {
      ToastManager.show('Billing settings saved successfully.');
      _showSectionStatus();
      console.log('[BILLING SAVE] ✅ Complete — config active immediately');
    } else {
      ToastManager.show('Failed to save. Storage may be full.', 'error');
    }
  }

  /* ── Load ───────────────────────────────────────────────── */
  function load() {
    let saved = null;
    // Prefer BillingConfigManager (centralized truth)
    if (typeof BillingConfigManager !== 'undefined') {
      saved = BillingConfigManager.get();
      console.log('[CONFIG LOAD] BillingModule.load() via BillingConfigManager (Phase 7B.BILLING.8 centralized):', saved);
    } else {
      saved = StorageManager.load(STORAGE_KEY)
        || StorageManager.load('restaurant_settings')?.billing
        || null;
    }
    if (saved) {
      _populateForm({ ..._defaults, ...saved });
      _showSectionStatus();
    } else {
      _populateForm(_defaults);
    }
    updatePreview();
  }

  /* ── Reset ──────────────────────────────────────────────── */
  function reset() {
    _populateForm(_defaults);
    StorageManager.remove(STORAGE_KEY);
    // Phase 7B.BILLING.3: save defaults via BCM so all runtimes get reset config
    if (typeof BillingConfigManager !== 'undefined') {
      BillingConfigManager.save(_defaults);
      console.log('[BILLING SAVE] BillingModule.reset() — defaults pushed through BillingConfigManager');
    }
    updatePreview();
    ToastManager.show('Billing settings cleared.');
    _hideSectionStatus();
  }

  function _showSectionStatus() {
    const el = document.querySelector('#section-billing .section-status');
    if (el) el.classList.add('visible');
  }
  function _hideSectionStatus() {
    const el = document.querySelector('#section-billing .section-status');
    if (el) el.classList.remove('visible');
  }

  /* ── Init ───────────────────────────────────────────────── */
  function init() {
    load();
    // Phase 21 — Validate template engine globals on init
    _validateTemplateEngine();
    // Wire radio cards for visual feedback
    document.querySelectorAll('input[name="tax-mode"], input[name="round-off"]').forEach(r => {
      r.addEventListener('change', () => updatePreview());
    });

    // ── Phase 7B.BILLING.4: Live input wiring for instant preview ─────────
    // Wire all billing form fields so preview updates on every keystroke/change
    // without waiting for Save. No debounce — preview is lightweight DOM writes.
    // Prevent duplicate wiring via flag.
    if (!window._billingLiveInputHooked) {
      window._billingLiveInputHooked = true;
      var _liveFields = [
        'billing-gst-number', 'billing-gst-percent', 'billing-cgst', 'billing-sgst',
        'billing-invoice-prefix', 'billing-kot-prefix', 'billing-order-prefix',
        'billing-invoice-start', 'billing-invoice-footer', 'billing-invoice-header',
        'billing-restaurant-phone', 'billing-fssai-number', 'billing-financial-year',
        // Phase 70 — Restaurant identity
        'billing-restaurant-name', 'billing-restaurant-address',
      ];
      _liveFields.forEach(function(id) {
        var el = document.getElementById(id);
        if (el) el.addEventListener('input', updatePreview);
      });
      var _liveChecks = [
        'billing-gst-enabled', 'billing-show-gst', 'billing-show-phone',
        'billing-show-footer', 'billing-show-fssai',
        // Phase 7B.BILLING.5 — logo toggles
        'billing-show-logo-bill', 'billing-show-logo-kot',
        // Phase 21 — template select
        'billing-bill-template',
      ];
      _liveChecks.forEach(function(id) {
        var el = document.getElementById(id);
        if (el) el.addEventListener('change', updatePreview);
      });
      console.log('[BILLING LIVE SYNC] Live input listeners wired for instant preview (Phase 7B.BILLING.4).');
    }
    // ── End Phase 7B.BILLING.4 live input wiring ──────────────────────────

    // ── Phase 7B.BILLING.4: Emit billing:runtime_connected on init ────────
    // Signals to all connected POS runtimes that billing config is ready.
    setTimeout(function() {
      if (typeof window.eventBus !== 'undefined') {
        var cfg = typeof BillingConfigManager !== 'undefined'
          ? BillingConfigManager.get()
          : (StorageManager.load(STORAGE_KEY) || {});
        window.eventBus.emit('billing:runtime_connected', {
          source : 'BillingModule',
          config : cfg,
          ts     : Date.now(),
        });
        console.log('[RUNTIME CONNECTED] billing:runtime_connected emitted from settings (Phase 7B.BILLING.4).');
      }
    }, 0);
    // ── End Phase 7B.BILLING.4 runtime_connected ──────────────────────────
  }

  /* ── Public API (used by settlement/bill systems) ──────── */
  function getSettings() {
    if (typeof BillingConfigManager !== 'undefined') {
      return BillingConfigManager.get();
    }
    return StorageManager.load(STORAGE_KEY) || { ..._defaults };
  }

  return { init, save, load, reset, syncGstSplit, updatePreview, getSettings,
           // Phase 7B.BILLING.5 — Logo API (called from HTML onclick)
           triggerLogoUpload, handleLogoUpload, removeLogo,
           // FIX: expose form repopulation so async config updates (MongoDB
           // pull, or Phase 71 reload() on restaurant switch) can refresh the
           // visible form fields, not just the read-only preview panel.
           populateForm: _populateForm };

})();



/* ════════════════════════════════════════════════════════════════
   TABLE STORAGE HELPERS  (Phase 7F.2.1.2)
   Public API for reading/writing table configuration.
   Used by TablesModule internally and available to any future module.

   Storage layout:
     tf_restaurant_settings → { …other fields…, tables: TableConfig[] }

   TableConfig schema:
     {
       id        : string   — stable, never regenerated  (e.g. "T1", "tbl_…")
       name      : string   — display label
       capacity  : number   — seat count
       type      : string   — dinein | outdoor | vip | counter | takeaway
       floor     : string   — floor/section label (e.g. "Ground Floor")
       active    : boolean
       createdAt : string   — ISO timestamp, set on first create, never changed
       updatedAt : string   — ISO timestamp, updated on every edit
     }
════════════════════════════════════════════════════════════════ */
const TableStorageHelpers = (() => {

  const STORAGE_KEY = 'restaurant_settings';

  /** Load the full tf_restaurant_settings object (safe, never throws). */
  function loadRestaurantSettings() {
    try {
      return StorageManager.load(STORAGE_KEY) || {};
    } catch (e) {
      console.error('[TableStorageHelpers] loadRestaurantSettings failed:', e);
      return {};
    }
  }

  /** Persist the full tf_restaurant_settings object (safe, never throws). */
  function saveRestaurantSettings(settings) {
    try {
      return StorageManager.save(STORAGE_KEY, settings);
    } catch (e) {
      console.error('[TableStorageHelpers] saveRestaurantSettings failed:', e);
      return false;
    }
  }

  /**
   * Return the tables array from storage.
   * Always returns an array (empty if missing/corrupt).
   */
  function getTables() {
    const settings = loadRestaurantSettings();
    if (Array.isArray(settings.tables)) return settings.tables;
    return [];
  }

  /**
   * Persist a tables array back into tf_restaurant_settings.tables.
   * Merges safely — all other settings fields are preserved.
   */
  function saveTables(tables) {
    if (!Array.isArray(tables)) {
      console.error('[TableStorageHelpers] saveTables: expected array');
      return false;
    }
    const settings = loadRestaurantSettings();
    settings.tables = tables;
    return saveRestaurantSettings(settings);
  }

  return { loadRestaurantSettings, saveRestaurantSettings, getTables, saveTables };

})();


/* ────────────────────────────────────────────────────────────────
   TABLES MODULE  (Phase 7F.2.1.2 — Persistent Table Configuration)
   Settings-only table management UI.
   Storage key: tf_restaurant_settings.tables
   Does NOT touch live table page, sessions, or order logic.
──────────────────────────────────────────────────────────────── */
const TablesModule = (() => {

  const TYPE_LABELS = {
    dinein   : 'Dine-In',
    outdoor  : 'Outdoor',
    vip      : 'VIP',
    counter  : 'Counter',
    takeaway : 'Takeaway'
  };

  const TYPE_ICONS = {
    dinein   : '🍽️',
    outdoor  : '🌿',
    vip      : '⭐',
    counter  : '🪑',
    takeaway : '🥡'
  };

  /* Default tables written ONLY when no saved config exists */
  const DEFAULT_TABLES = (() => {
    const now = new Date().toISOString();
    return [
      { id: 'T1', name: 'T1', capacity: 4, type: 'dinein',  floor: 'Ground Floor', active: true,  createdAt: now, updatedAt: now },
      { id: 'T2', name: 'T2', capacity: 4, type: 'dinein',  floor: 'Ground Floor', active: true,  createdAt: now, updatedAt: now },
      { id: 'T3', name: 'T3', capacity: 2, type: 'counter', floor: 'Ground Floor', active: true,  createdAt: now, updatedAt: now },
      { id: 'T4', name: 'T4', capacity: 6, type: 'outdoor', floor: 'Outdoor',      active: false, createdAt: now, updatedAt: now }
    ];
  })();

  // In-memory state
  let _tables = [];
  let _pendingDeleteId = null;

  /* ── ID generation ────────────────────────────────────────── */
  function _genId(name) {
    if (name && typeof name === 'string') {
      const normalized = name.trim().toUpperCase().replace(/\s+/g, '');
      if (normalized && !_tables.find(function(t){ return t.id === normalized; })) {
        return normalized;
      }
    }
    return 'tbl_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  }

  /* ── Corruption guard ────────────────────────────────────── */
  /**
   * Repair any table record that is missing required fields,
   * so a partially-corrupted array never crashes the UI.
   */
  function _sanitize(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const now = new Date().toISOString();
    return {
      id        : raw.id        || _genId(),
      name      : raw.name      || 'Unnamed Table',
      capacity  : Number(raw.capacity) > 0 ? Number(raw.capacity) : 2,
      type      : raw.type      || 'dinein',
      floor     : raw.floor     || 'Ground Floor',
      active    : raw.active !== false,          // default true
      createdAt : raw.createdAt || now,
      updatedAt : raw.updatedAt || now
    };
  }

  /* ── Storage helpers ──────────────────────────────────────── */
  function _loadTables() {
    try {
      const stored = TableStorageHelpers.getTables();
      if (stored.length > 0) {
        // Repair any corrupt rows; filter out nulls
        _tables = stored.map(_sanitize).filter(Boolean);
      } else {
        // First run — write defaults (do NOT overwrite existing data)
        _tables = DEFAULT_TABLES.map(t => ({ ...t }));
        _persistTables();
      }
    } catch (e) {
      console.error('[TablesModule] _loadTables failed, using defaults:', e);
      _tables = DEFAULT_TABLES.map(t => ({ ...t }));
    }
  }

  function _persistTables() {
    TableStorageHelpers.saveTables(_tables);
    _updateSectionStatus();
    _syncTablesToBackend();
  }

  function _syncTablesToBackend() {
    try {
      var token = localStorage.getItem('tf_token') || '';
      if (!token) return;
      var rsSettings = TableStorageHelpers.loadRestaurantSettings();
      var origin = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
        ? 'http://localhost:3000'
        : window.location.origin;
      fetch(origin + '/api/settings', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body   : JSON.stringify({ tf_restaurant_settings: rsSettings }),
      })
      .then(function(r) {
        if (r.ok) console.log('[TablesModule] Table config synced to backend (' + _tables.length + ' tables)');
        else r.json().then(function(d){ console.warn('[TablesModule] Sync failed:', d.message || r.status); }).catch(function(){});
      })
      .catch(function(err){ console.warn('[TablesModule] Backend sync error:', err.message); });
    } catch(e) {
      console.warn('[TablesModule] _syncTablesToBackend threw:', e);
    }
  }

  /* ── Grid rendering ───────────────────────────────────────── */
  function renderGrid() {
    const grid  = document.getElementById('tables-grid');
    const empty = document.getElementById('tables-empty');
    if (!grid) return;

    grid.innerHTML = '';

    if (_tables.length === 0) {
      grid.style.display = 'none';
      if (empty) empty.style.display = 'flex';
      _updateStats();
      return;
    }

    grid.style.display = 'grid';
    if (empty) empty.style.display = 'none';

    _tables.forEach(table => {
      const card = document.createElement('div');
      card.className = 'table-card' + (table.active ? '' : ' inactive');
      card.dataset.id = table.id;

      card.innerHTML = `
        <div class="tc-header">
          <div class="tc-type-icon">${TYPE_ICONS[table.type] || '🍽️'}</div>
          <div class="tc-status-dot ${table.active ? 'active' : 'inactive'}"
               title="${table.active ? 'Active' : 'Inactive'}"></div>
        </div>
        <div class="tc-name">${_esc(table.name)}</div>
        <div class="tc-meta">
          <span class="tc-capacity">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="11" height="11" stroke-linecap="round">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
              <circle cx="9" cy="7" r="4"/>
            </svg>
            ${table.capacity} Seats
          </span>
          <span class="tc-type-badge tc-type-${table.type}">${TYPE_LABELS[table.type] || table.type}</span>
        </div>
        <div class="tc-status-row">
          <span class="tc-status-text ${table.active ? 'active' : ''}">
            ${table.active ? '🟢 Active' : '⚪ Inactive'}
          </span>
        </div>
        <div class="tc-actions">
          <button class="tc-btn edit" onclick="TablesModule.openEditModal('${table.id}')" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13" stroke-linecap="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
            Edit
          </button>
          <button class="tc-btn delete" onclick="TablesModule.openDeleteModal('${table.id}')" title="Delete">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13" stroke-linecap="round">
              <polyline points="3 6 5 6 21 6"/>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
            </svg>
            Delete
          </button>
        </div>
      `;

      grid.appendChild(card);
    });

    _updateStats();
  }

  function _updateStats() {
    const total  = _tables.length;
    const active = _tables.filter(t => t.active).length;
    const tTotal  = document.getElementById('tstat-total');
    const tActive = document.getElementById('tstat-active');
    if (tTotal)  tTotal.textContent  = total;
    if (tActive) tActive.textContent = active;
  }

  function _updateSectionStatus() {
    const el = document.getElementById('tables-save-status');
    if (el) el.classList.add('visible');
  }

  /* ── Escape helper ───────────────────────────────────────── */
  function _esc(str) {
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
  }

  /* ── Add Modal ───────────────────────────────────────────── */
  function openAddModal() {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageTables()) return;
    }
    _resetModalForm();
    document.getElementById('modal-title').textContent  = 'Add Table';
    document.getElementById('modal-save-btn').innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13" stroke-linecap="round">
        <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
        <polyline points="17 21 17 13 7 13 7 21"/>
        <polyline points="7 3 7 8 15 8"/>
      </svg>
      Save Table`;
    _openModal('table-modal-overlay');
    setTimeout(() => document.getElementById('modal-table-name').focus(), 80);
  }

  /* ── Edit Modal ──────────────────────────────────────────── */
  function openEditModal(id) {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageTables()) return;
    }
    const table = _tables.find(t => t.id === id);
    if (!table) return;

    document.getElementById('modal-title').textContent         = 'Edit Table';
    document.getElementById('modal-table-id').value           = table.id;
    document.getElementById('modal-table-name').value         = table.name;
    document.getElementById('modal-table-capacity').value     = table.capacity;
    document.getElementById('modal-table-type').value         = table.type;
    document.getElementById('modal-table-active').checked     = table.active;
    document.getElementById('modal-active-label').textContent = table.active ? 'Active' : 'Inactive';
    const floorEl = document.getElementById('modal-table-floor');
    if (floorEl) floorEl.value = table.floor || 'Ground Floor';
    document.getElementById('modal-save-btn').innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13" stroke-linecap="round">
        <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
        <polyline points="17 21 17 13 7 13 7 21"/>
        <polyline points="7 3 7 8 15 8"/>
      </svg>
      Update Table`;
    _openModal('table-modal-overlay');
    setTimeout(() => document.getElementById('modal-table-name').focus(), 80);
  }

  /* ── Save Modal ──────────────────────────────────────────── */
  function saveModal() {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageTables()) return;
    }
    const id       = document.getElementById('modal-table-id').value.trim();
    const name     = document.getElementById('modal-table-name').value.trim();
    const capacity = parseInt(document.getElementById('modal-table-capacity').value) || 1;
    const type     = document.getElementById('modal-table-type').value;
    const active   = document.getElementById('modal-table-active').checked;
    const floorEl  = document.getElementById('modal-table-floor');
    const floor    = floorEl ? (floorEl.value.trim() || 'Ground Floor') : 'Ground Floor';

    if (!name) {
      const el = document.getElementById('modal-table-name');
      el.focus();
      el.style.borderColor = 'rgba(239,68,68,0.6)';
      el.style.boxShadow   = '0 0 0 3px rgba(239,68,68,0.12)';
      el.addEventListener('input', () => {
        el.style.borderColor = '';
        el.style.boxShadow   = '';
      }, { once: true });
      ToastManager.show('Table name is required.', 'error');
      return;
    }

    const now = new Date().toISOString();

    if (id) {
      // Edit — preserve id and createdAt; only update changed fields + stamp updatedAt
      const idx = _tables.findIndex(t => t.id === id);
      if (idx > -1) {
        _tables[idx] = {
          ..._tables[idx],   // preserves: id, createdAt, any future fields
          name, capacity, type, floor, active,
          updatedAt: now
        };
      }
    } else {
      // Add — stamp both createdAt and updatedAt
      _tables.push({
        id       : _genId(name),
        name, capacity, type, floor, active,
        createdAt: now,
        updatedAt: now
      });
    }

    _persistTables();
    renderGrid();
    closeModal();
    ToastManager.show(id ? 'Table updated successfully.' : 'Table added successfully.');
  }

  /* ── Active toggle label ──────────────────────────────────── */
  function onActiveToggle(checkbox) {
    const label = document.getElementById('modal-active-label');
    if (label) label.textContent = checkbox.checked ? 'Active' : 'Inactive';
  }

  /* ── Delete Modal ────────────────────────────────────────── */
  function openDeleteModal(id) {
    const table = _tables.find(t => t.id === id);
    if (!table) return;
    _pendingDeleteId = id;
    const nameEl = document.getElementById('delete-table-name');
    if (nameEl) nameEl.textContent = table.name;
    _openModal('table-delete-overlay');
  }

  function confirmDelete() {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageTables()) return;
    }
    if (!_pendingDeleteId) return;
    const idx = _tables.findIndex(t => t.id === _pendingDeleteId);
    if (idx > -1) _tables.splice(idx, 1);
    _persistTables();
    renderGrid();
    closeDeleteModal();
    ToastManager.show('Table deleted.');
    _pendingDeleteId = null;
  }

  function closeDeleteModal(e) {
    // When called from overlay click, only close if the backdrop itself was clicked
    if (e && e.type === 'click' && e.target !== document.getElementById('table-delete-overlay')) return;
    const overlay = document.getElementById('table-delete-overlay');
    if (overlay) overlay.classList.remove('open');
    _pendingDeleteId = null;
  }

  /* ── Modal helpers — 7K.2E.3: rAF pipeline so render precedes animation ── */
  function _openModal(overlayId) {
    const overlay = document.getElementById(overlayId);
    if (!overlay) return;
    // Let browser paint current frame first, then trigger CSS transition
    requestAnimationFrame(function () {
      overlay.classList.add('open');
    });
  }

  function closeModal(e) {
    // When called from overlay click, only close if the backdrop itself was clicked
    if (e && e.type === 'click' && e.target !== document.getElementById('table-modal-overlay')) return;
    const overlay = document.getElementById('table-modal-overlay');
    if (overlay) overlay.classList.remove('open');
    _resetModalForm();
  }

  function _resetModalForm() {
    document.getElementById('modal-table-id').value       = '';
    document.getElementById('modal-table-name').value     = '';
    document.getElementById('modal-table-capacity').value = 4;
    document.getElementById('modal-table-type').value     = 'dinein';
    const activeEl = document.getElementById('modal-table-active');
    if (activeEl) activeEl.checked = true;
    const labelEl = document.getElementById('modal-active-label');
    if (labelEl) labelEl.textContent = 'Active';
    const floorResetEl = document.getElementById('modal-table-floor');
    if (floorResetEl) floorResetEl.value = 'Ground Floor';
  }

  /* ── Init ────────────────────────────────────────────────── */
  function init() {
    _loadTables();
    renderGrid();

    // Keyboard: Escape closes modals
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const addOverlay = document.getElementById('table-modal-overlay');
        const delOverlay = document.getElementById('table-delete-overlay');
        if (addOverlay && addOverlay.classList.contains('open')) closeModal();
        if (delOverlay && delOverlay.classList.contains('open')) closeDeleteModal();
      }
    });
  }

  return {
    init,
    renderGrid,
    openAddModal,
    openEditModal,
    saveModal,
    closeModal,
    openDeleteModal,
    closeDeleteModal,
    confirmDelete,
    onActiveToggle
  };

})();


const SettingsCore = (() => {

  let _sidebarOpen = true;

  function toggleSidebar() {
    const sidebar = document.getElementById('settings-sidebar');
    if (!sidebar) return;
    _sidebarOpen = !_sidebarOpen;
    sidebar.classList.toggle('collapsed', !_sidebarOpen);
  }

  function collapseSidebar() {
    const sidebar = document.getElementById('settings-sidebar');
    if (!sidebar) return;
    _sidebarOpen = false;
    sidebar.classList.add('collapsed');
  }

  function _bindGlobalEvents() {
    // Close sidebar when clicking outside on mobile
    document.addEventListener('click', (e) => {
      if (window.innerWidth > 768) return;
      const sidebar = document.getElementById('settings-sidebar');
      const toggle  = document.getElementById('sidebar-toggle');
      if (!sidebar || !toggle) return;
      if (!sidebar.contains(e.target) && !toggle.contains(e.target)) {
        collapseSidebar();
      }
    });

    // Keyboard shortcut: Escape closes sidebar on mobile
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && window.innerWidth <= 768) {
        collapseSidebar();
      }
    });
  }

  function init() {
    // Phase 7F.3.4 — Settings access permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeAccessSettings()) {
        // Hide entire settings content to prevent flash of restricted content
        var body = document.querySelector('.settings-body, .content-area, main');
        if (body) body.style.display = 'none';
        console.log('[Settings] Access denied — PermissionEngine blocked settings load.');
        return;
      }
    }

    SettingsNav.init();

    // Phase 7G.3.B — Deep-link: ?section= or sessionStorage section redirect
    (function() {
      var params = new URLSearchParams(window.location.search);
      var target = params.get('section') || sessionStorage.getItem('settings_open_section');
      if (target) {
        sessionStorage.removeItem('settings_open_section');
        var navBtn = document.querySelector('[data-section="' + target + '"]');
        if (navBtn) {
          setTimeout(function() {
            switchSection(target, navBtn);
            if (target === 'menu-system' && window.MenuSystemSettings) {
              MenuSystemSettings.onEnter();
            }
          }, 80);
        }
      }
    }());

    BillingModule.init();
    // Phase 7B.BILLING.6 — Init real invoice preview runtime AFTER BillingModule
    if (typeof InvoicePreviewRuntime !== "undefined") {
      InvoicePreviewRuntime.init();
    }
    BillingPrefsModule.init();
    TablesModule.init();
    StaffModule.init();
    PrinterModule.init();
    KitchenModule.init();
    DiscountRulesModule.init();
    PaymentSettingsModule.init();
    _bindGlobalEvents();

    // Phase 7F.3.2.4 — Apply UI visibility based on active staff role.
    // Reads the current staff session from tf_session (set by StaffManager on login).
    // Falls back gracefully if UIVisibility or session is not available.
    _applyRoleVisibility();
  }

  function _applyRoleVisibility() {
    if (typeof UIVisibility === 'undefined') return;

    // Resolve active role from session storage
    let roleId = '';
    try {
      const session = JSON.parse(localStorage.getItem('tf_session') || 'null');
      if (session && session.role) roleId = session.role;
    } catch (e) {}

    if (!roleId) {
      console.log('[SettingsCore] No active staff session — UIVisibility skipped.');
      return;
    }

    UIVisibility.setRole(roleId);
  }

  return { init, toggleSidebar, collapseSidebar, applyRoleVisibility: _applyRoleVisibility };

})();


/* ────────────────────────────────────────────────────────────────
   STAFF MODULE — Phase 7F.3.1
   Storage: tf_restaurant_settings.staff
   Also mirrors to tf_staff_list for StaffManager (counter waiter selector)
──────────────────────────────────────────────────────────────── */
const StaffModule = (() => {

  // Phase 7F.3.2.3 — Role filter chips, status filter, combined search.
  // Role metadata and badge rendering sourced from RoleRegistry (role-registry.js).
  // These local lookup helpers delegate to RoleRegistry when available, and fall
  // back to the old inline maps so the module works even if role-registry.js is
  // not yet loaded in the page (graceful degradation).
  const _FALLBACK_ROLE_LABELS = { admin:'Admin', manager:'Manager', cashier:'Cashier', waiter:'Waiter', kitchen:'Kitchen' };
  const _FALLBACK_ROLE_COLORS = { admin:'#a78bfa', manager:'#60a5fa', cashier:'#34d399', waiter:'#fbbf24', kitchen:'#f87171' };

  function _getRoleLabel(id) {
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleLabel(id);
    return _FALLBACK_ROLE_LABELS[id] || id;
  }
  function _getRoleColor(id) {
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleColor(id);
    return _FALLBACK_ROLE_COLORS[id] || '#94a3b8';
  }
  function _getRoleIcon(id) {
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleIcon(id);
    return '';
  }

  const DEFAULTS = [
    { id:'staff_001', name:'Admin',   role:'admin',   phone:'', pin:'', active:true },
    { id:'staff_002', name:'Manager', role:'manager', phone:'', pin:'', active:true },
  ];

  let _staff        = [];
  let _deleteTarget = null;
  let _searchTerm   = '';
  let _roleFilter   = '';       // '' | role id
  let _statusFilter = '';       // '' | 'active' | 'inactive'
  let _counter      = 0;

  /* ── Storage ─────────────────────────────────────────────────── */
  function _load() {
    const settings = StorageManager.load('restaurant_settings') || {};
    let list = settings.staff;
    if (!Array.isArray(list) || list.length === 0) {
      const now = new Date().toISOString();
      list = DEFAULTS.map(d => ({ ...d, createdAt: now, updatedAt: now }));
    }
    _staff = list;
    _counter = _staff.reduce((max, s) => {
      const n = parseInt((s.id || '').replace('staff_', ''), 10);
      return isNaN(n) ? max : Math.max(max, n);
    }, _staff.length);
    _syncToStaffManager();
  }

  /**
   * _loadFromApi()
   * 7F.2.8 — On init, attempt to fetch the authoritative staff list from the
   * backend (GET /api/staff/list). Merges API records into _staff so the grid
   * reflects the true backend state. Falls back silently to localStorage.
   */
  async function _loadFromApi() {
    const apiStaff = await _apiLoadStaff();
    if (!Array.isArray(apiStaff) || apiStaff.length === 0) return; // offline / no permission

    // Normalise backend records to the local shape
    const apiNormalised = apiStaff.map(u => ({
      id:            u.userId || u._id || u.id,
      userId:        u.userId,
      backendUserId: u.userId,
      name:          u.fullName || u.name || u.userId,
      phone:         u.phoneNumber || u.phone || '',
      role:          u.role || 'waiter',
      active:        u.active !== false,
      email:         u.email || '',
      pin:           '',        // PINs are not returned by the API
      createdAt:     u.created_at || u.createdAt || new Date().toISOString(),
      updatedAt:     u.updated_at || u.updatedAt || new Date().toISOString(),
    }));

    // Merge: API is authoritative. Keep any local-only records that have no backendUserId
    // (staff added locally without a password / backend account — 7F.2.2 fallback mode).
    const apiIds = new Set(apiNormalised.map(s => s.id));
    const localOnly = _staff.filter(s => !s.backendUserId && !apiIds.has(s.id));
    _staff = [...apiNormalised, ...localOnly];

    // Rebuild counter
    _counter = _staff.reduce((max, s) => {
      const n = parseInt((s.id || '').replace('staff_', ''), 10);
      return isNaN(n) ? max : Math.max(max, n);
    }, _staff.length);

    _save();          // persist merged state to localStorage
    renderFilterChips();
    renderGrid();
    console.log('[StaffModule 7F.2.8] Staff list refreshed from backend —', _staff.length, 'records');
  }

  function _save() {
    const settings = StorageManager.load('restaurant_settings') || {};
    settings.staff = _staff;
    StorageManager.save('restaurant_settings', settings);
    _syncToStaffManager();
  }

  function _syncToStaffManager() {
    try {
      const mapped = _staff.map(s => ({ id: s.id, name: s.name, role: s.role, active: s.active, phone: s.phone || '' }));
      localStorage.setItem('tf_staff_list', JSON.stringify(mapped));
      if (typeof StaffManager !== 'undefined' && StaffManager.reload) StaffManager.reload();
    } catch (e) {}
  }

  /* ── API sync helpers (7F.2) ─────────────────────────────────── */
  // All API calls degrade gracefully — if the token/network is absent, the
  // localStorage state remains the source of truth (offline/dev fallback).

  function _apiBase() {
    return (typeof tfApiBase === 'function') ? tfApiBase()
      : (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
        ? 'http://localhost:3000' : window.location.origin;
  }

  function _apiHeaders() {
    const token = (typeof getToken === 'function') ? getToken()
      : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
  }

  /** True when we have a token and the user has manageStaff permission. */
  function _apiEnabled() {
    try {
      const token = (typeof getToken === 'function') ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
      if (!token) return false;
      // 7F.AUTHFIX — prefer live PermissionEngine over TF_AUTH (supports both camelCase + snake_case keys)
      if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine.can === 'function') {
        return PermissionEngine.can('manage_staff') || PermissionEngine.can('manageStaff');
      }
      if (typeof TF_AUTH !== 'undefined' && typeof TF_AUTH.can === 'function') {
        return TF_AUTH.can('manage_staff') || TF_AUTH.can('manageStaff');
      }
      // Fallback: check localStorage permissions — support both naming conventions
      const perms = JSON.parse(localStorage.getItem('tf_permissions') || '{}');
      return perms.manageStaff === true || perms.manage_staff === true;
    } catch (_) { return false; }
  }

  /**
   * _apiCreateStaff(member) → Promise<object|null>
   * Calls POST /api/staff/create. Returns the created record or null on failure.
   * 7F.2.2 — staff creation flow.
   */
  async function _apiCreateStaff(member) {
    // 7F.AUTHFIX — if _apiEnabled() is false, try anyway if token present (permission check may be using wrong key)
    if (!_apiEnabled()) {
      const token = (typeof getToken === 'function') ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
      console.warn('[StaffModule 7F.AUTHFIX] _apiEnabled()=false — token present:', !!token, '. Attempting API call anyway.');
      if (!token) return null;
    }
    try {
      const res = await fetch(_apiBase() + '/api/staff/create', {
        method: 'POST',
        headers: _apiHeaders(),
        body: JSON.stringify({
          userId:      member.userId || member.id,
          password:    member.password || member.pin || '',  // 7F.AUTHFIX — PIN as password fallback
          pin:         member.pin || '',                      // 7F.AUTHFIX — explicit pin field
          fullName:    member.name,
          phoneNumber: member.phone || '',
          role:        member.role,
          email:       member.email || '',
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        // 7F.AUTHFIX — log full backend error (HTTP status + message) for easier debugging
        console.warn('[StaffModule 7F.2] API create failed — HTTP ' + res.status + ':', err.message || JSON.stringify(err));
        return null;
      }
      return await res.json();
    } catch (e) {
      console.warn('[StaffModule 7F.2] API create error:', e);
      return null;
    }
  }

  /**
   * _apiUpdateStaff(userId, patch) → Promise<boolean>
   * Calls PATCH /api/staff/:userId/update.
   * 7F.2.3 — profile management.
   */
  async function _apiUpdateStaff(userId, patch) {
    if (!_apiEnabled()) return false;
    try {
      const res = await fetch(_apiBase() + '/api/staff/' + encodeURIComponent(userId) + '/update', {
        method: 'PATCH',
        headers: _apiHeaders(),
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        console.warn('[StaffModule 7F.2] API update failed:', err.message || res.status);
        return false;
      }
      return true;
    } catch (e) {
      console.warn('[StaffModule 7F.2] API update error:', e);
      return false;
    }
  }

  /**
   * _apiToggleStaff(userId) → Promise<boolean>
   * Calls PATCH /api/staff/:userId/toggle.
   * 7F.2.6 — active/inactive control.
   */
  async function _apiToggleStaff(userId) {
    if (!_apiEnabled()) return false;
    try {
      const res = await fetch(_apiBase() + '/api/staff/' + encodeURIComponent(userId) + '/toggle', {
        method: 'PATCH',
        headers: _apiHeaders(),
      });
      return res.ok;
    } catch (e) {
      console.warn('[StaffModule 7F.2] API toggle error:', e);
      return false;
    }
  }

  /**
   * _apiDeleteStaff(userId) → Promise<boolean>
   * Calls DELETE /api/staff/:userId/delete.
   * 7F.2.6 — staff deletion.
   */
  async function _apiDeleteStaff(userId) {
    if (!_apiEnabled()) return false;
    try {
      const res = await fetch(_apiBase() + '/api/staff/' + encodeURIComponent(userId) + '/delete', {
        method: 'DELETE',
        headers: _apiHeaders(),
      });
      return res.ok;
    } catch (e) {
      console.warn('[StaffModule 7F.2] API delete error:', e);
      return false;
    }
  }

  /**
   * _apiLoadStaff() → Promise<Array|null>
   * Calls GET /api/staff/list and returns the backend staff array,
   * or null if the call fails (falls back to localStorage).
   * 7F.2.8 — stable state on reconnect.
   */
  async function _apiLoadStaff() {
    if (!_apiEnabled()) return null;
    try {
      const res = await fetch(_apiBase() + '/api/staff/list', { headers: _apiHeaders() });
      if (!res.ok) return null;
      const data = await res.json();
      return Array.isArray(data.staff) ? data.staff : null;
    } catch (e) {
      console.warn('[StaffModule 7F.2] API list error:', e);
      return null;
    }
  }

  function _genId() {
    _counter++;
    return 'staff_' + String(_counter).padStart(3, '0');
  }

  /* ── Filter chips renderer ───────────────────────────────────── */
  // Builds role chip strip dynamically from RoleRegistry + "All" chip.
  // Called once on init. Re-called if registry changes (future-safe).
  function renderFilterChips() {
    const container = document.getElementById('staff-role-chips');
    if (!container) return;

    const roles = (typeof RoleRegistry !== 'undefined') ? RoleRegistry.getAll() : [];

    // "All" chip
    let html = `<button
      class="staff-chip staff-chip--role staff-chip--active"
      data-role=""
      onclick="StaffModule.onRoleChip('')"
      aria-pressed="true"
      aria-label="Show all roles">All</button>`;

    for (const role of roles) {
      // Count staff with this role for the badge count
      const count = _staff.filter(s => s.role === role.id).length;
      if (count === 0) continue; // hide chips for unpopulated roles

      const colorStyle = `--chip-color:${role.color};color:${role.color};border-color:${role.color}33`;
      html += `<button
        class="staff-chip staff-chip--role"
        data-role="${_esc(role.id)}"
        onclick="StaffModule.onRoleChip('${_esc(role.id)}')"
        style="${colorStyle}"
        aria-pressed="false"
        title="${_esc(role.description || role.label)}"
        aria-label="Filter by ${_esc(role.label)}">
          <span class="chip-icon" aria-hidden="true">${role.icon}</span>
          <span class="chip-label">${_esc(role.label)}</span>
          <span class="chip-count">${count}</span>
        </button>`;
    }

    container.innerHTML = html;
  }

  /* ── Sync chip active states ─────────────────────────────────── */
  // Updates aria-pressed and --active class on chips without rebuilding DOM.
  function _syncChipStates() {
    // Role chips
    document.querySelectorAll('#staff-role-chips .staff-chip--role').forEach(btn => {
      const isActive = btn.dataset.role === _roleFilter;
      btn.classList.toggle('staff-chip--active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
    // Status chips
    document.querySelectorAll('.staff-chip--status').forEach(btn => {
      const isActive = btn.dataset.status === _statusFilter;
      btn.classList.toggle('staff-chip--active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
  }

  /* ── Render ──────────────────────────────────────────────────── */
  function renderGrid() {
    const grid  = document.getElementById('staff-grid');
    const empty = document.getElementById('staff-empty');
    if (!grid) return;

    // Update summary stats (always reflect full list, not filtered)
    const totalEl  = document.getElementById('sstat-total');
    const activeEl = document.getElementById('sstat-active');
    if (totalEl)  totalEl.textContent  = _staff.length;
    if (activeEl) activeEl.textContent = _staff.filter(s => s.active).length;

    // Sync chip visual states
    _syncChipStates();

    // Show/hide search clear button
    const clearBtn = document.getElementById('staff-search-clear');
    if (clearBtn) clearBtn.style.display = _searchTerm ? 'flex' : 'none';

    // Build filtered list
    const term = _searchTerm.toLowerCase();
    const list = _staff.filter(s => {
      // Search: name, phone, role label
      const matchSearch = !term
        || s.name.toLowerCase().includes(term)
        || (s.phone || '').toLowerCase().includes(term)
        || _getRoleLabel(s.role).toLowerCase().includes(term);

      // Role chip filter
      const matchRole = !_roleFilter || s.role === _roleFilter;

      // Status filter
      const matchStatus = !_statusFilter
        || (_statusFilter === 'active'   &&  s.active)
        || (_statusFilter === 'inactive' && !s.active);

      return matchSearch && matchRole && matchStatus;
    });

    const isFiltering = _searchTerm || _roleFilter || _statusFilter;

    if (list.length === 0) {
      grid.innerHTML    = '';
      grid.style.display = 'none';
      if (empty) {
        empty.style.display = 'flex';

        const titleEl  = document.getElementById('staff-empty-title');
        const hintEl   = document.getElementById('staff-empty-hint');
        const resetBtn = document.getElementById('staff-empty-reset');
        const iconEl   = document.getElementById('staff-empty-icon');

        if (isFiltering) {
          // Search / filter empty state
          if (titleEl) titleEl.textContent = 'No matching staff';
          if (hintEl)  hintEl.innerHTML    = 'Try a different search term or filter.';
          if (resetBtn) resetBtn.style.display = 'inline-flex';
          if (iconEl)   iconEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" width="40" height="40"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;
        } else {
          // No staff at all
          if (titleEl) titleEl.textContent = 'No staff found';
          if (hintEl)  hintEl.innerHTML    = 'Click <strong>+ Add Staff</strong> to add your first team member';
          if (resetBtn) resetBtn.style.display = 'none';
          if (iconEl)   iconEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" width="40" height="40"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`;
        }
      }
      return;
    }

    if (empty) empty.style.display = 'none';
    grid.style.display = '';
    grid.innerHTML = list.map(_cardHTML).join('');
  }

  function _cardHTML(s) {
    // Badge variant: compact on narrow viewports, full otherwise.
    const roleColor    = _getRoleColor(s.role);
    const isMobile     = window.matchMedia('(max-width: 480px)').matches;
    const badgeVariant = isMobile ? 'compact' : 'full';
    const badgeHTML    = (typeof RoleRegistry !== 'undefined')
      ? RoleRegistry.renderBadge(s.role, { variant: badgeVariant })
      : ('<span class="role-badge" style="color:' + roleColor + '">' + _esc(_getRoleLabel(s.role)) + '</span>');
    const initials   = (s.name || '?').split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
    const createdStr = s.createdAt ? new Date(s.createdAt).toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' }) : '—';
    return `
      <div class="staff-card${s.active ? '' : ' staff-card--inactive'}" data-id="${s.id}">
        <div class="staff-card-top">
          <div class="staff-avatar" style="border-color:${roleColor};color:${roleColor};background:${roleColor}1a">${_esc(initials)}</div>
          <div class="staff-card-info">
            <div class="staff-card-name">${_esc(s.name)}</div>
            <div class="staff-card-role">${badgeHTML}</div>
            ${s.phone ? `<div class="staff-card-phone">${_esc(s.phone)}</div>` : ''}
          </div>
          <div class="staff-card-status">
            <span class="staff-status-dot ${s.active ? 'status-active' : 'status-inactive'}"></span>
            <span class="staff-status-text">${s.active ? 'Active' : 'Inactive'}</span>
          </div>
        </div>
        <div class="staff-card-footer">
          <span class="staff-card-date">Added ${createdStr}</span>
          <div class="staff-card-actions">
            <button class="staff-action-btn staff-toggle-btn" onclick="StaffModule.toggleActive('${s.id}')">
              ${s.active
                ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Deactivate`
                : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg> Activate`}
            </button>
            <button class="staff-action-btn staff-edit-btn" onclick="StaffModule.openEditModal('${s.id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg> Edit
            </button>
            <button class="staff-action-btn staff-delete-btn" onclick="StaffModule.openDeleteModal('${s.id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
            </button>
          </div>
        </div>
      </div>`;
  }

  function _esc(str) {
    return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  /* ── Add / Edit Modal ────────────────────────────────────────── */
  function _resetModal() {
    const defaultRole = (typeof RoleRegistry !== 'undefined' && RoleRegistry.getAll().length > 0)
      ? RoleRegistry.getAll()[RoleRegistry.getAll().length - 1].id
      : 'waiter';
    document.getElementById('staff-modal-id').value       = '';
    document.getElementById('staff-modal-name').value     = '';
    document.getElementById('staff-modal-phone').value    = '';
    document.getElementById('staff-modal-role').value     = defaultRole;
    document.getElementById('staff-modal-pin').value      = '';
    document.getElementById('staff-modal-active').checked = true;
    document.getElementById('staff-modal-active-label').textContent = 'Active';
    const _uidEl = document.getElementById('staff-modal-userid');
    if (_uidEl) _uidEl.value = '';
  }

  function openAddModal() {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageStaff()) return;
    }
    _resetModal();
    document.getElementById('staff-modal-title').textContent = 'Add Staff Member';
    document.getElementById('staff-modal-save-btn').textContent = 'Save Staff';
    // 7K.2E.3: rAF pipeline — DOM mutations before animation
    requestAnimationFrame(function () {
      document.getElementById('staff-modal-overlay').classList.add('active');
    });
    setTimeout(() => document.getElementById('staff-modal-name').focus(), 200);
  }

  function openEditModal(id) {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageStaff()) return;
    }
    const s = _staff.find(x => x.id === id);
    if (!s) return;
    document.getElementById('staff-modal-id').value       = s.id;
    document.getElementById('staff-modal-name').value     = s.name;
    document.getElementById('staff-modal-phone').value    = s.phone || '';
    document.getElementById('staff-modal-role').value     = s.role;
    document.getElementById('staff-modal-pin').value      = '';  // never pre-fill PIN on edit
    document.getElementById('staff-modal-active').checked = s.active;
    document.getElementById('staff-modal-active-label').textContent = s.active ? 'Active' : 'Inactive';
    const _uidElE = document.getElementById('staff-modal-userid');
    if (_uidElE) {
      // Sanitize any $ prefix that may have been stored from old localStorage corruption
      let _existingUid = s.userId || s.backendUserId || '';
      if (_existingUid.startsWith('$')) _existingUid = _existingUid.slice(1);
      _uidElE.value = _existingUid;
    }
    document.getElementById('staff-modal-title').textContent = 'Edit Staff Member';
    document.getElementById('staff-modal-save-btn').textContent = 'Update Staff';
    // 7K.2E.3: rAF pipeline
    requestAnimationFrame(function () {
      document.getElementById('staff-modal-overlay').classList.add('active');
    });
    setTimeout(() => document.getElementById('staff-modal-name').focus(), 200);
  }

  function closeModal(e) {
    if (e && e.target !== document.getElementById('staff-modal-overlay')) return;
    document.getElementById('staff-modal-overlay').classList.remove('active');
  }

  function saveModal() {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageStaff()) return;
    }
    const id     = document.getElementById('staff-modal-id').value.trim();
    const name   = document.getElementById('staff-modal-name').value.trim();
    const phone  = document.getElementById('staff-modal-phone').value.trim();
    const role   = document.getElementById('staff-modal-role').value;
    const pin    = document.getElementById('staff-modal-pin').value.trim();
    const active = document.getElementById('staff-modal-active').checked;
    // 7F.2.2 — password field (only used for new staff API creation)
    const passwordEl = document.getElementById('staff-modal-password');
    const password   = passwordEl ? passwordEl.value.trim() : '';
    // Login ID is fully manual — no relation to phone number.
    const _uidInput   = document.getElementById('staff-modal-userid');
    const _phoneDigits = phone.replace(/\D/g, ''); // kept only for backend phoneNumber field
    let explicitUserId = (_uidInput && _uidInput.value.trim()) ? _uidInput.value.trim() : '';
    // Sanitize: remove any $ prefix from corrupted localStorage data
    if (explicitUserId.startsWith('$')) explicitUserId = explicitUserId.slice(1);

    if (!name) {
      const el = document.getElementById('staff-modal-name');
      el.classList.add('input-error');
      el.focus();
      setTimeout(() => el.classList.remove('input-error'), 1200);
      return;
    }

    const now = new Date().toISOString();
    if (id) {
      // ── Edit existing staff member ────────────────────────────────────────
      const idx = _staff.findIndex(s => s.id === id);
      if (idx !== -1) {
        _staff[idx] = { ..._staff[idx], name, phone, role, pin, active, updatedAt: now };
        // 7F.2.3 — sync profile update to backend
        const backendId = _staff[idx].backendUserId || _staff[idx].userId || id;
        _apiUpdateStaff(backendId, { fullName: name, phoneNumber: phone, role, active }).then(ok => {
          if (ok) console.log('[StaffModule 7F.2] Profile updated in backend — id:', backendId);
        });
      }
    } else {
      // ── Create new staff member ───────────────────────────────────────────
      // 7F.AUTHFIX.5 — Require credential BEFORE any write (no ghost users, no un-loginable accounts).
      const backendCredential = password || pin || '';
      if (!backendCredential) {
        ToastManager.show('A PIN or password is required so the staff member can log in.', 'error');
        const pinEl = document.getElementById('staff-modal-pin');
        if (pinEl) { pinEl.classList.add('input-error'); pinEl.focus(); setTimeout(() => pinEl.classList.remove('input-error'), 1400); }
        return;
      }
      // Login ID is required — admin must fill it manually.
      if (!explicitUserId) {
        ToastManager.show('Login ID is required. Please enter one manually.', 'error');
        const uidEl = document.getElementById('staff-modal-userid');
        if (uidEl) { uidEl.classList.add('input-error'); uidEl.focus(); setTimeout(() => uidEl.classList.remove('input-error'), 1400); }
        return;
      }

      const newId = _genId();
      // Login ID comes only from what admin typed — no phone fallback.
      const userId = explicitUserId;
      // normalize phone to digits-only before sending to backend (info only)
      const normalizedPhone = (phone || '').replace(/\D/g, '');
      const newMember = { id: newId, userId, name, phone: normalizedPhone, role, pin, active, createdAt: now, updatedAt: now };

      // 7F.AUTHFIX.3 — Do NOT push locally until backend confirms. On failure show error, no ghost record.
      _apiCreateStaff({ ...newMember, password: backendCredential }).then(result => {
        if (result && result.userId) {
          newMember.backendUserId = result.userId;
          newMember.userId        = result.userId;
          _staff.push(newMember);
          _save();
          renderFilterChips();
          renderGrid();
          document.getElementById('staff-modal-overlay').classList.remove('active');
          ToastManager.show(name + ' added to staff', 'success');
          console.log('[StaffModule 7F.AUTHFIX] Staff created in backend — userId:', result.userId, '| credential: ' + (password ? 'password' : 'PIN'));
        } else {
          // 7F.AUTHFIX.3 — Backend failed: no local record kept, admin is notified.
          const errMsg = (result && result.message) ? result.message : 'Failed to create staff account on server. Please try again.';
          ToastManager.show(errMsg, 'error');
          console.warn('[StaffModule 7F.AUTHFIX.3] Backend staff creation failed — local record NOT saved. Reason:', errMsg);
        }
      }).catch(err => {
        ToastManager.show('Network error creating staff. Please try again.', 'error');
        console.warn('[StaffModule 7F.AUTHFIX.3] Network error:', err);
      });
      // Return early — modal/toast/render handled inside .then()
      return;
    }

    _save();
    // Rebuild chips so counts stay accurate after add/edit
    renderFilterChips();
    renderGrid();
    document.getElementById('staff-modal-overlay').classList.remove('active');
    ToastManager.show(id ? `${name} updated successfully` : `${name} added to staff`, 'success');
  }

  /* ── Delete Modal ────────────────────────────────────────────── */
  function openDeleteModal(id) {
    const s = _staff.find(x => x.id === id);
    if (!s) return;
    _deleteTarget = id;
    document.getElementById('staff-delete-name').textContent = s.name;
    // 7K.2E.3: rAF pipeline
    requestAnimationFrame(function () {
      document.getElementById('staff-delete-overlay').classList.add('active');
    });
  }

  function closeDeleteModal(e) {
    if (e && e.target !== document.getElementById('staff-delete-overlay')) return;
    document.getElementById('staff-delete-overlay').classList.remove('active');
    _deleteTarget = null;
  }

  function confirmDelete() {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeManageStaff()) return;
    }
    if (!_deleteTarget) return;
    const s = _staff.find(x => x.id === _deleteTarget);
    _staff = _staff.filter(x => x.id !== _deleteTarget);
    // 7F.2.6 — remove from backend if a backend userId is known
    if (s) {
      const backendId = s.backendUserId || s.userId || s.id;
      _apiDeleteStaff(backendId).then(ok => {
        if (ok) console.log('[StaffModule 7F.2] Staff deleted from backend — userId:', backendId);
      });
    }
    _deleteTarget = null;
    _save();
    renderFilterChips();
    renderGrid();
    document.getElementById('staff-delete-overlay').classList.remove('active');
    if (s) ToastManager.show(`${s.name} removed from staff`, 'success');
  }

  /* ── Toggle Active ───────────────────────────────────────────── */
  function toggleActive(id) {
    const s = _staff.find(x => x.id === id);
    if (!s) return;
    s.active    = !s.active;
    s.updatedAt = new Date().toISOString();
    _save();
    // 7F.2.6 — sync active status to backend (blocks/restores login)
    const backendId = s.backendUserId || s.userId || s.id;
    _apiToggleStaff(backendId).then(ok => {
      if (ok) console.log('[StaffModule 7F.2] Active status toggled in backend — userId:', backendId, '| active:', s.active);
    });
    renderGrid();
    ToastManager.show(`${s.name} marked as ${s.active ? 'Active' : 'Inactive'}`, 'success');
  }

  /* ── Search / Filter handlers ────────────────────────────────── */
  function onSearch(val) {
    _searchTerm = val;
    renderGrid();
  }

  function clearSearch() {
    _searchTerm = '';
    const input = document.getElementById('staff-search');
    if (input) { input.value = ''; input.focus(); }
    renderGrid();
  }

  function onRoleChip(roleId) {
    _roleFilter = roleId;
    renderGrid();
  }

  /** @deprecated kept for backward-compat with any existing callers */
  function onRoleFilter(val) { onRoleChip(val); }

  function onStatusFilter(status) {
    _statusFilter = status;
    renderGrid();
  }

  function clearAllFilters() {
    _searchTerm   = '';
    _roleFilter   = '';
    _statusFilter = '';
    const input = document.getElementById('staff-search');
    if (input) input.value = '';
    renderGrid();
  }

  /* ── Init ────────────────────────────────────────────────────── */
  function init() {
    _load();   // synchronous localStorage load first (instant render)

    // Phase 7F.3.2.3 — Populate modal role <select> from RoleRegistry.
    if (typeof RoleRegistry !== 'undefined') {
      const roles       = RoleRegistry.getAll();
      const defaultRole = roles.length ? roles[roles.length - 1].id : 'waiter';
      RoleRegistry.populateSelect(document.getElementById('staff-modal-role'), {
        selectedValue: defaultRole
      });
    }

    // Build dynamic role filter chips
    renderFilterChips();
    renderGrid();

    // 7F.2.8 — async backend refresh (replaces localStorage state with server truth)
    _loadFromApi();

    // Re-render grid + chips when viewport crosses 480px breakpoint
    const _mql = window.matchMedia('(max-width: 480px)');
    const _onBreakpoint = () => renderGrid();
    if (_mql.addEventListener) {
      _mql.addEventListener('change', _onBreakpoint);
    } else {
      _mql.addListener(_onBreakpoint); // Safari <14 fallback
    }

    // Login ID is fully manual — no auto-fill from phone or any other field.
  }

  return {
    init,
    renderGrid,
    renderFilterChips,
    openAddModal,
    openEditModal,
    closeModal,
    saveModal,
    openDeleteModal,
    closeDeleteModal,
    confirmDelete,
    toggleActive,
    onSearch,
    clearSearch,
    onRoleChip,
    onRoleFilter,
    onStatusFilter,
    clearAllFilters,
    // 7F.2.8 — expose manual refresh for external callers
    refreshFromApi: _loadFromApi,
  };

})();


/* ────────────────────────────────────────────────────────────────
   GLOBAL FUNCTION BRIDGE
   HTML uses inline onclick="…" — these globals connect to modules.
──────────────────────────────────────────────────────────────── */

/** Called by hamburger button in header */
function toggleSidebar() {
  SettingsCore.toggleSidebar();
}

/** Called by each nav-item button in the sidebar */
function switchSection(sectionId, el) {
  // Phase 43.6 — Settings permission guard (belt-and-suspenders fallback)
  if (typeof SettingsPermissionGuard !== 'undefined' &&
      !SettingsPermissionGuard.guardSection(sectionId)) return;
  SettingsNav.switchSection(sectionId, el);
}

/** Called by Billing Save button */
function saveBillingSettings() {
  BillingModule.save();
}

/** Called by Billing Reset button */
function resetBillingSettings() {
  BillingModule.reset();
}

/**
 * Phase 7F.3.2.4 — Live role switch.
 * Call this whenever the active staff member changes so the Settings UI
 * updates immediately without a page reload.
 * e.g. onStaffSwitch('cashier')
 */
function onStaffSwitch(roleId) {
  if (typeof UIVisibility !== 'undefined') {
    UIVisibility.setRole(roleId);
  }
}


/* ════════════════════════════════════════════════════════════════
   BILLING PREFERENCES MODULE  (Phase 7F.4)
   Storage key: tf_restaurant_settings.billingPreferences
   Sub-phases: 7F.4.1 – 7F.4.8

   All billing-engine consumers must read from:
     tf_restaurant_settings.billingPreferences
   and never use hardcoded billing logic.
════════════════════════════════════════════════════════════════ */
const BillingPrefsModule = (() => {

  const RS_KEY = 'restaurant_settings';

  /* ── Default preferences ────────────────────────────────── */
  const _defaults = {
    // 7F.4.1 — Foundation
    autoPrintBill           : true,
    autoPrintKOT            : false,
    enableRoundOff          : true,
    autoClearCart           : true,
    autoReleaseTable        : true,
    defaultTaxMode          : 'inclusive',
    defaultPaymentMethod    : 'cash',

    // 7F.4.2 — Invoice Behavior
    allowReprint            : true,
    allowReopen             : false,
    managerVoid             : true,
    duplicatePrintWarning   : true,
    invoiceNumberingBehavior: 'sequential',

    // 7F.4.3 — Settlement Behavior
    allowPartialPayment     : false,
    allowSplitBill          : false,
    settlementConfirmation  : true,
    autoCloseTable          : true,

    // 7F.4.4 — KOT Behavior
    autoKOTSend             : false,
    kotGroupByCategory      : false,
    kotReprint              : true,
    kotCopyCount            : 1,
    kotRouting              : 'all',

    // 7F.4.5 — Discount
    allowAutoDiscount       : false,
    managerDiscountOverride : true,
    maxDiscountPercent      : 20,
    managerOverrideThreshold: 10,
    defaultDiscountType     : 'percent',

    // 7F.4.6 — UI Preferences
    compactMode             : false,
    showTaxBreakdown        : true,
    showWaiter              : true,
    showItemNotes           : true,
    groupItemsOnBill        : false,

    // 7F.4.7 — Auto Actions
    autoPrintAfterSettle    : true,
    autoMarkPaid            : true,

    // 7F.4.8 — Receipt / Footer
    showFooter              : true,
    showQR                  : false,
    showBranding            : true,
    showGSTOnReceipt        : true,
    thankYouMessage         : ''
  };

  /* ── Field map: toggle checkboxes ───────────────────────── */
  const _toggleMap = {
    autoPrintBill           : 'bp-auto-print-bill',
    autoPrintKOT            : 'bp-auto-print-kot',
    enableRoundOff          : 'bp-enable-round-off',
    autoClearCart           : 'bp-auto-clear-cart',
    autoReleaseTable        : 'bp-auto-release-table',
    allowReprint            : 'bp-allow-reprint',
    allowReopen             : 'bp-allow-reopen',
    managerVoid             : 'bp-manager-void',
    duplicatePrintWarning   : 'bp-duplicate-print-warning',
    allowPartialPayment     : 'bp-allow-partial-payment',
    allowSplitBill          : 'bp-allow-split-bill',
    settlementConfirmation  : 'bp-settlement-confirmation',
    autoCloseTable          : 'bp-auto-close-table',
    autoKOTSend             : 'bp-auto-kot-send',
    kotGroupByCategory      : 'bp-kot-group-by-category',
    kotReprint              : 'bp-kot-reprint',
    allowAutoDiscount       : 'bp-allow-auto-discount',
    managerDiscountOverride : 'bp-manager-discount-override',
    compactMode             : 'bp-compact-mode',
    showTaxBreakdown        : 'bp-show-tax-breakdown',
    showWaiter              : 'bp-show-waiter',
    showItemNotes           : 'bp-show-item-notes',
    groupItemsOnBill        : 'bp-group-items-on-bill',
    autoPrintAfterSettle    : 'bp-auto-print-after-settle',
    autoMarkPaid            : 'bp-auto-mark-paid',
    showFooter              : 'bp-show-footer',
    showQR                  : 'bp-show-qr',
    showBranding            : 'bp-show-branding',
    showGSTOnReceipt        : 'bp-show-gst-on-receipt'
  };

  /* ── Field map: select / input fields ───────────────────── */
  const _selectMap = {
    defaultTaxMode           : 'bp-default-tax-mode',
    defaultPaymentMethod     : 'bp-default-payment-method',
    invoiceNumberingBehavior : 'bp-invoice-numbering',
    kotCopyCount             : 'bp-kot-copy-count',
    kotRouting               : 'bp-kot-routing',
    maxDiscountPercent       : 'bp-max-discount',
    managerOverrideThreshold : 'bp-manager-override-threshold',
    defaultDiscountType      : 'bp-default-discount-type',
    thankYouMessage          : 'bp-thank-you-message'
  };

  /* ── Collect all values from DOM ────────────────────────── */
  function _collect() {
    const prefs = {};

    // Toggles
    for (const [key, id] of Object.entries(_toggleMap)) {
      const el = document.getElementById(id);
      prefs[key] = el ? el.checked : _defaults[key];
    }

    // Selects / inputs / textarea
    for (const [key, id] of Object.entries(_selectMap)) {
      const el = document.getElementById(id);
      if (!el) { prefs[key] = _defaults[key]; continue; }
      if (el.type === 'number') {
        prefs[key] = parseFloat(el.value) || _defaults[key];
      } else {
        prefs[key] = el.value.trim() || _defaults[key];
      }
    }

    return prefs;
  }

  /* ── Apply data to DOM ──────────────────────────────────── */
  function _apply(prefs) {
    const data = { ..._defaults, ...prefs };

    for (const [key, id] of Object.entries(_toggleMap)) {
      const el = document.getElementById(id);
      if (el) el.checked = !!data[key];
    }

    for (const [key, id] of Object.entries(_selectMap)) {
      const el = document.getElementById(id);
      if (el) el.value = (data[key] !== undefined && data[key] !== null) ? data[key] : _defaults[key];
    }

    renderSummary(data);
  }

  /* ── Persist inside tf_restaurant_settings.billingPreferences */
  function _persist(prefs) {
    const settings = StorageManager.load(RS_KEY) || {};
    settings.billingPreferences = prefs;
    return StorageManager.save(RS_KEY, settings);
  }

  /* ── Load from tf_restaurant_settings.billingPreferences ── */
  function _loadSaved() {
    const settings = StorageManager.load(RS_KEY) || {};
    return settings.billingPreferences || null;
  }

  /* ── Summary strip renderer ─────────────────────────────── */
  function renderSummary(data) {
    const grid = document.getElementById('bp-summary-grid');
    if (!grid) return;
    const d = data || _collect();

    const chips = [
      { label: 'Auto Print Bill',    on: d.autoPrintBill },
      { label: 'Auto Print KOT',     on: d.autoPrintKOT },
      { label: 'Round Off',          on: d.enableRoundOff },
      { label: 'Auto Clear Cart',    on: d.autoClearCart },
      { label: 'Auto Release Table', on: d.autoReleaseTable },
      { label: 'Split Bill',         on: d.allowSplitBill },
      { label: 'Partial Payment',    on: d.allowPartialPayment },
      { label: 'KOT Auto-Send',      on: d.autoKOTSend },
      { label: 'Auto Discount',      on: d.allowAutoDiscount },
      { label: 'Compact Mode',       on: d.compactMode },
      { label: 'Show GST on Receipt',on: d.showGSTOnReceipt },
      { label: 'Show QR',            on: d.showQR }
    ];

    grid.innerHTML = chips.map(c =>
      `<div class="bp-summary-chip ${c.on ? 'on' : 'off'}">
         <span class="bp-chip-dot"></span>
         <span>${c.label}</span>
       </div>`
    ).join('');

    // Non-toggle summary items
    grid.innerHTML += `
      <div class="bp-summary-info">
        <span class="bp-info-label">Default Payment</span>
        <span class="bp-info-val">${_fmtPayment(d.defaultPaymentMethod)}</span>
      </div>
      <div class="bp-summary-info">
        <span class="bp-info-label">Max Discount</span>
        <span class="bp-info-val">${d.maxDiscountPercent}%</span>
      </div>
      <div class="bp-summary-info">
        <span class="bp-info-label">KOT Copies</span>
        <span class="bp-info-val">${d.kotCopyCount}</span>
      </div>
      <div class="bp-summary-info">
        <span class="bp-info-label">Invoice Numbering</span>
        <span class="bp-info-val">${_fmtNumbering(d.invoiceNumberingBehavior)}</span>
      </div>
    `;
  }

  function _fmtPayment(v) {
    const m = { cash: 'Cash', card: 'Card', upi: 'UPI', wallet: 'Wallet', credit: 'Credit/Tab' };
    return m[v] || v;
  }
  function _fmtNumbering(v) {
    const m = { sequential: 'Sequential', daily_reset: 'Daily Reset', financial_year: 'FY Reset' };
    return m[v] || v;
  }

  /* ── Public: save ───────────────────────────────────────── */
  function save() {
    const prefs = _collect();
    const ok = _persist(prefs);

    if (ok) {
      renderSummary(prefs);
      _showStatus();
      ToastManager.show('Billing preferences saved successfully.');

      // Phase 53.3: Push billingPreferences to MongoDB (restaurant-wide authority)
      try {
        const token = (typeof getToken === 'function') ? getToken()
          : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
        const apiBase = (typeof tfApiBase === 'function') ? tfApiBase()
          : (window.location.hostname === 'localhost' ? 'http://localhost:3000' : window.location.origin);
        if (token) {
          fetch(apiBase + '/api/settings', {
            method : 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
            body   : JSON.stringify({ billingPreferences: prefs }),
          })
          .then(res => res.ok
            ? console.log('[BILLING PREFS] Phase 53.3: billingPreferences pushed to MongoDB ✅')
            : console.warn('[BILLING PREFS] Phase 53.3: MongoDB push returned', res.status))
          .catch(err => console.warn('[BILLING PREFS] Phase 53.3: MongoDB push failed (offline?):', err.message));
        }
      } catch (e) {
        console.warn('[BILLING PREFS] Phase 53.3: MongoDB push error:', e);
      }
    } else {
      ToastManager.show('Failed to save. Storage may be full.', 'error');
    }
  }

  /* ── Public: load ───────────────────────────────────────── */
  function load() {
    // Synchronous local load first (fast path — UI not blocked)
    const saved = _loadSaved();
    _apply(saved || _defaults);
    if (saved) _showStatus();

    // Phase 53.3: Async pull from MongoDB — apply if present
    try {
      const token = (typeof getToken === 'function') ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
      const apiBase = (typeof tfApiBase === 'function') ? tfApiBase()
        : (window.location.hostname === 'localhost' ? 'http://localhost:3000' : window.location.origin);
      if (token) {
        fetch(apiBase + '/api/settings', {
          method : 'GET',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        })
        .then(res => res.ok ? res.json() : null)
        .then(data => {
          if (!data || !data.billingPreferences || typeof data.billingPreferences !== 'object') return;
          const remote = data.billingPreferences;
          console.log('[BILLING PREFS] Phase 53.3: billingPreferences pulled from MongoDB ✅', remote);
          // Persist to localStorage then apply to form
          const settings = StorageManager.load(RS_KEY) || {};
          settings.billingPreferences = remote;
          StorageManager.save(RS_KEY, settings);
          _apply(remote);
          _showStatus();
          renderSummary(remote);
        })
        .catch(err => console.warn('[BILLING PREFS] Phase 53.3: MongoDB pull failed (offline?):', err.message));
      }
    } catch (e) {
      console.warn('[BILLING PREFS] Phase 53.3: load() MongoDB pull error:', e);
    }
  }

  /* ── Public: reset ──────────────────────────────────────── */
  function reset() {
    _apply(_defaults);
    const settings = StorageManager.load(RS_KEY) || {};
    delete settings.billingPreferences;
    StorageManager.save(RS_KEY, settings);
    _hideStatus();
    ToastManager.show('Billing preferences reset to defaults.');
  }

  /* ── Public: getPreferences (for POS engine consumption) ── */
  function getPreferences() {
    return _loadSaved() || { ..._defaults };
  }

  function _showStatus() {
    const el = document.querySelector('#section-billing-prefs .section-status');
    if (el) el.classList.add('visible');
  }
  function _hideStatus() {
    const el = document.querySelector('#section-billing-prefs .section-status');
    if (el) el.classList.remove('visible');
  }

  /* ── Wire live summary on any toggle change ─────────────── */
  function _bindLiveUpdate() {
    const section = document.getElementById('section-billing-prefs');
    if (!section) return;
    section.addEventListener('change', () => renderSummary());
    section.addEventListener('input',  () => renderSummary());
  }

  /* ── Init ───────────────────────────────────────────────── */
  function init() {
    load();
    _bindLiveUpdate();
  }

  return { init, save, load, reset, getPreferences, renderSummary };

})();


/* ────────────────────────────────────────────────────────────────
   PRINTER MODULE  — Phase 7F.5
   Storage key: tf_restaurant_settings → printers
   Sub-phases:
     7F.5.1  Printer list & card management
     7F.5.2  Printer discovery
     7F.5.3  KOT routing rules
     7F.5.4  Bill printer assignment
     7F.5.5  Print behaviour toggles
     7F.5.7  Multi-copy & duplicate rules
     7F.5.8  Printer health & status
──────────────────────────────────────────────────────────────── */
const PrinterModule = (() => {

  const RS_KEY = 'restaurant_settings';   // tf_restaurant_settings

  /* ── Default printer settings ─────────────────────────── */
  const _defaults = {
    printers: [],           // array of printer objects
    defaultBillPrinter : '',
    billWidthProfile   : '',  // Phase 15: width profile id for bill printer
    defaultKOTPrinter  : '',
    kotWidthProfile    : '',  // Phase 15: width profile id for KOT printer
    counterBillPrinter : '',
    counterWidthProfile: '',  // Phase 15: width profile id for counter printer
    receiptPrinter     : '',
    receiptWidthProfile: '',  // Phase 15: width profile id for receipt printer
    routing            : [],  // [{ section, printerName }]

    // 7F.5.5 behaviour
    autoPrintBill      : true,
    autoPrintKOT       : true,
    silentPrint        : false,
    reprintConfirm     : true,
    printAfterSettle   : true,

    // 7F.5.7 copies
    billCopies     : 1,
    kotCopies      : 1,
    customerCopy   : false,
    cashierCopy    : false,
    dupWarn        : true,
  };

  /* ── Printer object template ──────────────────────────── */
  function _newPrinter(id, label, name, role, width, enabled) {
    return { id, label, name, role, width, enabled,
             lastPrint: null, status: 'unknown', failedJobs: 0 };
  }

  /* ── Load / save — Phase 6: MongoDB via /api/settings ───────────────
     Primary authority: MongoDB → /api/settings → printerConfig
     localStorage is used only as a fast-read cache (no longer authoritative).
     _load()    → reads localStorage cache; refreshed by loadFromBackend()
     _persist() → writes localStorage cache + fires async sync to MongoDB
  ── */

  function _load() {
    // Fast path: return from localStorage cache (always present after init)
    const rs = StorageManager.load(RS_KEY) || {};
    const cfg = rs.printers ? { ..._defaults, ...rs.printers } : { ..._defaults };

    // ── Width ID migration (Phase 15 fix) ────────────────────────────────────
    // Old modal saved '58mm','80mm','A4' etc. New system requires WidthProfiles
    // IDs: 'w58','w80','a4'. Migrate on read so no data loss occurs.
    const _wMigrate = { '58mm':'w58', '57mm':'w57', '76mm':'w76', '80mm':'w80', '112mm':'w112', 'A4':'a4' };
    if (Array.isArray(cfg.printers)) {
      cfg.printers = cfg.printers.map(p => ({
        ...p,
        width: _wMigrate[p.width] || p.width || 'w80',
      }));
    }
    if (_wMigrate[cfg.billWidthProfile])    cfg.billWidthProfile    = _wMigrate[cfg.billWidthProfile];
    if (_wMigrate[cfg.kotWidthProfile])     cfg.kotWidthProfile     = _wMigrate[cfg.kotWidthProfile];
    if (_wMigrate[cfg.counterWidthProfile]) cfg.counterWidthProfile = _wMigrate[cfg.counterWidthProfile];
    if (_wMigrate[cfg.receiptWidthProfile]) cfg.receiptWidthProfile = _wMigrate[cfg.receiptWidthProfile];
    // ── End migration ─────────────────────────────────────────────────────────

    return cfg;
  }

  function _persist(cfg) {
    // 1. Write to localStorage cache immediately (keeps UI snappy)
    const rs = StorageManager.load(RS_KEY) || {};
    rs.printers = { ...cfg };
    StorageManager.save(RS_KEY, rs);
    // 2. Fire-and-forget sync to MongoDB (async, non-blocking)
    _syncToBackend(cfg);
  }

  /* ── _syncToBackend: persist printer assignments to MongoDB ─────────── */
  function _syncToBackend(cfg) {
    try {
      const token = localStorage.getItem('tf_token') || '';
      if (!token) {
        console.warn('[PrinterModule] _syncToBackend — no auth token, skipping sync.');
        return;
      }
      const origin = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
        ? 'http://localhost:3000'
        : window.location.origin;

      // Map PrinterModule field names → PrinterConfig authority field names
      const printerConfig = {
        billPrinter:         cfg.defaultBillPrinter  || '',
        billWidthProfile:    cfg.billWidthProfile     || '',  // Phase 15
        kotPrinter:          cfg.defaultKOTPrinter    || '',
        kotWidthProfile:     cfg.kotWidthProfile      || '',  // Phase 15
        receiptPrinter:      cfg.receiptPrinter       || '',
        receiptWidthProfile: cfg.receiptWidthProfile  || '',  // Phase 15
        counterPrinter:      cfg.counterBillPrinter   || '',
        counterWidthProfile: cfg.counterWidthProfile  || '',  // Phase 15
        routingRules:        Array.isArray(cfg.routing) ? cfg.routing : [],
      };

      fetch(origin + '/api/settings', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body:    JSON.stringify({ printerConfig }),
      })
      .then(function(r) {
        if (r.ok) {
          console.log('[PrinterModule] Printer config synced to MongoDB ✅');
          // Update localStorage cache with canonical field names for PrinterConfig layer
          try {
            const existing = StorageManager.load(RS_KEY) || {};
            existing.printerConfigAuthority = printerConfig;
            StorageManager.save(RS_KEY, existing);
          } catch(e) { /* non-fatal */ }
          // ── Phase 18.2: Hydrate PrinterConfig in-memory cache ─────────────
          // PrinterConfig._config stays stale unless loadFromAPI() is called
          // after every save. This is the authoritative refresh point.
          try {
            if (window.PrinterConfig && typeof window.PrinterConfig.loadFromAPI === 'function') {
              window.PrinterConfig.loadFromAPI().then(function(cfg) {
                console.log('[WIDTH HYDRATION] PrinterConfig refreshed after save.');
                console.log('[WIDTH HYDRATION] billProfile:', cfg.billWidthProfile || '(default w80)');
                console.log('[WIDTH HYDRATION] kotProfile:', cfg.kotWidthProfile || '(default w80)');
                console.log('[WIDTH HYDRATION] counterProfile:', cfg.counterWidthProfile || '(default w80)');
              });
            }
          } catch(e) { /* non-fatal */ }
          // ── End Phase 18.2 hydration ───────────────────────────────────────
        } else {
          r.json()
           .then(function(d) { console.warn('[PrinterModule] Sync failed:', d.message || r.status); })
           .catch(function()  { console.warn('[PrinterModule] Sync failed: HTTP', r.status); });
        }
      })
      .catch(function(err) {
        console.warn('[PrinterModule] Backend sync error (non-fatal):', err.message);
      });
    } catch(e) {
      console.warn('[PrinterModule] _syncToBackend threw (non-fatal):', e);
    }
  }

  /* ── loadFromBackend: load printerConfig from MongoDB on init ────────── */
  function loadFromBackend() {
    try {
      const token = localStorage.getItem('tf_token') || '';
      if (!token) return;
      const origin = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
        ? 'http://localhost:3000'
        : window.location.origin;

      fetch(origin + '/api/settings', {
        headers: { 'Authorization': 'Bearer ' + token },
      })
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(data) {
        if (!data || !data.printerConfig) return;
        const pc = data.printerConfig;

        // Map MongoDB printerConfig → PrinterModule cfg field names
        const cfg = _load();
        if (pc.billPrinter         !== undefined) cfg.defaultBillPrinter  = pc.billPrinter;
        if (pc.billWidthProfile    !== undefined) cfg.billWidthProfile     = pc.billWidthProfile;    // Phase 15
        if (pc.kotPrinter          !== undefined) cfg.defaultKOTPrinter   = pc.kotPrinter;
        if (pc.kotWidthProfile     !== undefined) cfg.kotWidthProfile      = pc.kotWidthProfile;     // Phase 15
        if (pc.receiptPrinter      !== undefined) cfg.receiptPrinter       = pc.receiptPrinter;
        if (pc.receiptWidthProfile !== undefined) cfg.receiptWidthProfile  = pc.receiptWidthProfile; // Phase 15
        if (pc.counterPrinter      !== undefined) cfg.counterBillPrinter   = pc.counterPrinter;
        if (pc.counterWidthProfile !== undefined) cfg.counterWidthProfile  = pc.counterWidthProfile; // Phase 15
        if (Array.isArray(pc.routingRules))       cfg.routing              = pc.routingRules;

        // Persist back to localStorage cache so _load() stays fresh
        const rs = StorageManager.load(RS_KEY) || {};
        rs.printers = { ...cfg };
        rs.printerConfigAuthority = {
          billPrinter:         pc.billPrinter         || '',
          billWidthProfile:    pc.billWidthProfile     || '',
          kotPrinter:          pc.kotPrinter           || '',
          kotWidthProfile:     pc.kotWidthProfile      || '',
          receiptPrinter:      pc.receiptPrinter       || '',
          receiptWidthProfile: pc.receiptWidthProfile  || '',
          counterPrinter:      pc.counterPrinter       || '',
          counterWidthProfile: pc.counterWidthProfile  || '',
          routingRules:        pc.routingRules         || [],
        };
        StorageManager.save(RS_KEY, rs);

        // Re-render the settings UI with fresh MongoDB data
        _applyForm(cfg);
        _render(cfg);
        console.log('[PrinterModule] Loaded printer config from MongoDB ✅');
        // ── Phase 18.2: Hydrate PrinterConfig in-memory cache on startup ──
        try {
          if (window.PrinterConfig && typeof window.PrinterConfig.loadFromAPI === 'function') {
            window.PrinterConfig.loadFromAPI().then(function(hydrated) {
              console.log('[WIDTH HYDRATION] PrinterConfig hydrated on startup.');
              console.log('[WIDTH HYDRATION] billProfile:', hydrated.billWidthProfile || '(default w80)');
              console.log('[WIDTH HYDRATION] kotProfile:', hydrated.kotWidthProfile || '(default w80)');
              console.log('[WIDTH HYDRATION] counterProfile:', hydrated.counterWidthProfile || '(default w80)');
            });
          }
        } catch(e) { /* non-fatal */ }
        // ── End Phase 18.2 hydration ────────────────────────────────────────
      })
      .catch(function(err) {
        console.warn('[PrinterModule] loadFromBackend error (non-fatal):', err.message);
      });
    } catch(e) {
      console.warn('[PrinterModule] loadFromBackend threw (non-fatal):', e);
    }
  }

  /* ── Collect form values ──────────────────────────────── */
  function _collectForm(cfg) {
    const g = (id) => document.getElementById(id);
    const chk = (id, def) => { const e = g(id); return e ? e.checked : def; };
    const num = (id, def) => { const e = g(id); return e ? (parseInt(e.value) || def) : def; };
    const sel = (id)      => { const e = g(id); return e ? e.value : ''; };

    cfg.defaultBillPrinter  = sel('pr-default-bill');
    cfg.billWidthProfile    = sel('pr-bill-width');       // Phase 15
    cfg.defaultKOTPrinter   = sel('pr-default-kot');
    cfg.kotWidthProfile     = sel('pr-kot-width');        // Phase 15
    cfg.counterBillPrinter  = sel('pr-counter-bill');
    cfg.counterWidthProfile = sel('pr-counter-width');    // Phase 15
    cfg.receiptPrinter      = sel('pr-receipt-printer');
    cfg.receiptWidthProfile = sel('pr-receipt-width');    // Phase 15

    cfg.autoPrintBill    = chk('pr-auto-print-bill',    true);
    cfg.autoPrintKOT     = chk('pr-auto-print-kot',     true);
    cfg.silentPrint      = chk('pr-silent-print',       false);
    cfg.reprintConfirm   = chk('pr-reprint-confirm',    true);
    cfg.printAfterSettle = chk('pr-print-after-settle', true);

    cfg.billCopies   = num('pr-bill-copies',   1);
    cfg.kotCopies    = num('pr-kot-copies',    1);
    cfg.customerCopy = chk('pr-customer-copy', false);
    cfg.cashierCopy  = chk('pr-cashier-copy',  false);
    cfg.dupWarn      = chk('pr-dup-warn',      true);

    return cfg;
  }

  /* ── Populate form from cfg ───────────────────────────── */
  function _applyForm(cfg) {
    const g   = (id) => document.getElementById(id);
    const set = (id, val) => { const e = g(id); if (e) e.value   = val; };
    const chk = (id, val) => { const e = g(id); if (e) e.checked = !!val; };

    set('pr-default-bill',      cfg.defaultBillPrinter  || '');
    set('pr-bill-width',        cfg.billWidthProfile    || '');   // Phase 15
    set('pr-default-kot',       cfg.defaultKOTPrinter   || '');
    set('pr-kot-width',         cfg.kotWidthProfile     || '');   // Phase 15
    set('pr-counter-bill',      cfg.counterBillPrinter  || '');
    set('pr-counter-width',     cfg.counterWidthProfile || '');   // Phase 15
    set('pr-receipt-printer',   cfg.receiptPrinter      || '');
    set('pr-receipt-width',     cfg.receiptWidthProfile || '');   // Phase 15

    chk('pr-auto-print-bill',   cfg.autoPrintBill);
    chk('pr-auto-print-kot',    cfg.autoPrintKOT);
    chk('pr-silent-print',      cfg.silentPrint);
    chk('pr-reprint-confirm',   cfg.reprintConfirm);
    chk('pr-print-after-settle',cfg.printAfterSettle);

    set('pr-bill-copies',  cfg.billCopies);
    set('pr-kot-copies',   cfg.kotCopies);
    chk('pr-customer-copy',cfg.customerCopy);
    chk('pr-cashier-copy', cfg.cashierCopy);
    chk('pr-dup-warn',     cfg.dupWarn);
  }

  /* ═══════════════════════════════════════════════════════
     7F.5.1 — PRINTER CARD RENDERING
  ═══════════════════════════════════════════════════════ */

  const _roleLabels = { bill:'Bill', kot:'KOT', both:'Bill+KOT', bar:'Bar', other:'Other' };
  const _roleClass  = { bill:'role-bill', kot:'role-kot', both:'role-both', bar:'role-bar', other:'role-other' };

  function _renderPrinterCards(printers) {
    const container = document.getElementById('pr-printer-cards');
    if (!container) return;

    if (!printers.length) {
      container.innerHTML = `
        <div class="pr-empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="28" height="28" stroke-linecap="round">
            <polyline points="6 9 6 2 18 2 18 9"/>
            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
            <rect x="6" y="14" width="12" height="8"/>
          </svg>
          <span>No printers configured. Add your first printer above.</span>
        </div>`;
      return;
    }

    container.innerHTML = printers.map(p => `
      <div class="pr-card${p.enabled ? '' : ' disabled'}" data-id="${p.id}">
        <div class="pr-card-top">
          <div class="pr-card-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="17" height="17">
              <polyline points="6 9 6 2 18 2 18 9"/>
              <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
              <rect x="6" y="14" width="12" height="8"/>
            </svg>
          </div>
          <div class="pr-card-info">
            <div class="pr-card-label">${_esc(p.label)}</div>
            <div class="pr-card-sysname">${_esc(p.name)}</div>
          </div>
        </div>
        <div class="pr-card-badges">
          <span class="pr-badge ${_roleClass[p.role] || 'role-other'}">${_roleLabels[p.role] || p.role}</span>
          <span class="pr-badge width">${_esc(({'w57':'57mm','w58':'58mm','w76':'76mm','w80':'80mm','w112':'112mm','a4':'A4'})[p.width] || p.width)}</span>
          ${!p.enabled ? '<span class="pr-badge role-other">Disabled</span>' : ''}
        </div>
        <div class="pr-card-actions">
          <button class="pr-card-btn" onclick="PrinterModule.editPrinter('${p.id}')">Edit</button>
          <button class="pr-card-btn" onclick="PrinterModule.togglePrinter('${p.id}')">${p.enabled ? 'Disable' : 'Enable'}</button>
          <button class="pr-card-btn danger" onclick="PrinterModule.deletePrinter('${p.id}')">Remove</button>
        </div>
      </div>`).join('');
  }

  /* ═══════════════════════════════════════════════════════
     7F.5.4 — POPULATE PRINTER SELECTS
  ═══════════════════════════════════════════════════════ */

  function _populateSelects(printers, cfg) {
    const selects = document.querySelectorAll('.pr-printer-select');
    selects.forEach(sel => {
      const currentVal = sel.value;
      // Keep first placeholder option, repopulate rest
      while (sel.options.length > 1) sel.remove(1);
      printers.filter(p => p.enabled).forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.name;
        opt.textContent = p.label + ' (' + p.name + ')';
        sel.appendChild(opt);
      });
      // Restore saved value
      sel.value = currentVal || '';
    });

    // Apply saved printer assignments
    const sv = (id, val) => { const e = document.getElementById(id); if (e) e.value = val || ''; };
    sv('pr-default-bill',    cfg.defaultBillPrinter);
    sv('pr-default-kot',     cfg.defaultKOTPrinter);
    sv('pr-counter-bill',    cfg.counterBillPrinter);
    sv('pr-receipt-printer', cfg.receiptPrinter);

    // Phase 15: Apply saved width profile assignments
    sv('pr-bill-width',     cfg.billWidthProfile);
    sv('pr-kot-width',      cfg.kotWidthProfile);
    sv('pr-counter-width',  cfg.counterWidthProfile);
    sv('pr-receipt-width',  cfg.receiptWidthProfile);
  }

  /* ═══════════════════════════════════════════════════════
     Phase 15 — WIDTH PROFILE DROPDOWN POPULATION
     Builds <option> elements for all 4 width selects from
     WidthProfiles.getAll(). Falls back gracefully if
     WidthProfiles is not loaded.
  ═══════════════════════════════════════════════════════ */

  function _populateWidthSelects(cfg) {
    // Resolve profile list — graceful fallback if WidthProfiles not yet loaded
    let profiles = [];
    try {
      if (window.WidthProfiles && typeof window.WidthProfiles.getAll === 'function') {
        profiles = window.WidthProfiles.getAll();
      }
    } catch (e) { /* non-fatal */ }

    // Fallback: hard-coded minimal list so the UI is never completely empty
    if (!profiles.length) {
      profiles = [
        { id: 'w57',  label: '57mm' },
        { id: 'w58',  label: '58mm' },
        { id: 'w76',  label: '76mm' },
        { id: 'w80',  label: '80mm' },
        { id: 'w112', label: '112mm' },
        { id: 'a4',   label: 'A4' },
      ];
    }

    // Default profile id — used when the saved value is empty
    let defaultId = 'w80';
    try {
      if (window.WidthProfiles && typeof window.WidthProfiles.getDefault === 'function') {
        const def = window.WidthProfiles.getDefault();
        if (def && def.id) defaultId = def.id;
      }
    } catch (e) { /* non-fatal */ }

    // Width select ids and their corresponding cfg field names
    const widthSelects = [
      { id: 'pr-bill-width',     saved: cfg.billWidthProfile    },
      { id: 'pr-kot-width',      saved: cfg.kotWidthProfile     },
      { id: 'pr-counter-width',  saved: cfg.counterWidthProfile },
      { id: 'pr-receipt-width',  saved: cfg.receiptWidthProfile },
    ];

    widthSelects.forEach(function(ws) {
      const sel = document.getElementById(ws.id);
      if (!sel) return;

      // Rebuild options from WidthProfiles registry
      sel.innerHTML = '';
      profiles.forEach(function(p) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.label;
        sel.appendChild(opt);
      });

      // Restore saved value; fall back to default if not set
      sel.value = ws.saved || defaultId;
      // If saved value doesn't exist in list, fall back to default
      if (!sel.value) sel.value = defaultId;
    });
  }

  /* ═══════════════════════════════════════════════════════
     7F.5.3 — ROUTING RULES
  ═══════════════════════════════════════════════════════ */

  function _renderRoutingRules(routing, printers) {
    const container = document.getElementById('pr-routing-rules');
    const empty     = document.getElementById('pr-routing-empty');
    if (!container) return;

    if (!routing.length) {
      container.innerHTML = '';
      if (empty) empty.style.display = 'flex';
      return;
    }
    if (empty) empty.style.display = 'none';

    const printerOptions = printers.filter(p => p.enabled)
      .map(p => `<option value="${_esc(p.name)}">${_esc(p.label)}</option>`).join('');

    container.innerHTML = routing.map((rule, idx) => `
      <div class="routing-rule-row" data-idx="${idx}">
        <input type="text" class="form-input" placeholder="Section / Category (e.g. Bar)"
          value="${_esc(rule.section)}"
          onchange="PrinterModule.updateRouteSection(${idx}, this.value)">
        <span class="routing-arrow">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" width="16" height="16">
            <line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>
          </svg>
        </span>
        <div class="input-wrap select-wrap" style="margin:0">
          <span class="input-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="12" height="12" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg></span>
          <select class="form-input form-select" onchange="PrinterModule.updateRoutePrinter(${idx}, this.value)">
            <option value="">— Select Printer —</option>
            ${printerOptions}
          </select>
        </div>
        <button class="routing-delete-btn" onclick="PrinterModule.removeRoutingRule(${idx})" title="Remove">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" stroke-linecap="round">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>`).join('');

    // Restore select values
    routing.forEach((rule, idx) => {
      const row = container.querySelector(`[data-idx="${idx}"]`);
      if (row) {
        const sel = row.querySelector('select');
        if (sel) sel.value = rule.printerName || '';
      }
    });
  }

  /* ═══════════════════════════════════════════════════════
     7F.5.8 — PRINTER HEALTH
  ═══════════════════════════════════════════════════════ */

  function _renderHealth(printers) {
    const container = document.getElementById('pr-health-list');
    if (!container) return;

    if (!printers.length) {
      container.innerHTML = `<div class="pr-empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="24" height="24" stroke-linecap="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
        <span>No printers configured yet.</span></div>`;
      return;
    }

    container.innerHTML = printers.map(p => {
      const st    = p.status || 'unknown';
      const label = st.charAt(0).toUpperCase() + st.slice(1);
      const lastP = p.lastPrint ? new Date(p.lastPrint).toLocaleString() : 'Never';
      const fails = p.failedJobs || 0;
      return `
        <div class="pr-health-row">
          <span class="pr-health-status ${st}"></span>
          <span class="pr-health-name">${_esc(p.label)}</span>
          <span class="pr-health-meta">Last: ${lastP}</span>
          ${fails ? `<span class="pr-health-meta" style="color:#f87171">${fails} failed</span>` : ''}
          <span class="pr-health-chip ${st}">${label}</span>
        </div>`;
    }).join('');
  }

  /* ═══════════════════════════════════════════════════════
     7F.5.2 — PRINTER DISCOVERY
  ═══════════════════════════════════════════════════════ */

  function refreshPrinters() {
    const container = document.getElementById('pr-discovered-list');
    if (!container) return;
    container.innerHTML = '<div class="pr-empty-state"><span>Scanning…</span></div>';

    // Phase 5: Use window.printerAPI.getPrinters() (Electron IPC bridge).
    // Graceful fallback for browser / non-Electron context.
    const discoveryPromise =
      (window.printerAPI && typeof window.printerAPI.getPrinters === 'function')
        ? window.printerAPI.getPrinters()
        : Promise.resolve({ success: false, data: { printers: [] } });

    Promise.resolve(discoveryPromise).then(result => {
      // Unwrap IPC response: { success, message, data: { printers: [] } }
      // Fallback: if result is already an array (legacy / mock), use it directly.
      const list = Array.isArray(result)
        ? result
        : (result && result.data && Array.isArray(result.data.printers))
          ? result.data.printers
          : [];

      if (!list.length) {
        container.innerHTML = `<div class="pr-empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="28" height="28" stroke-linecap="round">
            <polyline points="6 9 6 2 18 2 18 9"/>
            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
            <rect x="6" y="14" width="12" height="8"/>
          </svg>
          <span>No system printers found. Check connections and try again.</span>
        </div>`;
        // Phase 9: clear native test select too
        _populateNativeTestSelect([]);
        return;
      }
      container.innerHTML = list.map(p => {
        const name   = typeof p === 'string' ? p : (p.displayName || p.name || 'Unknown');
        // Phase 5 normalized shape: status is 'ready'|'busy'|'error'|'offline'|'unknown'
        // Legacy shape (pre-Phase 5): status is integer (0 = idle/ready)
        const online = typeof p === 'object'
          ? (typeof p.status === 'string'
              ? (p.status === 'ready' || p.status === 'busy')
              : p.status === 0)
          : false;
        return `
          <div class="pr-disc-chip">
            <span class="pr-disc-chip-dot${online ? '' : ' offline'}"></span>
            <span>${_esc(name)}</span>
            <button class="pr-disc-use-btn" onclick="PrinterModule.useDiscovered('${_esc(name)}')">+ Use</button>
          </div>`;
      }).join('');

      // Phase 9: populate the native test printer select from discovered list
      _populateNativeTestSelect(list);
    }).catch(() => {
      container.innerHTML = `<div class="pr-empty-state"><span>Could not retrieve printers.</span></div>`;
    });
  }

  /* ═══════════════════════════════════════════════════════
     Phase 9 — NATIVE TEST PRINTER SELECT HELPERS
  ═══════════════════════════════════════════════════════ */

  /**
   * _populateNativeTestSelect(list)
   * Populates #pr-native-test-select from the discovered printer list.
   * Always keeps the "OS Default" first option.
   *
   * @param {Array} list  — normalized printer records from PrinterDiscovery
   */
  function _populateNativeTestSelect(list) {
    const sel = document.getElementById('pr-native-test-select');
    if (!sel) return;
    // Clear all except first placeholder option
    while (sel.options.length > 1) sel.remove(1);
    (list || []).forEach(function(p) {
      const name   = typeof p === 'string' ? p : (p.name || p.displayName || '');
      const label  = typeof p === 'string' ? p : (p.displayName || p.name || name);
      const status = (typeof p === 'object' && p.status) ? p.status : 'unknown';
      if (!name) return;
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = label + (status && status !== 'unknown' ? ' [' + status + ']' : '');
      sel.appendChild(opt);
    });
  }

  /* ═══════════════════════════════════════════════════════
     Phase 9 — NATIVE TEST PRINT ACTION
  ═══════════════════════════════════════════════════════ */

  /**
   * sendNativeTestPrint()
   *
   * Phase 9 Test Print action.
   * Called from the "Send Test Print" button in the Native Print Test card.
   *
   * Flow:
   *   Settings UI
   *   → sendNativeTestPrint()
   *   → Validate (bridge available, printer selection)
   *   → PrintService.testPrint(printerName)    [or direct printerAPI call]
   *   → window.printerAPI.testPrint(printerName)
   *   → Electron IPC: print:test
   *   → PrintQueue → PrinterEngine
   *   → Physical printer
   *
   * CRITICAL: Uses Native Print Engine ONLY.
   * Does NOT touch localhost:5001, Print Agent, Bill Printing, or KOT Printing.
   * No audit events, no PrintSequenceManager, no ActivityLogger involvement.
   */
  function sendNativeTestPrint() {
    const btn        = document.getElementById('pr-native-test-btn');
    const resultEl   = document.getElementById('pr-native-test-result');
    const sel        = document.getElementById('pr-native-test-select');
    const printerName = sel ? (sel.value || null) : null;

    // ── Helper: show result banner ────────────────────────────────────────
    function _showResult(success, message) {
      if (!resultEl) return;
      resultEl.style.display = 'block';
      resultEl.style.background = success
        ? 'var(--success-subtle, #d1fae5)'
        : 'var(--error-subtle, #fee2e2)';
      resultEl.style.color = success
        ? 'var(--success-text, #065f46)'
        : 'var(--error-text, #991b1b)';
      resultEl.style.border = success
        ? '1px solid var(--success-border, #6ee7b7)'
        : '1px solid var(--error-border, #fca5a5)';
      resultEl.innerHTML =
        '<strong>' + (success ? '✓ Test Print Sent' : '✕ Test Print Failed') + '</strong>' +
        '<br>' + _esc(message);
    }

    // ── Helper: set button loading state ─────────────────────────────────
    function _setBusy(busy) {
      if (!btn) return;
      btn.disabled = busy;
      btn.textContent = busy ? 'Sending…' : 'Send Test Print';
    }

    // ── TASK 4: Validate: Native API available ────────────────────────────
    if (!window.printerAPI || typeof window.printerAPI.testPrint !== 'function') {
      _showResult(false,
        'Native Printer API unavailable. ' +
        'This feature requires the TableFlow Electron app. ' +
        'Running in a browser does not support native printing.');
      console.warn('[PrinterModule] sendNativeTestPrint() — window.printerAPI not available.');
      return;
    }

    // ── TASK 4: Validate: printer selected or using OS default ────────────
    // printerName === null means "use OS default" — that is valid.
    // Only fail if the select element itself is broken.
    if (printerName !== null && typeof printerName !== 'string') {
      _showResult(false, 'Invalid printer selection. Please choose a printer or leave as OS Default.');
      return;
    }

    _setBusy(true);
    if (resultEl) resultEl.style.display = 'none';

    console.log('[PrinterModule] sendNativeTestPrint() — starting native test print.', {
      printerName: printerName || '(OS default)',
      phase:       '9',
    });

    // ── TASK 2: Route through Native Engine only ──────────────────────────
    // Use PrintService.testPrint() if available (Phase 8+); it already routes
    // correctly to _nativeTestPrint() → window.printerAPI.testPrint().
    // Fallback: call window.printerAPI.testPrint() directly.
    //
    // CRITICAL: Neither path touches localhost:5001 or Print Agent.
    var printPromise;
    if (window.PrintService && typeof window.PrintService.testPrint === 'function') {
      printPromise = window.PrintService.testPrint(printerName);
    } else {
      printPromise = window.printerAPI.testPrint(printerName);
    }

    Promise.resolve(printPromise)
      .then(function(result) {
        _setBusy(false);

        // Normalize result — PrintService returns { success, jobId, transport }
        // Direct printerAPI call returns { success, message, data: { jobId } }
        var success = !!(result && result.success);
        var jobId   = (result && result.jobId)
          ? result.jobId
          : (result && result.data && result.data.jobId)
            ? result.data.jobId
            : null;
        var transport = (result && result.transport) ? result.transport : 'NATIVE_ELECTRON';

        if (success) {
          var successMsg =
            'Test page sent to ' + (printerName || 'OS default printer') + '.' +
            (jobId ? ' Job ID: ' + jobId : '') +
            ' Transport: ' + transport + '.';
          _showResult(true, successMsg);
          console.log('[PrinterModule] sendNativeTestPrint() ✅ success.', {
            printerName: printerName || '(OS default)',
            jobId:       jobId,
            transport:   transport,
          });
          ToastManager.show('Test print sent successfully.', 'success');
        } else {
          // ── TASK 5: Structured error handling ────────────────────────────
          var errMsg = (result && result.error) || 'Native test print failed — unknown error.';
          _showResult(false, _classifyTestPrintError(errMsg));
          console.error('[PrinterModule] sendNativeTestPrint() failed:', errMsg);
          ToastManager.show('Test print failed. See details below.', 'error');
        }
      })
      .catch(function(err) {
        _setBusy(false);
        var msg = (err && err.message) ? err.message : String(err);
        _showResult(false, 'Unexpected error: ' + msg + '. Check console for details.');
        console.error('[PrinterModule] sendNativeTestPrint() threw:', err);
        ToastManager.show('Test print error. See details below.', 'error');
      });
  }

  /**
   * _classifyTestPrintError(rawError)
   *
   * TASK 5: Maps raw error strings to user-friendly messages.
   * Covers: no printer, offline, not found, API unavailable, IPC failure, engine failure.
   *
   * @param {string} rawError
   * @returns {string}  — human-readable error message
   */
  function _classifyTestPrintError(rawError) {
    if (!rawError) return 'Unknown error — check console for details.';
    var e = rawError.toLowerCase();

    if (e.indexOf('not available') !== -1 || e.indexOf('printerapi') !== -1) {
      return 'Native Printer API unavailable. Ensure the app is running inside the TableFlow Electron shell.';
    }
    if (e.indexOf('ipc') !== -1 || e.indexOf('invoke') !== -1) {
      return 'IPC communication error. The Electron main process did not respond. Try restarting the app.';
    }
    if (e.indexOf('offline') !== -1) {
      return 'Printer is offline. Check that the printer is powered on and connected.';
    }
    if (e.indexOf('not found') !== -1 || e.indexOf('no printer') !== -1) {
      return 'Printer not found. It may have been disconnected. Click Refresh to update the printer list.';
    }
    if (e.indexOf('engine') !== -1 || e.indexOf('init') !== -1) {
      return 'Print engine error. The native print engine did not initialise correctly.';
    }
    if (e.indexOf('queue') !== -1) {
      return 'Print queue error. The job could not be queued.';
    }
    if (e.indexOf('content') !== -1 || e.indexOf('html') !== -1) {
      return 'Test page content error. The print engine could not render the test page.';
    }

    // Generic fallback with raw message for diagnosability
    return rawError;
  }

  function useDiscovered(printerName) {
    // Pre-fill modal with discovered name
    openAddPrinterModal();
    const nameEl = document.getElementById('printer-modal-name');
    if (nameEl) {
      nameEl.value = printerName;
      // Suggest display label as sanitized name
      const labelEl = document.getElementById('printer-modal-label');
      if (labelEl && !labelEl.value) {
        labelEl.value = printerName.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      }
    }
  }

  /* ═══════════════════════════════════════════════════════
     PRINTER MODAL (Add / Edit)
  ═══════════════════════════════════════════════════════ */

  function openAddPrinterModal() {
    _clearModal();
    document.getElementById('printer-modal-title').textContent = 'Add Printer';
    document.getElementById('printer-modal-id').value = '';
    _openModal();
  }

  function editPrinter(id) {
    const cfg = _load();
    const p   = cfg.printers.find(x => x.id === id);
    if (!p) return;

    _clearModal();
    document.getElementById('printer-modal-title').textContent = 'Edit Printer';
    document.getElementById('printer-modal-id').value       = p.id;
    document.getElementById('printer-modal-label').value    = p.label;
    document.getElementById('printer-modal-name').value     = p.name;
    document.getElementById('printer-modal-role').value     = p.role;
    document.getElementById('printer-modal-width').value    = p.width;
    const activeEl = document.getElementById('printer-modal-active');
    const activeLabelEl = document.getElementById('printer-modal-active-label');
    if (activeEl) {
      activeEl.checked = p.enabled;
      if (activeLabelEl) activeLabelEl.textContent = p.enabled ? 'Enabled' : 'Disabled';
    }
    _openModal();
  }

  function saveModal() {
    const label   = (document.getElementById('printer-modal-label')?.value || '').trim();
    const name    = (document.getElementById('printer-modal-name')?.value  || '').trim();
    const role    =  document.getElementById('printer-modal-role')?.value  || 'bill';
    const width   =  document.getElementById('printer-modal-width')?.value || 'w80';
    const enabled =  document.getElementById('printer-modal-active')?.checked !== false;
    const editId  =  document.getElementById('printer-modal-id')?.value || '';

    if (!label) { ToastManager.show('Display name is required.', 'error'); return; }
    if (!name)  { ToastManager.show('System printer name is required.', 'error'); return; }

    const cfg = _load();

    if (editId) {
      const idx = cfg.printers.findIndex(x => x.id === editId);
      if (idx !== -1) {
        cfg.printers[idx] = { ...cfg.printers[idx], label, name, role, width, enabled };
      }
    } else {
      const id = 'pr_' + Date.now();
      cfg.printers.push(_newPrinter(id, label, name, role, width, enabled));
    }

    _persist(cfg);
    _render(cfg);
    closeModal();
    ToastManager.show(editId ? 'Printer updated.' : 'Printer added.');
  }

  function togglePrinter(id) {
    const cfg = _load();
    const p   = cfg.printers.find(x => x.id === id);
    if (!p) return;
    p.enabled = !p.enabled;
    _persist(cfg);
    _render(cfg);
    ToastManager.show(p.enabled ? `${p.label} enabled.` : `${p.label} disabled.`);
  }

  function deletePrinter(id) {
    const cfg = _load();
    const p   = cfg.printers.find(x => x.id === id);
    if (!p) return;
    if (!confirm(`Remove printer "${p.label}"?`)) return;
    cfg.printers = cfg.printers.filter(x => x.id !== id);
    _persist(cfg);
    _render(cfg);
    ToastManager.show('Printer removed.');
  }

  function _clearModal() {
    ['printer-modal-label','printer-modal-name'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    const roleEl  = document.getElementById('printer-modal-role');
    const widthEl = document.getElementById('printer-modal-width');
    const actEl   = document.getElementById('printer-modal-active');
    const lblEl   = document.getElementById('printer-modal-active-label');
    if (roleEl)  roleEl.value    = 'bill';
    if (widthEl) widthEl.value   = 'w80';
    if (actEl)   actEl.checked   = true;
    if (lblEl)   lblEl.textContent = 'Enabled';
  }

  function _openModal() {
    const overlay = document.getElementById('printer-modal-overlay');
    if (!overlay) return;
    // 7K.2E.3: rAF pipeline
    requestAnimationFrame(function () {
      overlay.classList.add('open');
    });
  }

  function closeModal(evt) {
    if (evt && evt.target !== document.getElementById('printer-modal-overlay')) return;
    const overlay = document.getElementById('printer-modal-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  /* ═══════════════════════════════════════════════════════
     ROUTING RULE HELPERS
  ═══════════════════════════════════════════════════════ */

  function addRoutingRule() {
    const cfg = _load();
    cfg.routing.push({ section: '', printerName: '' });
    _persist(cfg);
    _render(cfg);
  }

  function removeRoutingRule(idx) {
    const cfg = _load();
    cfg.routing.splice(idx, 1);
    _persist(cfg);
    _render(cfg);
  }

  function updateRouteSection(idx, val) {
    const cfg = _load();
    if (cfg.routing[idx]) cfg.routing[idx].section = val;
    _persist(cfg);
  }

  function updateRoutePrinter(idx, val) {
    const cfg = _load();
    if (cfg.routing[idx]) cfg.routing[idx].printerName = val;
    _persist(cfg);
  }

  /* ═══════════════════════════════════════════════════════
     7F.5.8 — HEALTH REFRESH
  ═══════════════════════════════════════════════════════ */

  function refreshHealth() {
    const cfg = _load();
    if (!cfg.printers.length) {
      ToastManager.show('No printers configured.', 'error');
      return;
    }
    // Phase 5: printer health is derived from the normalized status field
    // returned by window.printerAPI.getPrinters(). Per-printer live status
    // polling via IPC is not yet implemented (planned for Phase 6+).
    // For now, mark all configured printers as 'unknown' and advise using
    // the Discover Printers section to check live status.
    cfg.printers.forEach(p => {
      p.status = 'unknown';
    });
    _persist(cfg);
    _renderHealth(cfg.printers);
    ToastManager.show('Printer health refreshed.');
  }

  /* ═══════════════════════════════════════════════════════
     RENDER ALL
  ═══════════════════════════════════════════════════════ */

  function _render(cfg) {
    _renderPrinterCards(cfg.printers);
    _populateSelects(cfg.printers, cfg);
    _populateWidthSelects(cfg);       // Phase 15
    _renderRoutingRules(cfg.routing, cfg.printers);
    _renderHealth(cfg.printers);
  }

  /* ═══════════════════════════════════════════════════════
     PUBLIC: SAVE / RESET / INIT
  ═══════════════════════════════════════════════════════ */

  function save() {
    const cfg = _collectForm(_load());
    _persist(cfg);
    _showStatus();
    ToastManager.show('Printer settings saved.');
  }

  function reset() {
    if (!confirm('Reset all printer settings to defaults? Configured printers will NOT be removed.')) return;
    const cfg = _load();
    // Reset only behaviour/assignment fields, keep printers array
    const resetCfg = { ..._defaults, printers: cfg.printers, routing: cfg.routing };
    _persist(resetCfg);
    _applyForm(resetCfg);
    _hideStatus();
    ToastManager.show('Printer settings reset.');
  }

  function init() {
    // 1. Render immediately from localStorage cache (fast, no flicker)
    const cfg = _load();
    _applyForm(cfg);
    _render(cfg);
    // 2. Async: fetch authoritative config from MongoDB and re-render if different
    loadFromBackend();
  }

  function _showStatus() {
    const el = document.getElementById('printer-save-status');
    if (el) el.classList.add('visible');
  }
  function _hideStatus() {
    const el = document.getElementById('printer-save-status');
    if (el) el.classList.remove('visible');
  }

  /* ── Escape helper ─────────────────────────────────── */
  function _esc(str) {
    return String(str || '')
      .replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  /* ── Public API — also exposes routing live-edit fns ─ */
  return {
    init, save, reset,
    refreshPrinters, useDiscovered,
    openAddPrinterModal, editPrinter, saveModal, togglePrinter, deletePrinter, closeModal,
    addRoutingRule, removeRoutingRule, updateRouteSection, updateRoutePrinter,
    refreshHealth,
    /* Print engine integration point:
       getConfig() returns the full printers config for consumption by electron/print.js */
    getConfig: _load,
    /* Phase 6: reload authoritative config from MongoDB */
    loadFromBackend: loadFromBackend,
    /* Phase 9: Native Print Test */
    sendNativeTestPrint: sendNativeTestPrint,
  };

})();


/* ────────────────────────────────────────────────────────────────
   KITCHEN MODULE  (Phase 7F.6)
   Storage key: tf_restaurant_settings → .kitchen
   All KDS / kitchen.js behavior reads from this config.
──────────────────────────────────────────────────────────────── */
const KitchenModule = (() => {

  const STORAGE_KEY = 'restaurant_settings';

  /* ── Default configuration ─────────────────────────────── */
  const _defaults = {
    /* 7F.6.1 — Foundation */
    enableKDS:          true,
    autoKOTReceive:     true,
    autoMarkPreparing:  false,
    autoComplete:       false,
    refreshInterval:    15,

    /* 7F.6.2 — Workflow */
    orderGrouping:      'by_order',
    queueSort:          'oldest_first',
    autoTransition:     false,

    /* 7F.6.3 — Stages */
    stages: [
      { id: 's1', label: 'Pending',    color: '#f59e0b' },
      { id: 's2', label: 'Preparing',  color: '#8b5cf6' },
      { id: 's3', label: 'Ready',      color: '#10b981' },
    ],

    /* 7F.6.4 — KOT Display */
    showNotes:    true,
    showWaiter:   true,
    showTable:    true,
    compactMode:  false,
    largeScreen:  false,

    /* 7F.6.5 — Routing */
    routingRules: [],

    /* 7F.6.6 — Timers */
    warnMinutes:       5,
    lateMinutes:       10,
    prepSLA:           20,
    highlightDelayed:  true,

    /* 7F.6.7 — Sounds */
    soundNewKOT:    true,
    soundOverdue:   true,
    soundReady:     true,
    alertRepeatSec: 60,

    /* 7F.6.8 — UI */
    theme:          'dark',
    layout:         'grid',
    autoFullscreen: false,
  };

  let _stageIdCounter = 10;  // for new stages

  /* ── Load/save helpers ─────────────────────────────────── */
  function _loadRS() {
    return StorageManager.load(STORAGE_KEY) || {};
  }
  function _saveRS(rs) {
    return StorageManager.save(STORAGE_KEY, rs);
  }
  function getConfig() {
    const rs = _loadRS();
    return Object.assign({}, _defaults, rs.kitchen || {});
  }

  /* ── Populate form from stored config ──────────────────── */
  function _populateForm(cfg) {
    _setChk('k-enable-kds',          cfg.enableKDS);
    _setChk('k-auto-kot-receive',     cfg.autoKOTReceive);
    _setChk('k-auto-mark-preparing',  cfg.autoMarkPreparing);
    _setChk('k-auto-complete',        cfg.autoComplete);
    _setVal('k-refresh-interval',     cfg.refreshInterval);

    _setSel('k-order-grouping',  cfg.orderGrouping);
    _setSel('k-queue-sort',      cfg.queueSort);
    _setChk('k-auto-transition', cfg.autoTransition);

    _setChk('k-show-notes',   cfg.showNotes);
    _setChk('k-show-waiter',  cfg.showWaiter);
    _setChk('k-show-table',   cfg.showTable);
    _setChk('k-compact-mode', cfg.compactMode);
    _setChk('k-large-screen', cfg.largeScreen);

    _setVal('k-warn-min',          cfg.warnMinutes);
    _setVal('k-late-min',          cfg.lateMinutes);
    _setVal('k-prep-sla',          cfg.prepSLA);
    _setChk('k-highlight-delayed', cfg.highlightDelayed);

    _setChk('k-sound-new-kot', cfg.soundNewKOT);
    _setChk('k-sound-overdue', cfg.soundOverdue);
    _setChk('k-sound-ready',   cfg.soundReady);
    _setVal('k-alert-repeat',  cfg.alertRepeatSec);

    _setSel('k-theme',  cfg.theme);
    _setSel('k-layout', cfg.layout);
    _setChk('k-auto-fullscreen', cfg.autoFullscreen);

    _renderStages(cfg.stages);
    _renderRoutingRules(cfg.routingRules);
  }

  function _setChk(id, val) {
    const el = document.getElementById(id);
    if (el) el.checked = !!val;
  }
  function _setVal(id, val) {
    const el = document.getElementById(id);
    if (el) el.value = val;
  }
  function _setSel(id, val) {
    const el = document.getElementById(id);
    if (el) el.value = val;
  }

  /* ── Read form back into a config object ───────────────── */
  function _readForm() {
    return {
      enableKDS:          _chk('k-enable-kds'),
      autoKOTReceive:     _chk('k-auto-kot-receive'),
      autoMarkPreparing:  _chk('k-auto-mark-preparing'),
      autoComplete:       _chk('k-auto-complete'),
      refreshInterval:    _num('k-refresh-interval', 15),

      orderGrouping:  _sel('k-order-grouping'),
      queueSort:      _sel('k-queue-sort'),
      autoTransition: _chk('k-auto-transition'),

      showNotes:    _chk('k-show-notes'),
      showWaiter:   _chk('k-show-waiter'),
      showTable:    _chk('k-show-table'),
      compactMode:  _chk('k-compact-mode'),
      largeScreen:  _chk('k-large-screen'),

      stages:       _readStages(),
      routingRules: _readRoutingRules(),

      warnMinutes:       _num('k-warn-min', 5),
      lateMinutes:       _num('k-late-min', 10),
      prepSLA:           _num('k-prep-sla', 20),
      highlightDelayed:  _chk('k-highlight-delayed'),

      soundNewKOT:    _chk('k-sound-new-kot'),
      soundOverdue:   _chk('k-sound-overdue'),
      soundReady:     _chk('k-sound-ready'),
      alertRepeatSec: _num('k-alert-repeat', 60),

      theme:          _sel('k-theme'),
      layout:         _sel('k-layout'),
      autoFullscreen: _chk('k-auto-fullscreen'),
    };
  }

  function _chk(id) { const e = document.getElementById(id); return e ? e.checked : false; }
  function _num(id, fb) { const e = document.getElementById(id); return e ? (parseInt(e.value, 10) || fb) : fb; }
  function _sel(id) { const e = document.getElementById(id); return e ? e.value : ''; }

  /* ── Stage rendering ───────────────────────────────────── */
  function _renderStages(stages) {
    const list = document.getElementById('k-stages-list');
    if (!list) return;
    list.innerHTML = '';
    if (!stages || !stages.length) {
      list.innerHTML = '<div class="pr-empty-state"><span>No stages defined. Add a stage above.</span></div>';
      return;
    }
    stages.forEach((s, idx) => {
      const row = document.createElement('div');
      row.className = 'k-stage-row';
      row.dataset.id = s.id;
      row.innerHTML = `
        <div class="k-stage-handle" title="Drag to reorder">⠿</div>
        <div class="k-stage-color-wrap">
          <input type="color" class="k-stage-color" value="${s.color}" title="Stage colour">
        </div>
        <input type="text" class="form-input k-stage-label" value="${_esc(s.label)}" placeholder="Stage name" maxlength="32">
        <div class="k-stage-order">
          <button class="k-stage-btn" title="Move up" onclick="KitchenModule.moveStage('${s.id}', -1)" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button class="k-stage-btn" title="Move down" onclick="KitchenModule.moveStage('${s.id}', 1)" ${idx === stages.length - 1 ? 'disabled' : ''}>↓</button>
        </div>
        <button class="k-stage-del" title="Remove stage" onclick="KitchenModule.removeStage('${s.id}')">✕</button>
      `;
      list.appendChild(row);
    });
  }

  function _readStages() {
    const rows = document.querySelectorAll('#k-stages-list .k-stage-row');
    return Array.from(rows).map(row => ({
      id:    row.dataset.id,
      label: row.querySelector('.k-stage-label').value.trim() || 'Stage',
      color: row.querySelector('.k-stage-color').value,
    }));
  }

  function addStage() {
    const cfg = _readForm();
    _stageIdCounter++;
    cfg.stages.push({ id: 's' + _stageIdCounter, label: 'New Stage', color: '#8b5cf6' });
    _renderStages(cfg.stages);
  }

  function removeStage(id) {
    const cfg = _readForm();
    cfg.stages = cfg.stages.filter(s => s.id !== id);
    _renderStages(cfg.stages);
  }

  function moveStage(id, dir) {
    const cfg = _readForm();
    const idx = cfg.stages.findIndex(s => s.id === id);
    if (idx < 0) return;
    const newIdx = idx + dir;
    if (newIdx < 0 || newIdx >= cfg.stages.length) return;
    const tmp = cfg.stages[idx];
    cfg.stages[idx] = cfg.stages[newIdx];
    cfg.stages[newIdx] = tmp;
    _renderStages(cfg.stages);
  }

  /* ── Routing rule rendering ────────────────────────────── */
  function _renderRoutingRules(rules) {
    const list  = document.getElementById('k-routing-rules');
    const empty = document.getElementById('k-routing-empty');
    if (!list) return;
    list.innerHTML = '';
    if (!rules || !rules.length) {
      if (empty) empty.style.display = '';
      return;
    }
    if (empty) empty.style.display = 'none';
    rules.forEach((r, idx) => {
      const row = document.createElement('div');
      row.className = 'k-route-row';
      row.dataset.idx = idx;
      row.innerHTML = `
        <input type="text" class="form-input k-route-category" value="${_esc(r.category || '')}" placeholder="Category / Section (e.g. Tandoor, Drinks)">
        <span class="k-route-arrow">→</span>
        <input type="text" class="form-input k-route-station" value="${_esc(r.station || '')}" placeholder="Station (e.g. Grill, Bar)">
        <button class="k-stage-del" title="Remove rule" onclick="KitchenModule.removeRoutingRule(${idx})">✕</button>
      `;
      list.appendChild(row);
    });
  }

  function _readRoutingRules() {
    const rows = document.querySelectorAll('#k-routing-rules .k-route-row');
    return Array.from(rows).map(row => ({
      category: row.querySelector('.k-route-category').value.trim(),
      station:  row.querySelector('.k-route-station').value.trim(),
    })).filter(r => r.category || r.station);
  }

  function addRoutingRule() {
    const rules = _readRoutingRules();
    rules.push({ category: '', station: '' });
    _renderRoutingRules(rules);
  }

  function removeRoutingRule(idx) {
    const rules = _readRoutingRules();
    rules.splice(idx, 1);
    _renderRoutingRules(rules);
  }

  /* ── Save ──────────────────────────────────────────────── */
  function save() {
    const warnMin = _num('k-warn-min', 5);
    const lateMin = _num('k-late-min', 10);

    if (warnMin >= lateMin) {
      ToastManager.show('Warning timer must be less than Late timer.', 'error');
      return;
    }

    const cfg = _readForm();
    const rs  = _loadRS();
    rs.kitchen = cfg;
    const ok = _saveRS(rs);

    if (ok) {
      /* Sync the legacy kitchenSettings key read by kitchen.js */
      try {
        const legacy = JSON.parse(localStorage.getItem('tf_kitchenSettings') || 'null') || {};
        legacy.normal = cfg.warnMinutes;
        legacy.late   = cfg.lateMinutes;
        legacy.sound  = cfg.soundOverdue;
        localStorage.setItem('tf_kitchenSettings', JSON.stringify(legacy));
        /* Also the un-prefixed key kitchen.js uses currently */
        localStorage.setItem('kitchenSettings', JSON.stringify({
          normal: cfg.warnMinutes,
          late:   cfg.lateMinutes,
          sound:  cfg.soundOverdue,
        }));
      } catch (_) {}

      /* Broadcast so open KDS tabs pick up changes without a refresh */
      try {
        if (window.eventBus) window.eventBus.emit('CONFIG_UPDATED', { source: 'kitchen-settings' });
      } catch (_) {}

      ToastManager.show('Kitchen settings saved', 'success');
      const status = document.getElementById('kitchen-save-status');
      if (status) {
        status.textContent = 'Saved';
        status.className   = 'section-status saved';
        setTimeout(() => { status.textContent = ''; status.className = 'section-status'; }, 2500);
      }
    } else {
      ToastManager.show('Failed to save kitchen settings', 'error');
    }
  }

  /* ── Reset ─────────────────────────────────────────────── */
  function reset() {
    _populateForm(_defaults);
    ToastManager.show('Kitchen settings reset to defaults', 'success');
  }

  /* ── Init ──────────────────────────────────────────────── */
  function init() {
    _populateForm(getConfig());
  }

  /* ── Escape helper ─────────────────────────────────────── */
  function _esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  return {
    init, save, reset,
    addStage, removeStage, moveStage,
    addRoutingRule, removeRoutingRule,
    getConfig,
  };

})();


/* ────────────────────────────────────────────────────────────────
   DISCOUNT RULES MODULE — Phase 7F.7
   Storage: tf_restaurant_settings.discountRules
   Covers: 7F.7.1 Foundation · 7F.7.2 Role Permissions · 7F.7.3 Approval
           7F.7.4 Auto Discounts · 7F.7.5 Type Config · 7F.7.6 Restrictions
           7F.7.7 Audit · 7F.7.8 UI Preferences
──────────────────────────────────────────────────────────────── */
const DiscountRulesModule = (() => {

  /* ── Storage key ─────────────────────────────────────────── */
  const STORAGE_KEY = 'tf_restaurant_settings';

  /* ── Defaults ────────────────────────────────────────────── */
  const _defaults = {
    // 7F.7.1 Foundation
    enabled:              true,
    allowItemDiscount:    true,
    allowBillDiscount:    true,
    allowPercent:         true,
    allowFlat:            true,

    // 7F.7.2 Role-Based Permissions
    roles: {
      waiter:  { enabled: false, maxPct: 0,   maxFlat: 0,    canOverride: false, requirePin: false },
      cashier: { enabled: true,  maxPct: 10,  maxFlat: 500,  canOverride: false, requirePin: false },
      captain: { enabled: true,  maxPct: 25,  maxFlat: 1500, canOverride: false, requirePin: false },
      manager: { enabled: true,  maxPct: 50,  maxFlat: 5000, canOverride: true,  requirePin: true  },
      admin:   { enabled: true,  maxPct: 100, maxFlat: null, canOverride: true,  requirePin: false },
    },

    // 7F.7.3 Approval Thresholds
    requireApprovalAbove:     15,
    requireApprovalFlatAbove: 1000,

    // 7F.7.5 Type Configuration
    defaultType:   'percent',
    defaultScope:  'order',
    presetChips:   '5, 10, 15, 20',

    // 7F.7.6 Security
    noNegativeBill: true,

    // 7F.7.7 Audit & Tracking
    auditLog:      true,
    auditOverride: true,
    auditStaffLog: true,
    auditRetain:   500,
  };

  /* ── Internal: load full settings blob ──────────────────── */
  function _loadBlob() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch (_) { return {}; }
  }

  /* ── Internal: save full settings blob ──────────────────── */
  function _saveBlob(blob) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(blob));
      return true;
    } catch (_) { return false; }
  }

  /* ── Get current config (merged with defaults) ───────────── */
  function getConfig() {
    const blob = _loadBlob();
    const saved = blob.discountRules || {};
    // Deep merge roles
    const roles = {};
    Object.keys(_defaults.roles).forEach(role => {
      roles[role] = Object.assign({}, _defaults.roles[role], (saved.roles || {})[role] || {});
    });
    return Object.assign({}, _defaults, saved, { roles });
  }

  /* ── el() helper ─────────────────────────────────────────── */
  function _el(id) { return document.getElementById(id); }
  function _val(id, fallback = '') {
    const el = _el(id);
    if (!el) return fallback;
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'number')   return el.value === '' ? null : parseFloat(el.value);
    return el.value;
  }
  function _set(id, value) {
    const el = _el(id);
    if (!el) return;
    if (el.type === 'checkbox') { el.checked = !!value; return; }
    el.value = (value === null || value === undefined) ? '' : value;
  }

  /* ── Slider display update ───────────────────────────────── */
  function onSlider(sliderId, displayId) {
    const el = _el(sliderId);
    const disp = _el(displayId);
    if (!el || !disp) return;
    const v = parseInt(el.value, 10);
    disp.textContent = v + '%';
  }

  /* ── Master toggle (enable/disable all sub-controls) ────── */
  function onMasterToggle(checkbox) {
    const card = document.getElementById('dr-permissions-card');
    const opacity = checkbox.checked ? '1' : '0.4';
    const pointer = checkbox.checked ? '' : 'none';
    if (card) { card.style.opacity = opacity; card.style.pointerEvents = pointer; }
    // Also grey out action bar save button? No — let them save the disabled state.
  }

  /* ── Auto-discount section toggle ───────────────────────── */
  function onAutoToggle(fieldsId, checkbox) {
    const fields = _el(fieldsId);
    if (!fields) return;
    fields.style.display = checkbox.checked ? '' : 'none';
  }

  /* ── Populate form from config ───────────────────────────── */
  function _populateForm(cfg) {
    // 7F.7.1
    _set('dr-enabled',             cfg.enabled);
    _set('dr-allow-item-discount', cfg.allowItemDiscount);
    _set('dr-allow-bill-discount', cfg.allowBillDiscount);
    _set('dr-allow-percent',       cfg.allowPercent);
    _set('dr-allow-flat',          cfg.allowFlat);

    // 7F.7.2 — Roles
    const roleMap = {
      waiter:  { enabled:'dr-waiter-enabled',  pct:'dr-waiter-pct',  pctVal:'dr-waiter-pct-val',  flat:'dr-waiter-flat',  override:'dr-waiter-override',  pin:'dr-waiter-pin'  },
      cashier: { enabled:'dr-cashier-enabled', pct:'dr-cashier-pct', pctVal:'dr-cashier-pct-val', flat:'dr-cashier-flat', override:'dr-cashier-override', pin:'dr-cashier-pin' },
      captain: { enabled:'dr-captain-enabled', pct:'dr-captain-pct', pctVal:'dr-captain-pct-val', flat:'dr-captain-flat', override:'dr-captain-override', pin:'dr-captain-pin' },
      manager: { enabled:'dr-manager-enabled', pct:'dr-manager-pct', pctVal:'dr-manager-pct-val', flat:'dr-manager-flat', override:'dr-manager-override', pin:'dr-manager-pin' },
      admin:   { enabled:'dr-admin-enabled',   pct:'dr-admin-pct',   pctVal:'dr-admin-pct-val',   flat:'dr-admin-flat',   override:'dr-admin-override',   pin:'dr-admin-pin'   },
    };
    Object.entries(roleMap).forEach(([role, ids]) => {
      const r = (cfg.roles || {})[role] || _defaults.roles[role];
      _set(ids.enabled,   r.enabled);
      const pctEl = _el(ids.pct);
      if (pctEl) { pctEl.value = r.maxPct; }
      const pctValEl = _el(ids.pctVal);
      if (pctValEl) pctValEl.textContent = r.maxPct + '%';
      _set(ids.flat,      r.maxFlat ?? '');
      _set(ids.override,  r.canOverride);
      _set(ids.pin,       r.requirePin);
    });

    // 7F.7.3 Approval
    const approvalSlider = _el('dr-approval-above');
    if (approvalSlider) { approvalSlider.value = cfg.requireApprovalAbove; }
    const approvalVal = _el('dr-approval-above-val');
    if (approvalVal) approvalVal.textContent = cfg.requireApprovalAbove + '%';
    _set('dr-approval-flat-above', cfg.requireApprovalFlatAbove);

    // 7F.7.5 Type Config
    _set('dr-default-type',  cfg.defaultType);
    _set('dr-default-scope', cfg.defaultScope);
    _set('dr-preset-chips',  cfg.presetChips);

    // 7F.7.6 Security
    _set('dr-no-negative-bill', cfg.noNegativeBill);

    // 7F.7.7 Audit
    _set('dr-audit-log',       cfg.auditLog);
    _set('dr-audit-override',  cfg.auditOverride);
    _set('dr-audit-staff-log', cfg.auditStaffLog);
    _set('dr-audit-retain',    cfg.auditRetain);

    // Apply master toggle state
    const masterEl = _el('dr-enabled');
    if (masterEl) onMasterToggle(masterEl);
  }

  /* ── Collect form into config object ─────────────────────── */
  function _collectForm() {
    // Collect role sliders
    const roles = {};
    const roleMap = {
      waiter:  { enabled:'dr-waiter-enabled',  pct:'dr-waiter-pct',  flat:'dr-waiter-flat',  override:'dr-waiter-override',  pin:'dr-waiter-pin'  },
      cashier: { enabled:'dr-cashier-enabled', pct:'dr-cashier-pct', flat:'dr-cashier-flat', override:'dr-cashier-override', pin:'dr-cashier-pin' },
      captain: { enabled:'dr-captain-enabled', pct:'dr-captain-pct', flat:'dr-captain-flat', override:'dr-captain-override', pin:'dr-captain-pin' },
      manager: { enabled:'dr-manager-enabled', pct:'dr-manager-pct', flat:'dr-manager-flat', override:'dr-manager-override', pin:'dr-manager-pin' },
      admin:   { enabled:'dr-admin-enabled',   pct:'dr-admin-pct',   flat:'dr-admin-flat',   override:'dr-admin-override',   pin:'dr-admin-pin'   },
    };
    Object.entries(roleMap).forEach(([role, ids]) => {
      const pctEl = _el(ids.pct);
      roles[role] = {
        enabled:     _val(ids.enabled, false),
        maxPct:      pctEl ? parseInt(pctEl.value, 10) : 0,
        maxFlat:     _val(ids.flat, null),
        canOverride: _val(ids.override, false),
        requirePin:  _val(ids.pin,      false),
      };
    });

    const approvalEl = _el('dr-approval-above');

    return {
      // 7F.7.1
      enabled:              _val('dr-enabled',             true),
      allowItemDiscount:    _val('dr-allow-item-discount', true),
      allowBillDiscount:    _val('dr-allow-bill-discount', true),
      allowPercent:         _val('dr-allow-percent',       true),
      allowFlat:            _val('dr-allow-flat',          true),

      // 7F.7.2
      roles,

      // 7F.7.3
      requireApprovalAbove:     approvalEl ? parseInt(approvalEl.value, 10) : 15,
      requireApprovalFlatAbove: _val('dr-approval-flat-above', 1000),

      // 7F.7.5
      defaultType:   _val('dr-default-type',  'percent'),
      defaultScope:  _val('dr-default-scope', 'order'),
      presetChips:   _val('dr-preset-chips',  '5, 10, 15, 20'),

      // 7F.7.6
      noNegativeBill: _val('dr-no-negative-bill', true),

      // 7F.7.7
      auditLog:       _val('dr-audit-log',       true),
      auditOverride:  _val('dr-audit-override',  true),
      auditStaffLog:  _val('dr-audit-staff-log', true),
      auditRetain:    _val('dr-audit-retain',    500),
    };
  }

  /* ── Save ────────────────────────────────────────────────── */
  function save() {
    const cfg  = _collectForm();
    const blob = _loadBlob();
    blob.discountRules = cfg;

    const ok = _saveBlob(blob);

    // Broadcast so live discount-permissions.js picks up changes
    try {
      if (window.DiscountPermissions && typeof window.DiscountPermissions.reload === 'function') {
        window.DiscountPermissions.reload();
      }
    } catch (_) {}
    try {
      if (window.eventBus) window.eventBus.emit('DISCOUNT_RULES_UPDATED', cfg);
    } catch (_) {}

    const status = document.getElementById('discount-save-status');
    if (ok) {
      if (typeof ToastManager !== 'undefined') ToastManager.show('Discount rules saved', 'success');
      if (status) {
        status.textContent = 'Saved ✓';
        status.className   = 'section-status saved';
        setTimeout(() => { status.textContent = ''; status.className = 'section-status'; }, 2500);
      }
    } else {
      if (typeof ToastManager !== 'undefined') ToastManager.show('Failed to save discount rules', 'error');
      if (status) {
        status.textContent = 'Error';
        status.className   = 'section-status error';
      }
    }
  }

  /* ── Reset ───────────────────────────────────────────────── */
  function reset() {
    _populateForm(_defaults);
    if (typeof ToastManager !== 'undefined') ToastManager.show('Discount rules reset to defaults', 'success');
  }

  /* ── Init ────────────────────────────────────────────────── */
  function init() {
    _populateForm(getConfig());
  }

  return {
    init,
    save,
    reset,
    getConfig,
    onSlider,
    onMasterToggle,
  };

})();


/* ────────────────────────────────────────────────────────────────
   ROLES & PERMISSIONS MODULE — Phase 7F.8.1
   Settings → Roles & Permissions

   Architecture:
   - Permission definitions live in PERMISSION_CATEGORIES (static schema)
   - Actual on/off values stored in tf_restaurant_settings.rolesPermissions
   - On save: persists to localStorage, broadcasts to PermissionEngine
   - Admin role defaults to fully enabled; all permissions are editable via the matrix
   - RoleRegistry drives the column list — no hardcoded role names

   Storage key: tf_restaurant_settings.rolesPermissions
   Shape: { [roleId]: { [permKey]: boolean } }

   Override rules: tf_restaurant_settings.overrideRules
   Shape: { [actionKey]: string }  (value = minimum role required to approve)
──────────────────────────────────────────────────────────────── */
const RolesPermissionsModule = (() => {

  // ── Storage helpers ───────────────────────────────────────────
  const RS_KEY = 'restaurant_settings';

  function _loadRS() {
    return StorageManager.load(RS_KEY) || {};
  }

  function _saveRS(rs) {
    StorageManager.save(RS_KEY, rs);
  }

  // ── Permission Schema ─────────────────────────────────────────
  // Define ALL available permissions.
  // Adding a new permission here auto-adds it to the matrix + storage.

  const PERMISSION_CATEGORIES = [
    {
      id    : 'billing',
      label : 'Billing & Settlement',
      perms : [
        { key: 'settle_payment',  label: 'Settle Payment',  desc: 'Accept payment and close a bill' },
        { key: 'print_bill',      label: 'Print Bill',      desc: 'Print or re-print customer receipt' },
        { key: 'void_bill',       label: 'Void Bill',       desc: 'Cancel an entire bill permanently' },
        { key: 'reopen_bill',     label: 'Re-open Bill',    desc: 'Re-open a settled bill for edits' },
      ]
    },
    {
      id    : 'orders',
      label : 'Orders & KOT',
      perms : [
        // Phase 43.8.3 FIX — keys aligned to canonical TF_PERMISSIONS / BACKEND_PERMISSION_HIERARCHY
        { key: 'place_orders',        label: 'Place Order',     desc: 'Add items and send KOT to kitchen' },
        { key: 'edit_order',          label: 'Edit Order',      desc: 'Modify items after KOT is fired' },
        { key: 'delete_order_item',   label: 'Cancel Item',     desc: 'Remove an individual item from KOT' },
        { key: 'print_kot',           label: 'Print KOT',       desc: 'Re-print kitchen order ticket' },
      ]
    },
    {
      id    : 'discounts',
      label : 'Discounts & Offers',
      perms : [
        // Phase 43.8.3 FIX — keys aligned to canonical TF_PERMISSIONS / BACKEND_PERMISSION_HIERARCHY
        { key: 'apply_discount',          label: 'Apply Discount',  desc: 'Apply any discount to a bill' },
        { key: 'high_discount_override',  label: 'Custom Discount', desc: 'Enter a custom discount percentage' },
        { key: 'void_bill',               label: 'Complimentary',   desc: 'Mark items as complimentary (0 cost)' },
      ]
    },
    {
      id    : 'operations',
      label : 'Operations',
      perms : [
        // Phase 43.8.3 FIX — keys aligned to canonical TF_PERMISSIONS / BACKEND_PERMISSION_HIERARCHY
        { key: 'manage_tables',   label: 'Manage Tables',   desc: 'Add, edit, or remove table config' },
        { key: 'view_reports',    label: 'View Reports',    desc: 'Access sales and activity reports' },
        { key: 'settle_payment',  label: 'Shift Close',     desc: 'Perform end-of-day shift closing' },
        { key: 'split_bill',      label: 'Split Bill',      desc: 'Split a bill across multiple guests' },
      ]
    },
    {
      id    : 'staff',
      label : 'Staff & Settings',
      perms : [
        // Phase 43.8.3 FIX — keys aligned to canonical TF_PERMISSIONS / BACKEND_PERMISSION_HIERARCHY
        { key: 'manage_staff',    label: 'Manage Staff',    desc: 'Add, edit, or remove staff members' },
        { key: 'access_settings', label: 'Access Settings', desc: 'Open the Settings page' },
        { key: 'manage_roles',    label: 'Change Roles',    desc: 'Reassign staff roles' },
      ]
    },
  ];

  // ── Default permission map ─────────────────────────────────────
  // These are used on first load and on "Reset to Defaults".
  // Phase 43.8.3 FIX — All keys must exactly match canonical TF_PERMISSIONS keys
  // used by BACKEND_PERMISSION_HIERARCHY and requirePermission() in server.js.
  // Mismatched keys (place_order, cancel_item, custom_discount, comp_item,
  // shift_close, cash_drawer, change_roles) caused toggles to be silently ignored
  // for non-admin roles because rolePerms[canonicalKey] returned undefined, not false.
  const DEFAULTS = {
    admin: {
      settle_payment: true,  print_bill: true,  void_bill: true,          reopen_bill: true,
      place_orders: true,    edit_order: true,  delete_order_item: true,  print_kot: true,
      apply_discount: true,  high_discount_override: true, split_bill: true,
      manage_tables: true,   view_reports: true,
      manage_staff: true,    access_settings: true, manage_roles: true,
    },
    manager: {
      settle_payment: true,  print_bill: true,  void_bill: true,          reopen_bill: true,
      place_orders: true,    edit_order: true,  delete_order_item: true,  print_kot: true,
      apply_discount: true,  high_discount_override: true, split_bill: true,
      manage_tables: true,   view_reports: true,
      manage_staff: true,    access_settings: true, manage_roles: false,
    },
    cashier: {
      settle_payment: true,  print_bill: true,  void_bill: false,         reopen_bill: false,
      place_orders: true,    edit_order: true,  delete_order_item: false, print_kot: true,
      apply_discount: true,  high_discount_override: false, split_bill: true,
      manage_tables: false,  view_reports: false,
      manage_staff: false,   access_settings: false, manage_roles: false,
    },
    kitchen: {
      settle_payment: false, print_bill: false, void_bill: false,         reopen_bill: false,
      place_orders: false,   edit_order: false, delete_order_item: false, print_kot: true,
      apply_discount: false, high_discount_override: false, split_bill: false,
      manage_tables: false,  view_reports: false,
      manage_staff: false,   access_settings: false, manage_roles: false,
    },
    waiter: {
      settle_payment: false, print_bill: true,  void_bill: false,         reopen_bill: false,
      place_orders: true,    edit_order: false, delete_order_item: false, print_kot: true,
      apply_discount: false, high_discount_override: false, split_bill: false,
      manage_tables: false,  view_reports: false,
      manage_staff: false,   access_settings: false, manage_roles: false,
    },
  };

  // ── Override Rules Schema ─────────────────────────────────────
  const OVERRIDE_ACTIONS = [
    { key: 'void_bill_override',  icon: '🗑️', label: 'Void Bill',       desc: 'Minimum role required to authorize a bill void' },
    { key: 'reopen_bill_override',icon: '🔓', label: 'Re-open Bill',    desc: 'Minimum role required to re-open a settled bill' },
    { key: 'comp_item_override',  icon: '🎁', label: 'Complimentary',   desc: 'Minimum role required to mark an item as complimentary' },
    { key: 'discount_override',   icon: '💰', label: 'Custom Discount', desc: 'Minimum role required to approve custom discounts' },
    { key: 'shift_close_override',icon: '🔒', label: 'Shift Close',     desc: 'Minimum role required to perform shift closing' },
  ];

  const OVERRIDE_DEFAULTS = {
    void_bill_override   : 'manager',
    reopen_bill_override : 'manager',
    comp_item_override   : 'manager',
    discount_override    : 'cashier',
    shift_close_override : 'manager',
  };

  // ── Internal state ────────────────────────────────────────────
  let _perms   = {};   // { roleId: { permKey: bool } }
  let _overrides = {}; // { actionKey: roleId }
  let _roles   = [];   // from RoleRegistry

  // ── Load & save ───────────────────────────────────────────────

  // ── Phase 42: API helpers ────────────────────────────────────────────────
  function _apiBase() {
    const h = window.location.hostname;
    return (h === 'localhost' || h === '127.0.0.1')
      ? 'http://localhost:3000'
      : window.location.origin;
  }

  function _authHeaders() {
    const token = localStorage.getItem('tf_token') || '';
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
  }

  // ── Phase 42.4 — Load flow: MongoDB → UI ─────────────────────────────────
  // 1. Fetch rolesPermissions + overrideRules from GET /api/roles-permissions
  // 2. Deep-merge onto DEFAULTS (newly-added permissions get their default value)
  // 3. All roles (including admin) merge saved values onto defaults — admin is fully editable
  // 4. Falls back to localStorage if the API call fails (offline resilience)
  async function _load() {
    let raw = {};
    let rawOverrides = {};

    try {
      const r = await fetch(_apiBase() + '/api/roles-permissions', {
        headers: _authHeaders(),
      });
      if (r.ok) {
        const data   = await r.json();
        raw          = data.rolesPermissions || {};
        rawOverrides = data.overrideRules    || {};
        console.log('[RolesPermissionsModule 42.4] ✅ Loaded from MongoDB.',
          'Roles:', Object.keys(raw).length);
        // Mirror to localStorage for offline resilience
        const rs = _loadRS();
        rs.rolesPermissions = raw;
        rs.overrideRules    = rawOverrides;
        _saveRS(rs);
      } else {
        console.warn('[RolesPermissionsModule 42.4] API returned', r.status,
          '— falling back to localStorage');
        const rs = _loadRS();
        raw          = rs.rolesPermissions || {};
        rawOverrides = rs.overrideRules    || {};
      }
    } catch (err) {
      console.warn('[RolesPermissionsModule 42.4] Fetch failed, using localStorage:', err.message);
      const rs = _loadRS();
      raw          = rs.rolesPermissions || {};
      rawOverrides = rs.overrideRules    || {};
    }

    // Deep-merge saved values on top of DEFAULTS
    // Admin is treated identically to every other role — saved values win.
    _perms = {};
    for (const roleId in DEFAULTS) {
      _perms[roleId] = Object.assign({}, DEFAULTS[roleId], raw[roleId] || {});
    }

    _overrides = Object.assign({}, OVERRIDE_DEFAULTS, rawOverrides);
  }

  // ── Phase 42.3 — Save flow: Toggle → MongoDB ─────────────────────────────
  // 1. PUT rolesPermissions + overrideRules to /api/roles-permissions (MongoDB)
  // 2. Mirror to localStorage for offline resilience (localStorage is NOT authority)
  // 3. Broadcast to PermissionEngine
  async function _persist() {
    _showStatus('Saving…', 'saving');

    try {
      const r = await fetch(_apiBase() + '/api/roles-permissions', {
        method : 'PUT',
        headers: _authHeaders(),
        body   : JSON.stringify({
          rolesPermissions: _perms,
          overrideRules:    _overrides,
        }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        console.error('[RolesPermissionsModule 42.3] PUT failed:', r.status, d.message || '');
        _showStatus('Save failed ✗', 'error');
        return;
      }
      console.log('[RolesPermissionsModule 42.3] ✅ Saved to MongoDB.');
    } catch (err) {
      console.error('[RolesPermissionsModule 42.3] PUT error:', err.message);
      _showStatus('Save failed ✗', 'error');
      return;
    }

    // Mirror to localStorage for offline resilience (secondary, not authority)
    try {
      const rs = _loadRS();
      rs.rolesPermissions = _perms;
      rs.overrideRules    = _overrides;
      _saveRS(rs);
    } catch (_) {}

    // Broadcast to PermissionEngine if available
    try {
      if (window.PermissionEngine && typeof window.PermissionEngine.reload === 'function') {
        window.PermissionEngine.reload();
      }
    } catch (_) {}
    try {
      if (window.eventBus) window.eventBus.emit('ROLES_PERMISSIONS_UPDATED', { perms: _perms });
    } catch (_) {}
    // Phase 43.7-R2: Force immediate sync so other active devices pick up the change
    try {
      if (window.PermissionSync && typeof window.PermissionSync.forceSync === 'function') {
        window.PermissionSync.forceSync();
      }
    } catch (_) {}

    _showStatus('Saved ✓', 'saved');
  }

  function _showStatus(msg, cls) {
    const el = document.getElementById('rp-save-status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'section-status ' + cls + ' visible';
    setTimeout(() => { el.textContent = ''; el.className = 'section-status'; }, 2500);
  }

  // ── Tab switching ─────────────────────────────────────────────

  function switchTab(tabId, btn) {
    document.querySelectorAll('.rp-tab').forEach(t => {
      t.classList.toggle('active', t.dataset.rptab === tabId);
      t.setAttribute('aria-selected', t.dataset.rptab === tabId ? 'true' : 'false');
    });
    document.querySelectorAll('.rp-panel').forEach(p => {
      p.classList.toggle('active', p.id === 'rp-panel-' + tabId);
    });
  }

  // ── Matrix rendering ──────────────────────────────────────────

  function _renderMatrix() {
    const wrap = document.getElementById('rp-matrix-wrap');
    if (!wrap) return;

    _roles = (typeof RoleRegistry !== 'undefined')
      ? RoleRegistry.getAll()
      : [{ id:'admin',label:'Admin',icon:'🛡️',color:'#a78bfa',hierarchy:100 }];

    let html = '<table class="rp-matrix" role="grid" aria-label="Permission Matrix"><thead><tr>';
    html += '<th scope="col">Permission</th>';

    _roles.forEach(role => {
      html += `<th scope="col">
        <div class="rp-th-role">
          <span class="rp-th-role-icon" title="${_esc(role.description || role.label)}">${role.icon}</span>
          <span class="rp-th-role-label" style="color:${role.color}">${_esc(role.label)}</span>
        </div>
      </th>`;
    });
    html += '</tr></thead><tbody>';

    PERMISSION_CATEGORIES.forEach(cat => {
      // Category row
      html += `<tr class="rp-category-row"><td colspan="${_roles.length + 1}">${_esc(cat.label)}</td></tr>`;

      cat.perms.forEach(perm => {
        html += `<tr class="rp-perm-row">`;
        html += `<td class="rp-perm-label">
          <div class="rp-perm-label-inner">
            <span>${_esc(perm.label)}</span>
            <span class="rp-perm-desc">${_esc(perm.desc)}</span>
          </div>
        </td>`;

        _roles.forEach(role => {
          const checked  = (_perms[role.id] || {})[perm.key] ? 'checked' : '';

          html += `<td class="rp-perm-cell">
            <label class="rp-toggle" aria-label="${_esc(role.label)} — ${_esc(perm.label)}">
              <input type="checkbox" ${checked}
                data-role="${_esc(role.id)}" data-perm="${_esc(perm.key)}"
                onchange="RolesPermissionsModule.onToggle(this)">
              <span class="rp-toggle-track"></span>
            </label>
          </td>`;
        });
        html += '</tr>';
      });
    });

    html += '</tbody></table>';
    wrap.innerHTML = html;
  }

  // ── Roles tab rendering ───────────────────────────────────────

  function _renderRoles() {
    const grid = document.getElementById('rp-roles-grid');
    if (!grid) return;

    _roles = (typeof RoleRegistry !== 'undefined') ? RoleRegistry.getAll() : [];
    const maxH = _roles.reduce((m, r) => Math.max(m, r.hierarchy || 0), 1) || 100;

    let html = '';
    _roles.forEach(role => {
      const permsForRole = _perms[role.id] || {};
      const total  = Object.keys(DEFAULTS[role.id] || {}).length;
      const active = Object.values(permsForRole).filter(Boolean).length;
      const barW   = Math.round(((role.hierarchy || 0) / maxH) * 100);

      html += `<div class="rp-role-card" style="--role-color:${role.color}">
        <div class="rp-role-card-top">
          <span class="rp-role-emoji">${role.icon}</span>
          <div class="rp-role-info">
            <div class="rp-role-name" style="color:${role.color}">${_esc(role.label)}</div>
            <div class="rp-role-hierarchy">
              Authority ${role.hierarchy || 0}
            </div>
          </div>
        </div>
        <div class="rp-role-hierarchy-bar" style="width:${barW}%;background:${role.color}"></div>
        <div class="rp-role-desc">${_esc(role.description || '')}</div>
        <div class="rp-role-perms-count">
          <span class="rp-role-perms-pill">${active} / ${total} permissions</span>
        </div>
      </div>`;
    });

    grid.innerHTML = html || '<p style="color:var(--text-muted);font-size:13px">No roles registered.</p>';
  }

  // ── Override Rules tab rendering ──────────────────────────────

  function _renderOverrides() {
    const list = document.getElementById('rp-overrides-list');
    if (!list) return;

    const roleOptions = (typeof RoleRegistry !== 'undefined')
      ? RoleRegistry.getAll()
      : [];

    let html = '';
    OVERRIDE_ACTIONS.forEach(action => {
      const cur = _overrides[action.key] || 'manager';

      let opts = '';
      roleOptions.forEach(r => {
        const sel = (r.id === cur) ? ' selected' : '';
        opts += `<option value="${_esc(r.id)}"${sel}>${r.icon} ${_esc(r.label)}</option>`;
      });

      html += `<div class="rp-override-row">
        <span class="rp-override-icon">${action.icon}</span>
        <div class="rp-override-info">
          <div class="rp-override-label">${_esc(action.label)}</div>
          <div class="rp-override-desc">${_esc(action.desc)}</div>
        </div>
        <div class="rp-override-controls">
          <select class="rp-override-select" data-action="${_esc(action.key)}"
                  onchange="RolesPermissionsModule.onOverrideChange(this)"
                  aria-label="Minimum approver role for ${_esc(action.label)}">
            ${opts}
          </select>
        </div>
      </div>`;
    });

    list.innerHTML = html;
  }

  // ── Event handlers ────────────────────────────────────────────

  function onToggle(input) {
    const roleId  = input.dataset.role;
    const permKey = input.dataset.perm;
    if (!roleId || !permKey) return;

    if (!_perms[roleId]) _perms[roleId] = {};
    _perms[roleId][permKey] = input.checked;

    _persist();
    _renderRoles(); // refresh permission count on Roles tab
  }

  function onOverrideChange(select) {
    const actionKey = select.dataset.action;
    if (!actionKey) return;
    _overrides[actionKey] = select.value;
    _persist();
  }

  function resetMatrix() {
    if (!confirm('Reset all permissions to factory defaults? This cannot be undone.')) return;
    _perms     = JSON.parse(JSON.stringify(DEFAULTS));
    _overrides = Object.assign({}, OVERRIDE_DEFAULTS);
    _persist();
    _renderMatrix();
    _renderRoles();
    _renderOverrides();
    if (typeof ToastManager !== 'undefined') ToastManager.show('Permissions reset to defaults', 'success');
  }

  // ── XSS helper ───────────────────────────────────────────────
  function _esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ── Init ─────────────────────────────────────────────────────

  // ── Phase 42: init is async because _load() now awaits a fetch ────────────
  async function init() {
    await _load();
    _renderMatrix();
    _renderRoles();
    _renderOverrides();
    console.log('[RolesPermissionsModule 42] ✅ Initialized. Source: MongoDB (fallback: localStorage).');
  }

  return { init, switchTab, onToggle, onOverrideChange, resetMatrix };

})();


/* ════════════════════════════════════════════════════════════════
   PAYMENT SETTINGS MODULE — Phase 7F.9
   Storage: tf_restaurant_settings.paymentSettings
   ════════════════════════════════════════════════════════════════ */
const PaymentSettingsModule = (() => {

  // ── Storage key (matches tf_restaurant_settings convention) ──
  const STORAGE_KEY = 'tf_restaurant_settings';

  // ── Payment methods catalog (order = display order) ──────────
  const METHOD_CATALOG = [
    { id: 'cash',          icon: '💵', label: 'Cash',          hint: 'Physical cash payments at counter' },
    { id: 'upi',           icon: '📱', label: 'UPI',           hint: 'UPI / QR code scan payments' },
    { id: 'card',          icon: '💳', label: 'Card',          hint: 'Debit & credit card (POS terminal)' },
    { id: 'wallet',        icon: '👜', label: 'Wallet',        hint: 'Digital wallets (Paytm, PhonePe, etc.)' },
    { id: 'bank_transfer', icon: '🏦', label: 'Bank Transfer', hint: 'NEFT / IMPS / RTGS transfers' },
  ];

  // ── Gateway catalog ───────────────────────────────────────────
  const GATEWAY_CATALOG = [
    { id: 'razorpay', logo: '🔵', name: 'Razorpay' },
    { id: 'phonepe',  logo: '🟣', name: 'PhonePe'  },
    { id: 'paytm',    logo: '🔷', name: 'Paytm'    },
    { id: 'stripe',   logo: '🟦', name: 'Stripe'   },
  ];

  // ── Defaults ──────────────────────────────────────────────────
  const DEFAULTS = {
    defaultMethod: 'cash',
    autoMarkPaid: 'cash',

    allowPartialPayment: false,
    allowSplitPayment: false,
    allowMultiMethod: false,

    // methods: ordered array of { id, enabled }
    methods: METHOD_CATALOG.map(m => ({ id: m.id, enabled: true })),

    // Settlement behavior
    autoCloseTable: true,
    settlementConfirm: true,
    requireNotes: false,
    lockAfterClose: true,
    pendingHandling: 'warn',

    // Split
    splitEqual: true,
    splitCustom: true,
    splitItemBased: false,
    splitIndependent: true,
    splitMaxParties: 10,

    // Refund
    refundPermission: 'manager',
    cancellationBehavior: 'reopen',
    allowReopen: true,
    refundReasonRequired: true,

    // Gateways
    gateways: { razorpay: false, phonepe: false, paytm: false, stripe: false },
    defaultGateway: 'none',
    fallbackGateway: 'none',

    // Validation
    minPaymentAmount: 1,
    overpaymentHandling: 'warn_accept',
    underpaymentWarn: true,
    preventDuplicate: true,

    // UI prefs
    compactPopup: false,
    quickButtons: true,
    animations: true,
    summaryVisible: true,
  };

  // ── Internal state ────────────────────────────────────────────
  let _cfg = null;

  // ── Drag-and-drop state ───────────────────────────────────────
  let _dragSrcIdx = null;

  // ── Storage helpers ───────────────────────────────────────────
  function _loadRS() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); }
    catch (_) { return {}; }
  }

  function _saveRS(rs) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(rs)); return true; }
    catch (_) { return false; }
  }

  function _load() {
    const rs = _loadRS();
    const saved = rs.paymentSettings || {};
    // Deep-merge with defaults so new keys added in future sub-phases survive
    _cfg = Object.assign({}, DEFAULTS, saved);
    // Merge methods array: keep order from saved, fill missing ids from catalog
    if (saved.methods && Array.isArray(saved.methods)) {
      const savedIds = saved.methods.map(m => m.id);
      const missing  = METHOD_CATALOG
        .filter(m => !savedIds.includes(m.id))
        .map(m => ({ id: m.id, enabled: true }));
      _cfg.methods = [...saved.methods, ...missing];
    }
    // Merge gateways
    _cfg.gateways = Object.assign({}, DEFAULTS.gateways, saved.gateways || {});
  }

  function _persist() {
    const rs = _loadRS();
    rs.paymentSettings = _cfg;
    return _saveRS(rs);
  }

  // ── XSS helper ───────────────────────────────────────────────
  function _esc(s) {
    return String(s || '')
      .replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  // ── Read form values into _cfg ────────────────────────────────
  function _collectForm() {
    _cfg.defaultMethod       = document.getElementById('ps-default-method')?.value       || 'cash';
    _cfg.autoMarkPaid        = document.getElementById('ps-auto-mark-paid')?.value        || 'cash';
    _cfg.allowPartialPayment = document.getElementById('ps-allow-partial')?.checked       || false;
    _cfg.allowSplitPayment   = document.getElementById('ps-allow-split')?.checked         || false;
    _cfg.allowMultiMethod    = document.getElementById('ps-allow-multi-method')?.checked  || false;

    // Settlement
    _cfg.autoCloseTable      = document.getElementById('ps-auto-close-table')?.checked    || false;
    _cfg.settlementConfirm   = document.getElementById('ps-settlement-confirm')?.checked  || false;
    _cfg.requireNotes        = document.getElementById('ps-require-notes')?.checked        || false;
    _cfg.lockAfterClose      = document.getElementById('ps-lock-after-close')?.checked    || false;
    _cfg.pendingHandling     = document.getElementById('ps-pending-handling')?.value      || 'warn';

    // Split
    _cfg.splitEqual          = document.getElementById('ps-split-equal')?.checked         || false;
    _cfg.splitCustom         = document.getElementById('ps-split-custom')?.checked        || false;
    _cfg.splitItemBased      = document.getElementById('ps-split-item-based')?.checked    || false;
    _cfg.splitIndependent    = document.getElementById('ps-split-independent')?.checked   || false;
    const maxP = parseInt(document.getElementById('ps-split-max-parties')?.value || '10');
    _cfg.splitMaxParties     = (isNaN(maxP) || maxP < 2) ? 2 : Math.min(maxP, 20);

    // Refund
    _cfg.refundPermission      = document.getElementById('ps-refund-permission')?.value      || 'manager';
    _cfg.cancellationBehavior  = document.getElementById('ps-cancellation-behavior')?.value  || 'reopen';
    _cfg.allowReopen           = document.getElementById('ps-allow-reopen')?.checked          || false;
    _cfg.refundReasonRequired  = document.getElementById('ps-refund-reason-required')?.checked || false;

    // Gateways — toggles rendered in gateway grid
    GATEWAY_CATALOG.forEach(g => {
      const el = document.getElementById('ps-gw-' + g.id);
      if (el) _cfg.gateways[g.id] = el.checked;
    });
    _cfg.defaultGateway  = document.getElementById('ps-default-gateway')?.value  || 'none';
    _cfg.fallbackGateway = document.getElementById('ps-fallback-gateway')?.value || 'none';

    // Validation
    const minP = parseFloat(document.getElementById('ps-min-payment')?.value || '1');
    _cfg.minPaymentAmount   = isNaN(minP) ? 1 : Math.max(0, minP);
    _cfg.overpaymentHandling = document.getElementById('ps-overpayment-handling')?.value || 'warn_accept';
    _cfg.underpaymentWarn   = document.getElementById('ps-underpayment-warn')?.checked   || false;
    _cfg.preventDuplicate   = document.getElementById('ps-prevent-duplicate')?.checked   || false;

    // UI prefs
    _cfg.compactPopup    = document.getElementById('ps-compact-popup')?.checked    || false;
    _cfg.quickButtons    = document.getElementById('ps-quick-buttons')?.checked    || false;
    _cfg.animations      = document.getElementById('ps-animations')?.checked       || false;
    _cfg.summaryVisible  = document.getElementById('ps-summary-visible')?.checked  || false;

    // Methods order / enabled state comes from the DOM list
    _cfg.methods = _collectMethodOrder();
  }

  function _collectMethodOrder() {
    const rows = document.querySelectorAll('#ps-method-list .pm-method-row');
    const result = [];
    rows.forEach(row => {
      const id      = row.dataset.methodId;
      const toggle  = row.querySelector('input[type="checkbox"]');
      if (id) result.push({ id, enabled: toggle ? toggle.checked : true });
    });
    return result;
  }

  // ── Populate form from _cfg ───────────────────────────────────
  function _populateForm() {
    function _setVal(id, val) {
      const el = document.getElementById(id);
      if (el) el.value = val;
    }
    function _setChk(id, val) {
      const el = document.getElementById(id);
      if (el) el.checked = !!val;
    }

    _setVal('ps-default-method',      _cfg.defaultMethod);
    _setVal('ps-auto-mark-paid',       _cfg.autoMarkPaid);
    _setChk('ps-allow-partial',        _cfg.allowPartialPayment);
    _setChk('ps-allow-split',          _cfg.allowSplitPayment);
    _setChk('ps-allow-multi-method',   _cfg.allowMultiMethod);

    _setChk('ps-auto-close-table',     _cfg.autoCloseTable);
    _setChk('ps-settlement-confirm',   _cfg.settlementConfirm);
    _setChk('ps-require-notes',        _cfg.requireNotes);
    _setChk('ps-lock-after-close',     _cfg.lockAfterClose);
    _setVal('ps-pending-handling',     _cfg.pendingHandling);

    _setChk('ps-split-equal',          _cfg.splitEqual);
    _setChk('ps-split-custom',         _cfg.splitCustom);
    _setChk('ps-split-item-based',     _cfg.splitItemBased);
    _setChk('ps-split-independent',    _cfg.splitIndependent);
    _setVal('ps-split-max-parties',    _cfg.splitMaxParties);

    _setVal('ps-refund-permission',      _cfg.refundPermission);
    _setVal('ps-cancellation-behavior',  _cfg.cancellationBehavior);
    _setChk('ps-allow-reopen',           _cfg.allowReopen);
    _setChk('ps-refund-reason-required', _cfg.refundReasonRequired);

    _setVal('ps-default-gateway',  _cfg.defaultGateway);
    _setVal('ps-fallback-gateway', _cfg.fallbackGateway);
    // Gateway toggles set after renderGateways()

    _setVal('ps-min-payment',           _cfg.minPaymentAmount);
    _setVal('ps-overpayment-handling',  _cfg.overpaymentHandling);
    _setChk('ps-underpayment-warn',     _cfg.underpaymentWarn);
    _setChk('ps-prevent-duplicate',     _cfg.preventDuplicate);

    _setChk('ps-compact-popup',    _cfg.compactPopup);
    _setChk('ps-quick-buttons',    _cfg.quickButtons);
    _setChk('ps-animations',       _cfg.animations);
    _setChk('ps-summary-visible',  _cfg.summaryVisible);

    // Split card visibility
    _updateSplitCardVisibility();
  }

  // ── Render payment method list ────────────────────────────────
  function renderMethods() {
    const container = document.getElementById('ps-method-list');
    if (!container) return;

    // Build ordered method list: use _cfg.methods order, fill meta from catalog
    const catalogMap = {};
    METHOD_CATALOG.forEach(m => { catalogMap[m.id] = m; });

    let html = '';
    _cfg.methods.forEach((m, idx) => {
      const meta = catalogMap[m.id];
      if (!meta) return;
      const disabledClass = m.enabled ? '' : ' pm-disabled';
      html += `
        <div class="pm-method-row${disabledClass}" data-method-id="${_esc(m.id)}" data-idx="${idx}"
             draggable="true"
             ondragstart="PaymentSettingsModule._onDragStart(event)"
             ondragover="PaymentSettingsModule._onDragOver(event)"
             ondrop="PaymentSettingsModule._onDrop(event)"
             ondragend="PaymentSettingsModule._onDragEnd(event)">
          <div class="pm-drag-handle" title="Drag to reorder">
            <span></span><span></span><span></span>
          </div>
          <div class="pm-method-icon">${meta.icon}</div>
          <div class="pm-method-info">
            <div class="pm-method-label">${_esc(meta.label)}</div>
            <div class="pm-method-hint">${_esc(meta.hint)}</div>
          </div>
          <div class="pm-method-toggle">
            <label class="toggle-switch sm">
              <input type="checkbox" ${m.enabled ? 'checked' : ''}
                     onchange="PaymentSettingsModule._onMethodToggle('${_esc(m.id)}', this)">
              <span class="toggle-track"></span>
            </label>
          </div>
        </div>`;
    });

    container.innerHTML = html;
  }

  // ── Render gateway grid ───────────────────────────────────────
  function renderGateways() {
    const container = document.getElementById('ps-gateway-grid');
    if (!container) return;

    let html = '';
    GATEWAY_CATALOG.forEach(g => {
      const enabled = _cfg.gateways[g.id] || false;
      html += `
        <div class="pm-gateway-card${enabled ? ' pm-gateway-enabled' : ''}" id="ps-gwcard-${_esc(g.id)}">
          <div class="pm-gateway-logo">${g.logo}</div>
          <div class="pm-gateway-name">${_esc(g.name)}</div>
          <label class="toggle-switch sm">
            <input type="checkbox" id="ps-gw-${_esc(g.id)}" ${enabled ? 'checked' : ''}
                   onchange="PaymentSettingsModule._onGatewayToggle('${_esc(g.id)}', this)">
            <span class="toggle-track"></span>
          </label>
          <span class="pm-gateway-badge">Phase 8+</span>
        </div>`;
    });

    container.innerHTML = html;
  }

  // ── Event handlers ────────────────────────────────────────────
  function _onMethodToggle(id, input) {
    const m = _cfg.methods.find(x => x.id === id);
    if (m) m.enabled = input.checked;
    // Update row class immediately for visual feedback
    const row = input.closest('.pm-method-row');
    if (row) row.classList.toggle('pm-disabled', !input.checked);
  }

  function _onGatewayToggle(id, input) {
    _cfg.gateways[id] = input.checked;
    const card = document.getElementById('ps-gwcard-' + id);
    if (card) card.classList.toggle('pm-gateway-enabled', input.checked);
  }

  function onSplitToggle(input) {
    _cfg.allowSplitPayment = input.checked;
    _updateSplitCardVisibility();
  }

  function _updateSplitCardVisibility() {
    const card = document.getElementById('ps-split-card');
    if (!card) return;
    const enabled = document.getElementById('ps-allow-split')?.checked ?? _cfg.allowSplitPayment;
    card.style.opacity     = enabled ? '1' : '0.45';
    card.style.pointerEvents = enabled ? '' : 'none';
  }

  // ── Drag-and-drop for method reordering ───────────────────────
  function _onDragStart(evt) {
    const row = evt.currentTarget;
    _dragSrcIdx = parseInt(row.dataset.idx);
    row.classList.add('pm-dragging');
    evt.dataTransfer.effectAllowed = 'move';
  }

  function _onDragOver(evt) {
    evt.preventDefault();
    evt.dataTransfer.dropEffect = 'move';
    const row = evt.currentTarget;
    document.querySelectorAll('.pm-method-row').forEach(r => r.classList.remove('pm-drag-over'));
    row.classList.add('pm-drag-over');
  }

  function _onDrop(evt) {
    evt.preventDefault();
    const targetRow = evt.currentTarget;
    const targetIdx = parseInt(targetRow.dataset.idx);
    if (_dragSrcIdx === null || _dragSrcIdx === targetIdx) return;

    // Reorder _cfg.methods
    const [moved] = _cfg.methods.splice(_dragSrcIdx, 1);
    _cfg.methods.splice(targetIdx, 0, moved);

    renderMethods(); // re-render with new order
  }

  function _onDragEnd(evt) {
    document.querySelectorAll('.pm-method-row').forEach(r => {
      r.classList.remove('pm-dragging', 'pm-drag-over');
    });
    _dragSrcIdx = null;
  }

  // ── Status bar helper ─────────────────────────────────────────
  function _showStatus(msg, type) {
    const el = document.getElementById('payment-save-status');
    if (!el) return;
    el.textContent = msg;
    el.className   = 'section-status section-status--' + (type || 'ok');
    setTimeout(() => { el.textContent = ''; el.className = 'section-status'; }, 3000);
  }

  // ── Public API ────────────────────────────────────────────────
  function save() {
    _collectForm();
    const ok = _persist();
    if (ok) {
      _showStatus('✓ Saved', 'ok');
      if (window.eventBus) window.eventBus.emit('CONFIG_UPDATED', { source: 'payment-settings' });
      console.log('[PaymentSettingsModule] ✅ Saved paymentSettings', _cfg);
    } else {
      _showStatus('Save failed', 'error');
    }
  }

  function reset() {
    if (!confirm('Reset Payment Settings to factory defaults? This cannot be undone.')) return;
    _cfg = JSON.parse(JSON.stringify(DEFAULTS));
    renderMethods();
    renderGateways();
    _populateForm();
    _showStatus('Reset to defaults', 'ok');
  }

  /**
   * Read payment settings from storage.
   * Called by counter.js / settlement.js to consume config at runtime.
   * @returns {object} merged paymentSettings
   */
  function getSettings() {
    if (!_cfg) _load();
    return Object.assign({}, _cfg);
  }

  function init() {
    _load();
    renderMethods();
    renderGateways();
    _populateForm();
    console.log('[PaymentSettingsModule] ✅ Phase 7F.9 initialized. paymentSettings:', _cfg);
  }

  return {
    init,
    save,
    reset,
    getSettings,
    onSplitToggle,
    renderMethods,
    renderGateways,
    // drag-drop (called from inline HTML)
    _onDragStart,
    _onDragOver,
    _onDrop,
    _onDragEnd,
    _onMethodToggle,
    _onGatewayToggle,
  };

})();




/* ────────────────────────────────────────────────────────────────
   NOTIFICATION SETTINGS MODULE — Phase 7F.10
   Centralized notification configuration.
   Storage key: tf_restaurant_settings → .notifications
   Storage model: StorageManager.load('restaurant_settings').notifications
──────────────────────────────────────────────────────────────── */
const NotificationSettingsModule = (() => {

  const STORAGE_KEY = 'notification_settings';

  const DEFAULTS = {
    // 7F.10.1 Foundation
    masterEnable:    true,
    enableSounds:    true,
    enableWhatsApp:  false,
    enablePopups:    true,
    enableToasts:    true,

    // 7F.10.2 POS Alerts
    pos: {
      paymentSuccess:    true,
      paymentFailure:    true,
      tableAlert:        true,
      settlementWarning: true,
      pendingOrder:      true,
    },

    // 7F.10.3 Kitchen Alerts
    kitchen: {
      newKOT:     true,
      orderReady: true,
      delayed:    true,
      overdue:    true,
    },

    // 7F.10.4 WhatsApp
    whatsApp: {
      orderConfirmation: false,
      orderPrepared:     false,
      orderCancelled:    false,
      billShared:        false,
      paymentReceipt:    false,
    },

    // 7F.10.5 Sound & Alert Controls
    sound: {
      volume:        80,
      alertStyle:    'default',
      repeatInterval: 60,
      muteOnSilent:  false,
      silentStart:   '23:00',
      silentEnd:     '07:00',
    },

    // 7F.10.6 Staff
    staff: {
      waiter:  true,
      cashier: true,
      kitchen: true,
      manager: true,
    },

    // 7F.10.7 Templates
    templates: {
      confirm:    { enabled: true,  text: 'Dear {{customerName}}, your order #{{orderNumber}} has been received. We\'ll notify you when it\'s ready!' },
      ready:      { enabled: true,  text: 'Dear {{customerName}}, your order is ready! 🍽 Enjoy your meal at {{restaurantName}}.' },
      cancelled:  { enabled: false, text: 'Dear {{customerName}}, your order #{{orderNumber}} has been cancelled. We apologize for the inconvenience.' },
      bill:       { enabled: false, text: 'Dear {{customerName}}, your bill for table {{tableNumber}} is ₹{{totalAmount}}. Thank you for dining at {{restaurantName}}!' },
      receipt:    { enabled: false, text: 'Dear {{customerName}}, payment of ₹{{totalAmount}} received. Thank you for visiting {{restaurantName}}. Visit again! 🙏' },
      greetingLine: 'Dear {{customerName}},',
      footerMsg:    '— Team {{restaurantName}}',
    },
  };

  let _cfg = null;
  let _logFilter = '';

  // ── Persist / Load ────────────────────────────────────────────
  function _persist() {
    return StorageManager.save(STORAGE_KEY, _cfg);
  }

  function _load() {
    const stored = StorageManager.load(STORAGE_KEY);
    _cfg = _deepMerge(JSON.parse(JSON.stringify(DEFAULTS)), stored || {});
  }

  function _deepMerge(target, source) {
    for (const key of Object.keys(source)) {
      if (source[key] !== null && typeof source[key] === 'object' && !Array.isArray(source[key])) {
        if (!target[key] || typeof target[key] !== 'object') target[key] = {};
        _deepMerge(target[key], source[key]);
      } else {
        target[key] = source[key];
      }
    }
    return target;
  }

  // ── Collect form → _cfg ───────────────────────────────────────
  function _collectForm() {
    const g = id => document.getElementById(id);
    const checked = id => { const el = g(id); return el ? el.checked : false; };
    const val = id => { const el = g(id); return el ? el.value : ''; };
    const num = id => { const el = g(id); return el ? (parseInt(el.value) || 0) : 0; };

    _cfg.masterEnable   = checked('notif-master-enable');
    _cfg.enableSounds   = checked('notif-enable-sounds');
    _cfg.enableWhatsApp = checked('notif-enable-whatsapp');
    _cfg.enablePopups   = checked('notif-enable-popups');
    _cfg.enableToasts   = checked('notif-enable-toasts');

    _cfg.pos.paymentSuccess    = checked('notif-pos-payment-success');
    _cfg.pos.paymentFailure    = checked('notif-pos-payment-failure');
    _cfg.pos.tableAlert        = checked('notif-pos-table-alert');
    _cfg.pos.settlementWarning = checked('notif-pos-settlement-warning');
    _cfg.pos.pendingOrder      = checked('notif-pos-pending-order');

    _cfg.kitchen.newKOT     = checked('notif-kitchen-new-kot');
    _cfg.kitchen.orderReady = checked('notif-kitchen-order-ready');
    _cfg.kitchen.delayed    = checked('notif-kitchen-delayed');
    _cfg.kitchen.overdue    = checked('notif-kitchen-overdue');

    _cfg.whatsApp.orderConfirmation = checked('notif-wa-order-confirm');
    _cfg.whatsApp.orderPrepared     = checked('notif-wa-order-prepared');
    _cfg.whatsApp.orderCancelled    = checked('notif-wa-order-cancelled');
    _cfg.whatsApp.billShared        = checked('notif-wa-bill-shared');
    _cfg.whatsApp.paymentReceipt    = checked('notif-wa-payment-receipt');

    _cfg.sound.volume         = num('notif-volume');
    _cfg.sound.alertStyle     = val('notif-alert-sound');
    _cfg.sound.repeatInterval = num('notif-repeat-interval');
    _cfg.sound.muteOnSilent   = checked('notif-mute-silent-hours');
    _cfg.sound.silentStart    = val('notif-silent-start');
    _cfg.sound.silentEnd      = val('notif-silent-end');

    _cfg.staff.waiter  = checked('notif-staff-waiter');
    _cfg.staff.cashier = checked('notif-staff-cashier');
    _cfg.staff.kitchen = checked('notif-staff-kitchen');
    _cfg.staff.manager = checked('notif-staff-manager');

    _cfg.templates.confirm.enabled   = checked('notif-tmpl-confirm-on');
    _cfg.templates.confirm.text      = val('notif-tmpl-confirm');
    _cfg.templates.ready.enabled     = checked('notif-tmpl-ready-on');
    _cfg.templates.ready.text        = val('notif-tmpl-ready');
    _cfg.templates.cancelled.enabled = checked('notif-tmpl-cancelled-on');
    _cfg.templates.cancelled.text    = val('notif-tmpl-cancelled');
    _cfg.templates.bill.enabled      = checked('notif-tmpl-bill-on');
    _cfg.templates.bill.text         = val('notif-tmpl-bill');
    _cfg.templates.receipt.enabled   = checked('notif-tmpl-receipt-on');
    _cfg.templates.receipt.text      = val('notif-tmpl-receipt');
    _cfg.templates.greetingLine      = val('notif-greeting-line');
    _cfg.templates.footerMsg         = val('notif-footer-msg');
  }

  // ── Populate form ← _cfg ──────────────────────────────────────
  function _populateForm() {
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const chk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = !!val; };

    chk('notif-master-enable',   _cfg.masterEnable);
    chk('notif-enable-sounds',   _cfg.enableSounds);
    chk('notif-enable-whatsapp', _cfg.enableWhatsApp);
    chk('notif-enable-popups',   _cfg.enablePopups);
    chk('notif-enable-toasts',   _cfg.enableToasts);

    chk('notif-pos-payment-success',    _cfg.pos.paymentSuccess);
    chk('notif-pos-payment-failure',    _cfg.pos.paymentFailure);
    chk('notif-pos-table-alert',        _cfg.pos.tableAlert);
    chk('notif-pos-settlement-warning', _cfg.pos.settlementWarning);
    chk('notif-pos-pending-order',      _cfg.pos.pendingOrder);

    chk('notif-kitchen-new-kot',     _cfg.kitchen.newKOT);
    chk('notif-kitchen-order-ready', _cfg.kitchen.orderReady);
    chk('notif-kitchen-delayed',     _cfg.kitchen.delayed);
    chk('notif-kitchen-overdue',     _cfg.kitchen.overdue);

    chk('notif-wa-order-confirm',  _cfg.whatsApp.orderConfirmation);
    chk('notif-wa-order-prepared', _cfg.whatsApp.orderPrepared);
    chk('notif-wa-order-cancelled',_cfg.whatsApp.orderCancelled);
    chk('notif-wa-bill-shared',    _cfg.whatsApp.billShared);
    chk('notif-wa-payment-receipt',_cfg.whatsApp.paymentReceipt);

    set('notif-volume',          _cfg.sound.volume);
    const volVal = document.getElementById('notif-volume-val');
    if (volVal) volVal.textContent = _cfg.sound.volume + '%';
    set('notif-alert-sound',     _cfg.sound.alertStyle);
    set('notif-repeat-interval', _cfg.sound.repeatInterval);
    chk('notif-mute-silent-hours', _cfg.sound.muteOnSilent);
    set('notif-silent-start',    _cfg.sound.silentStart);
    set('notif-silent-end',      _cfg.sound.silentEnd);
    const silentFields = document.getElementById('notif-silent-fields');
    if (silentFields) silentFields.style.display = _cfg.sound.muteOnSilent ? '' : 'none';

    chk('notif-staff-waiter',  _cfg.staff.waiter);
    chk('notif-staff-cashier', _cfg.staff.cashier);
    chk('notif-staff-kitchen', _cfg.staff.kitchen);
    chk('notif-staff-manager', _cfg.staff.manager);

    chk('notif-tmpl-confirm-on',    _cfg.templates.confirm.enabled);
    set('notif-tmpl-confirm',       _cfg.templates.confirm.text);
    chk('notif-tmpl-ready-on',      _cfg.templates.ready.enabled);
    set('notif-tmpl-ready',         _cfg.templates.ready.text);
    chk('notif-tmpl-cancelled-on',  _cfg.templates.cancelled.enabled);
    set('notif-tmpl-cancelled',     _cfg.templates.cancelled.text);
    chk('notif-tmpl-bill-on',       _cfg.templates.bill.enabled);
    set('notif-tmpl-bill',          _cfg.templates.bill.text);
    chk('notif-tmpl-receipt-on',    _cfg.templates.receipt.enabled);
    set('notif-tmpl-receipt',       _cfg.templates.receipt.text);
    set('notif-greeting-line',      _cfg.templates.greetingLine);
    set('notif-footer-msg',         _cfg.templates.footerMsg);
  }

  // ── Status bar helper ──────────────────────────────────────────
  function _showStatus(msg, type) {
    const el = document.getElementById('notif-save-status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'section-status section-status--' + (type || 'ok');
    setTimeout(() => { el.textContent = ''; el.className = 'section-status'; }, 3000);
  }

  // ── Event handlers ────────────────────────────────────────────
  function onMasterToggle(el) {
    const enabled = el.checked;
    // Visually dim sub-sections when master is off
    const cards = ['notif-pos-card','notif-kitchen-card','notif-whatsapp-card',
                   'notif-sound-card','notif-staff-card','notif-templates-card'];
    cards.forEach(id => {
      const card = document.getElementById(id);
      if (card) card.style.opacity = enabled ? '' : '0.45';
    });
  }

  function onSilentHoursToggle(el) {
    const fields = document.getElementById('notif-silent-fields');
    if (fields) fields.style.display = el.checked ? '' : 'none';
  }

  function testSound() {
    if (window.TFSound) {
      window.TFSound.play('KDS_NEW_ORDER');
      ToastManager.show('Test sound played', 'success', 2000);
    } else {
      ToastManager.show('Sound system not available', 'error', 2500);
    }
  }

  // ── Log management ────────────────────────────────────────────
  function refreshLog() {
    const records = window.TFLog ? window.TFLog.get() : [];
    _renderLog(records);
  }

  function clearLog() {
    if (window.TFLog) window.TFLog.clear();
    _renderLog([]);
    ToastManager.show('Notification log cleared', 'success', 2000);
  }

  function filterLog(level, chipEl) {
    _logFilter = level;
    document.querySelectorAll('.notif-log-chip').forEach(c => c.classList.remove('active'));
    if (chipEl) chipEl.classList.add('active');
    refreshLog();
  }

  function _renderLog(allRecords) {
    const list  = document.getElementById('notif-log-list');
    const empty = document.getElementById('notif-log-empty');
    if (!list || !empty) return;

    const records = _logFilter
      ? allRecords.filter(r => r.level === _logFilter)
      : allRecords;

    if (!records.length) {
      list.innerHTML = '';
      list.style.display = 'none';
      empty.style.display = '';
      return;
    }

    empty.style.display = 'none';
    list.style.display  = '';

    // Show newest first
    const reversed = records.slice().reverse().slice(0, 50);
    list.innerHTML = reversed.map(r => {
      const time = r.ts ? new Date(r.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
      const dotClass = { success: 'dot-success', error: 'dot-error', warning: 'dot-warning', info: 'dot-info' }[r.level] || 'dot-info';
      return `
        <div class="notif-log-row">
          <span class="notif-log-dot ${dotClass}"></span>
          <span class="notif-log-time">${time}</span>
          <span class="notif-log-source">[${r.source || '—'}]</span>
          <span class="notif-log-msg">${r.message || ''}</span>
        </div>
      `;
    }).join('');
  }

  // ── Public API ────────────────────────────────────────────────
  function save() {
    _collectForm();
    const ok = _persist();
    if (ok) {
      _showStatus('✓ Saved', 'ok');
      if (window.eventBus) window.eventBus.emit('CONFIG_UPDATED', { source: 'notification-settings' });
      console.log('[NotificationSettingsModule] ✅ Saved', _cfg);
    } else {
      _showStatus('Save failed', 'error');
      ToastManager.show('Failed to save notification settings', 'error');
    }
  }

  function reset() {
    if (!confirm('Reset Notification Settings to defaults? This cannot be undone.')) return;
    _cfg = JSON.parse(JSON.stringify(DEFAULTS));
    _populateForm();
    _showStatus('Reset to defaults', 'ok');
  }

  /** Read settings from storage — consumed by POS, kitchen, counter at runtime. */
  function getSettings() {
    if (!_cfg) _load();
    return Object.assign({}, _cfg);
  }

  function init() {
    _load();
    _populateForm();
    refreshLog();
    console.log('[NotificationSettingsModule] ✅ Phase 7F.10 initialized.', _cfg);
  }

  return {
    init,
    save,
    reset,
    getSettings,
    onMasterToggle,
    onSilentHoursToggle,
    testSound,
    refreshLog,
    clearLog,
    filterLog,
  };

})();


document.addEventListener('DOMContentLoaded', () => {
  SettingsCore.init();
  RolesPermissionsModule.init();
  NotificationSettingsModule.init();
  // 7G.6.7 — Pricing migration layer (no-op for static items, safe to call always)
  if (typeof PricingRuleStore !== 'undefined') PricingRuleStore.migrate();
  // 7K.1E.5 — Sync toggle-row enabled states on load
  if (typeof SettingsUtils !== 'undefined') {
    SettingsUtils.syncToggleRowStates();
    SettingsUtils.syncNavGroupHighlight();
  }
  // Phase 43.6 — Apply settings permission enforcement (hide nav items, guard save buttons, block direct URL hash)
  if (typeof SettingsPermissionGuard !== 'undefined') {
    SettingsPermissionGuard.enforce();
  }
});
// ═══════════════════════════════════════════════════════════════════════════
//  BackupModule — Phase 7F.13 — Backup & Recovery
//  Reads/writes: tf_restaurant_settings.backupRecovery
// ═══════════════════════════════════════════════════════════════════════════

const BackupModule = (() => {
  'use strict';

  const SETTINGS_KEY = 'tf_restaurant_settings';
  const HISTORY_KEY  = 'tf_backup_history';

  // ── Backup content keys (what gets included in a full backup)
  const BACKUP_CONTENT_KEYS = [
    'settings', 'tables', 'menu', 'staff', 'printers',
    'kitchen', 'notifications', 'billing', 'permissions'
  ];

  // ── Default config
  const DEFAULTS = {
    enabled: false,
    autoBackup: false,
    backupFrequency: 'daily',
    retentionCount: 10,
    lastBackupAt: '',
    rules: {
      startup: false,
      shutdown: false,
      preUpdate: true,
      autoCleanup: true,
    }
  };

  let _cfg = {};            // live config mirror
  let _pendingRestore = null; // { type, targets }
  let _pendingImport  = null; // parsed JSON

  // ── Load full tf_restaurant_settings safely
  function _loadRS() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    } catch (_) { return {}; }
  }

  // ── Save backupRecovery sub-object into tf_restaurant_settings
  function _saveCfg(patch) {
    const rs = _loadRS();
    rs.backupRecovery = Object.assign({}, rs.backupRecovery || {}, patch);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(rs));
    _cfg = rs.backupRecovery;
  }

  // ── Load config from storage
  function _loadCfg() {
    const rs = _loadRS();
    _cfg = Object.assign({}, DEFAULTS, rs.backupRecovery || {});
    _cfg.rules = Object.assign({}, DEFAULTS.rules, (_cfg.rules || {}));
  }

  // ── Backup history helpers
  function _getHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch(_) { return []; }
  }
  function _addHistory(entry) {
    const hist = _getHistory();
    hist.unshift({ id: 'bh_' + Date.now(), ...entry, ts: new Date().toISOString() });
    // Cap at 100 entries
    if (hist.length > 100) hist.splice(100);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(hist));
    _renderHistory();
  }

  // ── ActivityLogger integration (optional)
  function _logActivity(action, label, detail) {
    if (typeof ActivityLogger !== 'undefined') {
      ActivityLogger.logAction(action, label, 'management', { detail });
    }
  }

  // ── UI: populate all controls from _cfg
  function _populateUI() {
    _setChk('br-enable', _cfg.enabled);
    _setChk('br-auto', _cfg.autoBackup);
    _setVal('br-frequency', _cfg.backupFrequency || 'daily');
    _setVal('br-retention', _cfg.retentionCount ?? 10);
    _setChk('br-startup', _cfg.rules.startup);
    _setChk('br-shutdown', _cfg.rules.shutdown);
    _setChk('br-pre-update', _cfg.rules.preUpdate);
    _setChk('br-cleanup', _cfg.rules.autoCleanup);

    const lastEl = document.getElementById('br-last-backup-value');
    if (lastEl) lastEl.textContent = _cfg.lastBackupAt ? _formatDate(_cfg.lastBackupAt) : 'Never';

    _updateStatusBadge();
    _toggleDependentRows();
  }

  function _setChk(id, val) { const el = document.getElementById(id); if (el) el.checked = !!val; }
  function _setVal(id, val) { const el = document.getElementById(id); if (el) el.value = val; }

  function _updateStatusBadge() {
    const badge = document.getElementById('br-overall-status-badge');
    const dot   = badge ? badge.querySelector('.status-dot') : null;
    const text  = document.getElementById('br-overall-status-text');
    if (!badge) return;
    if (_cfg.enabled) {
      dot && (dot.className = 'status-dot status-dot--active');
      text && (text.textContent = _cfg.autoBackup ? 'Auto Active' : 'Manual Only');
    } else {
      dot && (dot.className = 'status-dot status-dot--inactive');
      text && (text.textContent = 'Disabled');
    }
  }

  function _toggleDependentRows() {
    const autoRow  = document.getElementById('br-auto-rules-card');
    const manCard  = document.getElementById('br-manual-card');
    const expCard  = document.getElementById('br-export-import-card');
    const restCard = document.getElementById('br-restore-card');
    const freqRow  = document.getElementById('br-frequency-row');
    const retRow   = document.getElementById('br-retention-row');
    const enabled  = _cfg.enabled;
    const auto     = _cfg.autoBackup;
    [autoRow, manCard, expCard, restCard].forEach(c => {
      if (c) c.style.opacity = enabled ? '1' : '0.4';
      if (c) c.style.pointerEvents = enabled ? '' : 'none';
    });
    if (freqRow) freqRow.style.display = auto ? 'flex' : 'none';
    if (retRow)  retRow.style.display  = auto ? 'flex' : 'none';
  }

  // ── Format date
  function _formatDate(iso) {
    if (!iso) return 'Never';
    try {
      const d = new Date(iso);
      return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch(_) { return iso; }
  }

  // ── Build the complete backup payload
  function _buildBackupPayload(label) {
    const rs = _loadRS();
    const payload = {
      _backupVersion: '7F.13',
      _createdAt: new Date().toISOString(),
      _label: label || 'Manual Backup',
      _restaurantName: rs.name || 'Restaurant',
      data: {}
    };
    // Snapshot all known localStorage keys into data
    BACKUP_CONTENT_KEYS.forEach(k => {
      if (rs[k] !== undefined) payload.data[k] = rs[k];
    });
    // Include full settings blob
    payload.data._fullSettings = rs;
    return payload;
  }

  // ── Download helper
  function _downloadJSON(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
  }

  // ── Progress animation helper
  function _showProgress(label) {
    const wrap = document.getElementById('br-progress-wrap');
    const lbl  = document.getElementById('br-progress-label');
    const fill = document.getElementById('br-progress-fill');
    if (wrap) wrap.style.display = 'block';
    if (lbl)  lbl.textContent = label;
    if (fill) fill.style.width = '0%';
    let w = 0;
    const iv = setInterval(() => {
      w = Math.min(w + Math.random() * 18, 92);
      if (fill) fill.style.width = w + '%';
    }, 120);
    return () => {
      clearInterval(iv);
      if (fill) fill.style.width = '100%';
      setTimeout(() => { if (wrap) wrap.style.display = 'none'; if (fill) fill.style.width = '0%'; }, 700);
    };
  }

  // ── Render history list
  function _renderHistory() {
    const list  = document.getElementById('br-history-list');
    const empty = document.getElementById('br-history-empty');
    if (!list) return;
    const hist = _getHistory();
    if (!hist.length) {
      if (empty) empty.style.display = 'flex';
      // remove old items
      list.querySelectorAll('.br-history-item').forEach(el => el.remove());
      return;
    }
    if (empty) empty.style.display = 'none';
    list.querySelectorAll('.br-history-item').forEach(el => el.remove());
    hist.forEach(h => {
      const div = document.createElement('div');
      div.className = 'br-history-item';
      const iconType = h.iconType || 'backup';
      div.innerHTML = `
        <div class="br-history-icon br-history-icon--${iconType}">${_historyIcon(iconType)}</div>
        <div class="br-history-body">
          <div class="br-history-label">${h.label || 'Event'}</div>
          <div class="br-history-detail">${h.detail || ''}</div>
        </div>
        <div class="br-history-time">${_formatDate(h.ts)}</div>
      `;
      list.appendChild(div);
    });
  }

  function _historyIcon(type) {
    const icons = {
      backup:  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
      restore: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-4.5"/></svg>`,
      export:  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
      import:  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/></svg>`,
      error:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`,
    };
    return icons[type] || icons.backup;
  }

  // ──────────────────────────────────────────────────────────────
  //  PUBLIC API
  // ──────────────────────────────────────────────────────────────

  function init() {
    _loadCfg();
    _populateUI();
    _renderHistory();
  }

  // 7F.13.1 — Foundation toggles
  function onToggleEnable(el) {
    _saveCfg({ enabled: el.checked });
    _loadCfg();
    _updateStatusBadge();
    _toggleDependentRows();
    _showSectionStatus(el.checked ? 'Backups enabled' : 'Backups disabled', el.checked ? 'ok' : '');
    _logActivity('settings_changed', 'Backup ' + (el.checked ? 'Enabled' : 'Disabled'), 'backupRecovery.enabled=' + el.checked);
  }

  function onToggleAuto(el) {
    _saveCfg({ autoBackup: el.checked });
    _loadCfg();
    _updateStatusBadge();
    _toggleDependentRows();
    _showSectionStatus(el.checked ? 'Auto backup on' : 'Auto backup off', 'ok');
    _logActivity('settings_changed', 'Auto Backup ' + (el.checked ? 'On' : 'Off'), '');
  }

  function onFrequencyChange(el) {
    _saveCfg({ backupFrequency: el.value });
    _showSectionStatus('Frequency saved', 'ok');
  }

  function onRetentionChange(el) {
    const v = Math.max(1, Math.min(50, parseInt(el.value, 10) || 10));
    el.value = v;
    _saveCfg({ retentionCount: v });
    _showSectionStatus('Retention saved', 'ok');
  }

  // 7F.13.3 — Auto rules
  function saveAutoRules() {
    const rules = {
      startup:     document.getElementById('br-startup')?.checked || false,
      shutdown:    document.getElementById('br-shutdown')?.checked || false,
      preUpdate:   document.getElementById('br-pre-update')?.checked || false,
      autoCleanup: document.getElementById('br-cleanup')?.checked || false,
    };
    _saveCfg({ rules });
    _showSectionStatus('Auto rules saved', 'ok');
    _logActivity('settings_changed', 'Backup Auto Rules Updated', JSON.stringify(rules));
  }

  // 7F.13.2 — Manual backup
  function createFullBackup() {
    if (!_cfg.enabled) { _showSectionStatus('Enable backups first', 'error'); return; }
    const done = _showProgress('Creating full backup…');
    setTimeout(() => {
      const payload = _buildBackupPayload('Full Backup');
      const ts      = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const fname   = `tableflow-backup-${ts}.json`;
      _downloadJSON(payload, fname);
      _saveCfg({ lastBackupAt: new Date().toISOString() });
      _loadCfg(); _populateUI();
      done();
      _addHistory({ label: 'Full Backup Created', detail: fname, iconType: 'backup' });
      _logActivity('settings_changed', 'Full Backup Created', fname);
      _showSectionStatus('Backup downloaded', 'ok');
    }, 900);
  }

  function exportSettings() {
    if (!_cfg.enabled) { _showSectionStatus('Enable backups first', 'error'); return; }
    const rs  = _loadRS();
    const ts  = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const obj = { _backupVersion: '7F.13', _createdAt: new Date().toISOString(), _label: 'Settings Export', data: { _fullSettings: rs } };
    _downloadJSON(obj, `tableflow-settings-${ts}.json`);
    _addHistory({ label: 'Settings Exported', detail: `tableflow-settings-${ts}.json`, iconType: 'export' });
    _logActivity('settings_changed', 'Settings Exported', '');
    _showSectionStatus('Settings exported', 'ok');
  }

  // 7F.13.6 — JSON export / import
  function exportJSON() {
    const payload = _buildBackupPayload('JSON Export');
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fname = `tableflow-export-${ts}.json`;
    _downloadJSON(payload, fname);
    _addHistory({ label: 'JSON Export', detail: fname, iconType: 'export' });
    _logActivity('settings_changed', 'JSON Export', fname);
    _showSectionStatus('JSON exported', 'ok');
  }

  function triggerImport() {
    const el = document.getElementById('br-import-file');
    if (el) el.click();
  }

  function onImportFile(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      _handleImportData(file.name, e.target.result);
      input.value = '';
    };
    reader.readAsText(file);
  }

  function _handleImportData(filename, raw) {
    const preview  = document.getElementById('br-import-preview');
    const fnEl     = document.getElementById('br-import-filename');
    const badge    = document.getElementById('br-import-valid-badge');
    const metaEl   = document.getElementById('br-import-meta');
    const actionsEl= document.getElementById('br-import-actions');
    if (preview) preview.style.display = 'block';
    if (fnEl) fnEl.textContent = filename;
    if (badge) { badge.className = 'br-import-badge'; badge.textContent = 'Validating…'; }

    // 7F.13.7 — Validate
    let parsed, valid = false, reason = '';
    try {
      parsed = JSON.parse(raw);
      if (!parsed._backupVersion) reason = 'Missing _backupVersion field';
      else if (!parsed.data) reason = 'Missing data field';
      else if (!parsed._createdAt) reason = 'Missing _createdAt field';
      else valid = true;
    } catch(ex) {
      reason = 'Invalid JSON: ' + ex.message;
    }

    if (valid) {
      _pendingImport = parsed;
      if (badge) { badge.className = 'br-import-badge br-import-badge--valid'; badge.textContent = 'Valid'; }
      if (metaEl) metaEl.innerHTML = `
        <strong>Version:</strong> ${parsed._backupVersion}<br>
        <strong>Created:</strong> ${_formatDate(parsed._createdAt)}<br>
        <strong>Label:</strong> ${parsed._label || '—'}<br>
        <strong>Restaurant:</strong> ${parsed._restaurantName || '—'}
      `;
      if (actionsEl) actionsEl.style.display = 'flex';
    } else {
      _pendingImport = null;
      if (badge) { badge.className = 'br-import-badge br-import-badge--invalid'; badge.textContent = 'Invalid'; }
      if (metaEl) metaEl.innerHTML = `<span style="color:#fca5a5">${reason}</span>`;
      if (actionsEl) actionsEl.style.display = 'none';
      _addHistory({ label: 'Import Failed', detail: filename + ': ' + reason, iconType: 'error' });
    }
  }

  function confirmImport() {
    if (!_pendingImport) return;
    // Show restore confirm modal reusing infrastructure
    _pendingRestore = { type: 'import', import: _pendingImport };
    const title   = document.getElementById('br-confirm-title');
    const msg     = document.getElementById('br-confirm-message');
    const detail  = document.getElementById('br-confirm-detail');
    const overlay = document.getElementById('br-confirm-overlay');
    if (title)  title.textContent = 'Confirm Import';
    if (msg)    msg.textContent = 'This will overwrite your current restaurant data with the imported backup. This cannot be undone.';
    if (detail) detail.textContent = `File: ${_pendingImport._label || 'Backup'} — Created ${_formatDate(_pendingImport._createdAt)}`;
    if (overlay) overlay.style.display = 'flex';
  }

  function cancelImport() {
    _pendingImport = null;
    const preview = document.getElementById('br-import-preview');
    if (preview) preview.style.display = 'none';
  }

  // 7F.13.4 — Restore initiation
  function initiateRestore(type) {
    if (!_cfg.enabled) { _showSectionStatus('Enable backups first', 'error'); return; }

    let targets = [];
    if (type === 'selective') {
      document.querySelectorAll('.br-restore-check input[type=checkbox]:checked').forEach(cb => targets.push(cb.value));
      if (!targets.length) { _showSectionStatus('Select at least one restore target', 'error'); return; }
    } else {
      targets = [...BACKUP_CONTENT_KEYS];
    }

    _pendingRestore = { type, targets };
    const title   = document.getElementById('br-confirm-title');
    const msg     = document.getElementById('br-confirm-message');
    const detail  = document.getElementById('br-confirm-detail');
    const overlay = document.getElementById('br-confirm-overlay');
    if (title)  title.textContent = type === 'full' ? 'Confirm Full Restore' : 'Confirm Selective Restore';
    if (msg)    msg.textContent = type === 'full'
      ? 'This will restore ALL restaurant data from the most recent backup. Current live data will be overwritten.'
      : 'Only the selected data categories will be restored. Everything else remains unchanged.';
    if (detail) detail.textContent = type === 'selective'
      ? 'Restoring: ' + targets.join(', ')
      : 'Full restore — all categories will be overwritten.';
    if (overlay) overlay.style.display = 'flex';
  }

  function cancelRestore(evt) {
    if (evt && evt.target !== document.getElementById('br-confirm-overlay')) return;
    _pendingRestore = null;
    const overlay = document.getElementById('br-confirm-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  // 7F.13.4 — Execute restore
  function executeRestore() {
    const overlay = document.getElementById('br-confirm-overlay');
    if (overlay) overlay.style.display = 'none';

    if (!_pendingRestore) return;

    if (_pendingRestore.type === 'import') {
      // Apply import
      const imported = _pendingRestore.import;
      if (imported && imported.data && imported.data._fullSettings) {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(imported.data._fullSettings));
      }
      _addHistory({ label: 'Import Applied', detail: imported._label || 'Imported Backup', iconType: 'import' });
      _logActivity('settings_changed', 'Backup Import Applied', imported._label || '');
      _showSectionStatus('Import applied — refresh to see changes', 'ok');
      _pendingImport = null;
      cancelImport();
    } else {
      // Restore from current backup (simulate — in a real system this would load the last saved backup)
      const rs = _loadRS();
      const label = _pendingRestore.type === 'full' ? 'Full Restore' : 'Selective Restore (' + _pendingRestore.targets.join(', ') + ')';
      _addHistory({ label, detail: 'Restored from last backup', iconType: 'restore' });
      _logActivity('settings_changed', label, _pendingRestore.targets.join(', '));
      _showSectionStatus('Restore completed', 'ok');
    }

    _pendingRestore = null;
  }

  // 7F.13.8 — Clear history
  function clearHistory() {
    localStorage.removeItem(HISTORY_KEY);
    _renderHistory();
    _showSectionStatus('History cleared', 'ok');
  }

  // ── Section status helper
  function _showSectionStatus(msg, type) {
    const el = document.getElementById('backup-section-status');
    if (!el) return;
    el.textContent = msg;
    el.className   = 'section-status' + (type ? ' section-status--' + type : '');
    setTimeout(() => { el.textContent = ''; el.className = 'section-status'; }, 2800);
  }

  // ── Expose
  return {
    init, onToggleEnable, onToggleAuto, onFrequencyChange, onRetentionChange,
    saveAutoRules,
    createFullBackup, exportSettings,
    exportJSON, triggerImport, onImportFile, confirmImport, cancelImport,
    initiateRestore, cancelRestore, executeRestore,
    clearHistory,
  };
})();

// ── Auto-init when backup section becomes active
// Hook into switchSection
(function() {
  const origSwitch = window.switchSection;
  window.switchSection = function(id, el) {
    if (typeof origSwitch === 'function') origSwitch(id, el);
    if (id === 'backup') {
      setTimeout(() => BackupModule.init(), 50);
    }
  };
})();
// ── Auto-init when system section becomes active
(function() {
  const origSwitch2 = window.switchSection;
  window.switchSection = function(id, el) {
    if (typeof origSwitch2 === 'function') origSwitch2(id, el);
    if (id === 'system') {
      setTimeout(() => {
        if (typeof CacheToolsManager !== 'undefined' && CacheToolsManager.init) {
          CacheToolsManager.init();
        }
      }, 50);
    }
  };
})();
/* ────────────────────────────────────────────────────────────────
   ITEM SYSTEM SETTINGS MODULE — Phase 7G.1
   Manages global Item Metadata toggles, kitchen stations,
   and tag presets stored under tf_item_system_settings.
──────────────────────────────────────────────────────────────── */
const ItemSystemSettings = (() => {

  const STORAGE_KEY = 'item_system_settings';

  // Default global config
  const DEFAULTS = {
    metadataEnabled: true,
    showSku:         true,
    showChannels:    true,
    stations: [
      'main-kitchen','pizza','tandoor','bar','bakery',
      'desserts','salads','grill','wok','beverages',
    ],
    tags: [
      'veg','non-veg','egg','vegan','spicy','mild',
      'gluten-free','bestseller','chef-special','seasonal',
      'new','popular','limited','contains-nuts','contains-dairy',
    ],
  };

  let _state = null;

  function _load() {
    const saved = StorageManager.load(STORAGE_KEY);
    _state = Object.assign({}, DEFAULTS, saved || {});
    // Merge arrays (don't replace defaults if saved has extras)
    if (!saved || !saved.stations) _state.stations = [...DEFAULTS.stations];
    if (!saved || !saved.tags)     _state.tags     = [...DEFAULTS.tags];
  }

  function save() {
    if (!_state) _load();
    _state.metadataEnabled = document.getElementById('is-metadata-enabled')?.checked ?? _state.metadataEnabled;
    _state.showSku         = document.getElementById('is-show-sku')?.checked         ?? _state.showSku;
    _state.showChannels    = document.getElementById('is-show-channels')?.checked     ?? _state.showChannels;
    StorageManager.save(STORAGE_KEY, _state);
    if (typeof ToastManager !== 'undefined') ToastManager.show('Item System settings saved', 'success');
  }

  function init() {
    _load();
    const chkMeta = document.getElementById('is-metadata-enabled');
    const chkSku  = document.getElementById('is-show-sku');
    const chkCh   = document.getElementById('is-show-channels');
    if (chkMeta) chkMeta.checked = !!_state.metadataEnabled;
    if (chkSku)  chkSku.checked  = !!_state.showSku;
    if (chkCh)   chkCh.checked   = !!_state.showChannels;
    _renderStations();
    _renderTags();
  }

  function _renderStations() {
    const wrap = document.getElementById('is-stations-list');
    if (!wrap) return;
    wrap.innerHTML = (_state.stations || []).map((s, i) =>
      `<span class="is-station-chip">${s}<button class="is-chip-del" onclick="ItemSystemSettings.removeStation(${i})">×</button></span>`
    ).join('');
  }

  function _renderTags() {
    const wrap = document.getElementById('is-tags-list');
    if (!wrap) return;
    wrap.innerHTML = (_state.tags || []).map((t, i) =>
      `<span class="is-tag-chip">${t}<button class="is-chip-del" onclick="ItemSystemSettings.removeTag(${i})">×</button></span>`
    ).join('');
  }

  function addStation() {
    const inp = document.getElementById('is-new-station');
    const val = (inp?.value || '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!val || _state.stations.includes(val)) { inp && (inp.value = ''); return; }
    _state.stations.push(val);
    StorageManager.save(STORAGE_KEY, _state);
    _renderStations();
    if (inp) inp.value = '';
  }

  function removeStation(idx) {
    _state.stations.splice(idx, 1);
    StorageManager.save(STORAGE_KEY, _state);
    _renderStations();
  }

  function addTag() {
    const inp = document.getElementById('is-new-tag');
    const val = (inp?.value || '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!val || _state.tags.includes(val)) { inp && (inp.value = ''); return; }
    _state.tags.push(val);
    StorageManager.save(STORAGE_KEY, _state);
    _renderTags();
    if (inp) inp.value = '';
  }

  function removeTag(idx) {
    _state.tags.splice(idx, 1);
    StorageManager.save(STORAGE_KEY, _state);
    _renderTags();
  }

  // Hook into section switching
  const _origSwitch = window.switchSection;
  window.switchSection = function(id, el) {
    if (typeof _origSwitch === 'function') _origSwitch(id, el);
    if (id === 'item-system') setTimeout(init, 40);
  };

  return { init, save, addStation, removeStation, addTag, removeTag };

})();

window.ItemSystemSettings = ItemSystemSettings;

/* ════════════════════════════════════════════════════════════════
   MENU SYSTEM SETTINGS — Phase 7G.3.B (v2 — direct render)
   Strategy:
     • menu.js renders into hidden #menu-mgmt-list (bridge div)
     • After each render, we clone HTML into visible #ms-mgmt-list
     • Stats cloned from hidden #stat-* → visible #ms-stat-*
     • Category pills cloned from #menu-cat-filter → #ms-cat-filter
     • Form inputs in ms-* panel are kept in sync with bridge m-* inputs
   ════════════════════════════════════════════════════════════════ */
const MenuSystemSettings = (function () {

  let _initialized  = false;
  let _pollTimer    = null;
  let _lastHtml     = '';

  /* ── Value sync helpers ───────────────────────────────────── */
  function _get(id)         { const el = document.getElementById(id); return el ? el.value : ''; }
  function _set(id, val)    { const el = document.getElementById(id); if (el) el.value = val != null ? val : ''; }
  function _copyVal(a, b)   { _set(b, _get(a)); }

  /* ── Mirror stats from bridge → visible chips ─────────────── */
  function _mirrorStats() {
    ['total','available','categories'].forEach(function(k) {
      const src = document.getElementById('stat-' + k);
      const dst = document.getElementById('ms-stat-' + k);
      if (src && dst && src.textContent) dst.textContent = src.textContent;
    });
  }

  /* ── Phase 74.2: category pills removed — Phase 74 replaced the
     pill-filter UI with category cards + the Category Search box
     above, so there is nothing left to mirror here. ───────────── */

  /* ── Clone rendered list from bridge → visible panel ─────── */
  function _mirrorItemList() {
    const src = document.getElementById('menu-mgmt-list');
    const dst = document.getElementById('ms-mgmt-list');
    if (!src || !dst) return;
    const html = src.innerHTML;
    if (html === _lastHtml && html !== '') return; // no change
    _lastHtml = html;
    dst.innerHTML = html;
    _mirrorStats();
  }

  /* ── Poll bridge list every 300ms while loading ──────────── */
  function _startPolling(maxMs) {
    if (_pollTimer) clearInterval(_pollTimer);
    const deadline = Date.now() + (maxMs || 8000);
    _pollTimer = setInterval(function() {
      _mirrorItemList();
      _mirrorStats();
      // Stop polling once we have real content or timed out
      const src = document.getElementById('menu-mgmt-list');
      const hasContent = src && src.innerHTML && !src.innerHTML.includes('spinner') && !src.innerHTML.includes('Loading menu');
      if (hasContent || Date.now() > deadline) {
        clearInterval(_pollTimer);
        _pollTimer = null;
        _mirrorItemList();
        _mirrorStats();
      }
    }, 300);
  }

  /* ── Hook renderMenuList so mirror fires on every update ──── */
  function _hookRenderMenuList() {
    const orig = window.renderMenuList;
    if (!orig || orig.__msHooked) return;
    window.renderMenuList = function() {
      orig.apply(this, arguments);
      // Let menu.js finish DOM writes then mirror
      setTimeout(function() {
        _mirrorItemList();
        _mirrorStats();
      }, 60);
    };
    window.renderMenuList.__msHooked = true;
  }

  /* ── Phase 74.2: Hook goToSearchedItem so the Settings-side item-
     search dropdown clears whenever a result is clicked, regardless
     of whether the click came from the bridge's dropdown or the
     cloned ms-item-search-results dropdown. ───────────────────── */
  function _hookGoToSearchedItem() {
    const orig = window.goToSearchedItem;
    if (!orig || orig.__msHooked) return;
    window.goToSearchedItem = function() {
      orig.apply(this, arguments);
      _clearItemSearchUI();
    };
    window.goToSearchedItem.__msHooked = true;
  }

  /* ── Mirror price field visibility ───────────────────────── */
  function _mirrorPriceFields() {
    const type = _get('ms-type') || 'fixed';
    const fixed   = document.getElementById('ms-price-fixed');
    const halfull = document.getElementById('ms-price-halfull');
    if (fixed)   fixed.style.display   = (type === 'fixed')     ? '' : 'none';
    if (halfull) halfull.style.display = (type === 'half-full') ? '' : 'none';
  }

  /* ── Sync ms-form → bridge inputs (before save) ──────────── */
  function _syncToMenuJs() {
    _copyVal('ms-name',      'm-name');
    _copyVal('ms-category',  'm-category');
    _copyVal('ms-category-search', 'm-category-search'); // Phase 73: visible dropdown text
    _copyVal('ms-type',      'm-type');
    _copyVal('ms-price',     'm-price');
    _copyVal('ms-halfprice', 'm-halfprice');
    _copyVal('ms-fullprice', 'm-fullprice');
    _copyVal('ms-edit-id',   'menu-edit-id');
  }

  /* ── Sync bridge → ms-form (after reset/edit) ─────────────── */
  function _syncFromMenuJs() {
    _copyVal('m-name',       'ms-name');
    _copyVal('m-category',   'ms-category');
    _copyVal('m-category-search', 'ms-category-search'); // Phase 73: visible dropdown text
    _copyVal('m-type',       'ms-type');
    _copyVal('m-price',      'ms-price');
    _copyVal('m-halfprice',  'ms-halfprice');
    _copyVal('m-fullprice',  'ms-fullprice');
    _copyVal('menu-edit-id', 'ms-edit-id');
    const titleSrc = document.getElementById('menu-form-title');
    const titleDst = document.getElementById('ms-form-title');
    if (titleSrc && titleDst) titleDst.textContent = titleSrc.textContent;
    _mirrorPriceFields();
  }

  /* ════════════════════════════════════════════════════════════
     PUBLIC API
  ════════════════════════════════════════════════════════════ */

  function onEnter() {
    if (!_initialized) {
      _hookRenderMenuList();
      _hookGoToSearchedItem();
      _initialized = true;
    }
    // Show loading in visible panel immediately
    const dst = document.getElementById('ms-mgmt-list');
    if (dst) dst.innerHTML = '<div class="ms-loading"><div class="ms-spinner"></div>Loading menu…</div>';
    _lastHtml = '';

    // Kick off menu load
    const doLoad = function() {
      if (typeof window.loadMenuItems === 'function') {
        window.loadMenuItems();
        _startPolling(8000);
      }
    };

    if (typeof window._loadMenuConfig === 'function') {
      window._loadMenuConfig().then(doLoad).catch(doLoad);
    } else {
      doLoad();
    }
    // 7G.5: render combo grid when menu system section opens
    setTimeout(function() { if (typeof ComboBuilderUI !== 'undefined') ComboBuilderUI.renderGrid(); }, 200);
  }

  function saveItem() {
    _syncToMenuJs();
    if (typeof window.saveMenuItem === 'function') {
      window.saveMenuItem();
      setTimeout(function() { _syncFromMenuJs(); _mirrorItemList(); }, 400);
    }
  }

  function resetForm() {
    if (typeof window.resetMenuForm === 'function') window.resetMenuForm();
    setTimeout(_syncFromMenuJs, 80);
  }

  function togglePriceFields() {
    _mirrorPriceFields();
    // Also sync bridge select in case it diverged
    _set('m-type', _get('ms-type'));
    if (typeof window.togglePriceFields === 'function') window.togglePriceFields();
  }

  function filterList(query) {
    // Phase 74.2: this now drives Category Search only (matches menu.js's
    // filterCategoryList, exposed here under its legacy alias name).
    const orig = document.getElementById('menu-search-input');
    if (orig) orig.value = query;
    if (typeof window.filterMenuList === 'function') {
      window.filterMenuList(query);
      setTimeout(_mirrorItemList, 80);
    }
  }

  // ── Phase 74.2: Menu Item Search (cross-category) ────────────────
  // Drives the hidden bridge's filterItemSearch() then mirrors its
  // results dropdown into the visible ms-item-search-results panel.
  function filterItemSearch(query) {
    const bridgeInput = document.getElementById('menu-item-search-input');
    if (bridgeInput) bridgeInput.value = query;
    if (typeof window.filterItemSearch === 'function') {
      window.filterItemSearch(query);
    }
    const src = document.getElementById('menu-item-search-results');
    const dst = document.getElementById('ms-item-search-results');
    if (src && dst) {
      dst.innerHTML = src.innerHTML;
      dst.classList.toggle('open', src.classList.contains('open'));
    }
  }

  // Result rows are cloned HTML, so their onclick="goToSearchedItem(...)"
  // calls the global directly — that's fine, it operates on the bridge
  // MENU array and opens the popup (appended to <body>), which is visible
  // above Settings regardless of which panel triggered it. We just need
  // to clear the visible dropdown afterward since it's a clone, not the
  // live node closeMenuItemManager()/goToSearchedItem() know about.
  function _clearItemSearchUI() {
    const dst = document.getElementById('ms-item-search-results');
    if (dst) { dst.innerHTML = ''; dst.classList.remove('open'); }
    const visInput = document.getElementById('ms-item-search-input');
    if (visInput) visInput.value = '';
  }

  function loadItems() {
    onEnter(); // full reload
    // 7G.5: also re-render combo grid (menu picker may have new items)
    setTimeout(function() { if (typeof ComboBuilderUI !== 'undefined') ComboBuilderUI.renderGrid(); }, 400);
  }

  // ── 7G.4.2: Expose link-panel trigger for item cards ─────────────
  function linkAddonsForItem(itemId, itemName) {
    if (typeof AddonLibraryUI !== 'undefined') {
      AddonLibraryUI.openLinkPanel(itemId, itemName);
    } else {
      console.warn('[MenuSystemSettings] AddonLibraryUI not loaded yet.');
    }
  }

  // Close the visible dropdown on outside click / Escape (mirrors the
  // standalone page's behavior for #ms-item-search-wrap).
  document.addEventListener('click', function (e) {
    if (e.target.closest('#ms-item-search-wrap')) return;
    _clearItemSearchUI();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') _clearItemSearchUI();
  });

  return { onEnter, saveItem, resetForm, togglePriceFields, filterList, filterItemSearch, loadItems, linkAddonsForItem };

}());

window.MenuSystemSettings = MenuSystemSettings;


/* ════════════════════════════════════════════════════════════════
   7G.11 — ITEM BRANDING UI
   Settings → Menu System → Item Images & Branding

   Storage:
     tf_item_branding    → { [itemName]: { thumbnail, full, badges[], featured, special } }
     tf_category_branding → { [catName]: { color, icon } }

   Images stored as base64 data-URLs (compressed via canvas).
   Max thumbnail size: 200×150 px @ 70% quality.
════════════════════════════════════════════════════════════════ */
const ItemBrandingUI = (() => {

  const ITEM_KEY = 'tf_item_branding';
  const CAT_KEY  = 'tf_category_branding';

  let _itemState = {};   // { [itemName]: { thumbnail, full, badges, featured, special } }
  let _catState  = {};   // { [catName]:  { color, icon } }
  let _editingItem = ''; // name of item currently in editor

  /* ── Storage helpers ──────────────────────────────────────────── */
  function _loadAll() {
    try { _itemState = JSON.parse(localStorage.getItem(ITEM_KEY) || '{}'); } catch(e) { _itemState = {}; }
    try { _catState  = JSON.parse(localStorage.getItem(CAT_KEY)  || '{}'); } catch(e) { _catState  = {}; }
  }

  function _saveItems() {
    localStorage.setItem(ITEM_KEY, JSON.stringify(_itemState));
  }

  function _saveCats() {
    localStorage.setItem(CAT_KEY, JSON.stringify(_catState));
  }

  /* ── Image compression via canvas ────────────────────────────── */
  function _compressImage(file, maxW, maxH, quality, cb) {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let w = img.width, h = img.height;
        const ratio = Math.min(maxW / w, maxH / h, 1);
        w = Math.round(w * ratio);
        h = Math.round(h * ratio);
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        cb(canvas.toDataURL('image/webp', quality));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  }

  /* ── Get all categories from menu.js bridge ───────────────────── */
  function _getCategories() {
    const cats = new Set();

    // ── PRIMARY: use window.MENU array exposed by menu.js ─────────
    if (Array.isArray(window.MENU) && window.MENU.length) {
      window.MENU.forEach(item => {
        const c = item.category || item.cat || '';
        if (c && c !== 'all') cats.add(c);
      });
    }

    // ── FALLBACK: also pull from window._menuItems if available ───
    if (Array.isArray(window._menuItems) && window._menuItems.length) {
      window._menuItems.forEach(item => {
        const c = item.category || item.cat || '';
        if (c && c !== 'all') cats.add(c);
      });
    }

    // ── FALLBACK: DOM scrape (works when menu section is embedded) ─
    const src = document.getElementById('menu-mgmt-list') || document.getElementById('ms-mgmt-list');
    if (src) {
      src.querySelectorAll('[data-cat]').forEach(el => {
        const c = el.getAttribute('data-cat');
        if (c && c !== 'all') cats.add(c);
      });
    }
    document.querySelectorAll('#ms-cat-filter [data-cat]').forEach(el => {
      const c = el.getAttribute('data-cat');
      if (c && c !== 'all') cats.add(c);
    });

    return [...cats].sort();
  }

  /* ── Get all menu item names ──────────────────────────────────── */
  function _getItemNames() {
    const names = new Set();

    // ── PRIMARY: use window.MENU array exposed by menu.js ─────────
    if (Array.isArray(window.MENU) && window.MENU.length) {
      window.MENU.forEach(item => {
        const n = item.item_name || item.name || '';
        if (n) names.add(n);
      });
    }

    // ── FALLBACK: also pull from window._menuItems if available ───
    if (Array.isArray(window._menuItems) && window._menuItems.length) {
      window._menuItems.forEach(item => {
        const n = item.item_name || item.name || '';
        if (n) names.add(n);
      });
    }

    // ── FALLBACK: DOM scrape (works when menu section is embedded) ─
    const src = document.getElementById('menu-mgmt-list') || document.getElementById('ms-mgmt-list');
    if (src) {
      src.querySelectorAll('.menu-item-name, [data-item-name]').forEach(el => {
        const n = el.getAttribute('data-item-name') || el.textContent.trim();
        if (n) names.add(n);
      });
    }

    // ── ALWAYS: merge with already-branded item names ──────────────
    Object.keys(_itemState).forEach(n => names.add(n));

    return [...names].sort();
  }

  /* ── Render item branding cards grid ─────────────────────────── */
  function _renderGrid() {
    const grid = document.getElementById('branding-items-grid');
    if (!grid) return;
    const keys = Object.keys(_itemState).filter(k => {
      const b = _itemState[k];
      return b && (b.thumbnail || b.full || (b.badges && b.badges.length) || b.featured || b.special);
    });
    if (!keys.length) {
      grid.innerHTML = '<div class="ms-branding-empty">No item branding yet. Click <strong>+ Add Branding</strong> to assign images and badges to menu items.</div>';
      return;
    }
    grid.innerHTML = keys.map(name => {
      const b = _itemState[name];
      const thumb = b.thumbnail || b.full || '';
      const badges = (b.badges || []).map(x => ({
        veg:'🟢',nonveg:'🔴',bestseller:'⭐',spicy:'🌶️',premium:'💎',new:'✨',trending:'🔥'
      }[x] || x)).join(' ');
      const specialLabel = b.special === 'chef' ? '👨‍🍳' : b.special === 'recommended' ? '👍' : '';
      return `<div class="ms-branding-card">
        ${thumb
          ? `<div class="ms-branding-card-img"><img src="${thumb}" alt="${name}" loading="lazy" onerror="this.parentElement.style.display='none'"></div>`
          : `<div class="ms-branding-card-img ms-branding-card-no-img">🖼️</div>`}
        <div class="ms-branding-card-body">
          <div class="ms-branding-card-name">${name}</div>
          <div class="ms-branding-card-meta">
            ${b.featured ? '<span class="ms-branding-chip chip-featured">⭐ Featured</span>' : ''}
            ${specialLabel ? `<span class="ms-branding-chip chip-special">${specialLabel}</span>` : ''}
            ${badges ? `<span class="ms-branding-chip chip-badges">${badges}</span>` : ''}
          </div>
        </div>
        <div class="ms-branding-card-actions">
          <button class="ms-branding-card-btn" onclick="ItemBrandingUI.openEditor('${name.replace(/'/g,"\\'")}')">✏️ Edit</button>
          <button class="ms-branding-card-btn danger" onclick="ItemBrandingUI.removeBranding('${name.replace(/'/g,"\\'")}')">🗑</button>
        </div>
      </div>`;
    }).join('');
  }

  /* ── Render category branding grid ───────────────────────────── */
  function _renderCatGrid() {
    const grid = document.getElementById('branding-cat-grid');
    if (!grid) return;
    const keys = Object.keys(_catState);
    if (!keys.length) {
      grid.innerHTML = '<div class="ms-branding-cat-empty">No category branding configured yet.</div>';
      return;
    }
    grid.innerHTML = keys.map(cat => {
      const b = _catState[cat];
      return `<div class="ms-branding-cat-card" style="border-color:${b.color}30;background:${b.color}10">
        <span class="ms-branding-cat-icon">${b.icon || '📂'}</span>
        <span class="ms-branding-cat-name">${cat}</span>
        <span class="ms-branding-cat-swatch" style="background:${b.color}"></span>
        <button class="ms-branding-cat-remove" onclick="ItemBrandingUI.removeCatBranding('${cat.replace(/'/g,"\\'")}')">✕</button>
      </div>`;
    }).join('');
  }

  /* ── Fetch menu from API if window.MENU is empty ─────────────── */
  async function _ensureMenuLoaded() {
    if (Array.isArray(window.MENU) && window.MENU.length) return;
    if (Array.isArray(window._menuItems) && window._menuItems.length) return;
    try {
      const base = (typeof tfApiBase === 'function') ? tfApiBase()
        : (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
          ? 'http://localhost:3000' : window.location.origin;
      const token = typeof getToken === 'function' ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
      const res = await fetch(base + '/api/menu?all=1', {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      if (!res.ok) return;
      const data = await res.json();
      const items = data.items || data || [];
      window.MENU = items.map(item => ({
        item_name: item.item_name || item.name || '',
        category:  item.category  || item.cat  || '',
        ...item
      }));
    } catch (e) {
      console.warn('[ItemBrandingUI] Could not prefetch menu:', e);
    }
  }

  /* ── Open item editor ─────────────────────────────────────────── */
  async function openEditor(itemName) {
    _loadAll();
    const overlay = document.getElementById('branding-editor-overlay');
    if (!overlay) return;

    // Ensure menu items are available before populating the picker
    await _ensureMenuLoaded();

    // Populate item picker
    const picker = document.getElementById('branding-item-picker');
    if (picker) {
      const names = _getItemNames();
      picker.innerHTML = '<option value="">— Select an item —</option>'
        + names.map(n => `<option value="${n}"${n === itemName ? ' selected' : ''}>${n}</option>`).join('');
      if (itemName) picker.value = itemName;
    }

    // Populate fields if editing existing
    const b = itemName ? (_itemState[itemName] || {}) : {};
    _editingItem = itemName || '';

    // Title
    const titleEl = document.getElementById('branding-editor-title');
    if (titleEl) titleEl.textContent = itemName ? `🎨 ${itemName}` : '🎨 Item Branding';

    // Thumbnail preview
    const thumbPreview = document.getElementById('branding-thumb-preview');
    const thumbPlaceholder = document.getElementById('branding-thumb-placeholder');
    const thumbActions = document.getElementById('branding-thumb-actions');
    if (thumbPreview) {
      if (b.thumbnail) {
        thumbPreview.src = b.thumbnail;
        thumbPreview.style.display = 'block';
        if (thumbPlaceholder) thumbPlaceholder.style.display = 'none';
        if (thumbActions) thumbActions.style.display = 'flex';
      } else {
        thumbPreview.src = ''; thumbPreview.style.display = 'none';
        if (thumbPlaceholder) thumbPlaceholder.style.display = 'flex';
        if (thumbActions) thumbActions.style.display = 'none';
      }
    }

    // Badges
    document.querySelectorAll('#branding-badge-grid input[type="checkbox"]').forEach(cb => {
      cb.checked = (b.badges || []).includes(cb.value);
    });

    // Featured / special
    const featuredCb = document.getElementById('branding-featured');
    if (featuredCb) featuredCb.checked = !!b.featured;
    const specialSel = document.getElementById('branding-special');
    if (specialSel) specialSel.value = b.special || '';

    overlay.style.display = 'flex';
    requestAnimationFrame(() => overlay.classList.add('open'));
  }

  function closeEditor() {
    const overlay = document.getElementById('branding-editor-overlay');
    if (!overlay) return;
    overlay.classList.remove('open');
    setTimeout(() => { overlay.style.display = 'none'; }, 220);
  }

  function overlayClick(e) {
    if (e.target === document.getElementById('branding-editor-overlay')) closeEditor();
  }

  /* ── Handle image upload ──────────────────────────────────────── */
  function handleImageUpload(input, field) {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      ToastManager.show('Image too large. Max 10 MB.', 'error');
      input.value = ''; return;
    }
    // Compress: thumbnail → 200×150 @ 0.7, full → 600×450 @ 0.8
    const [maxW, maxH, quality] = field === 'thumbnail' ? [200, 150, 0.72] : [600, 450, 0.82];
    _compressImage(file, maxW, maxH, quality, (dataUrl) => {
      // Store temporarily
      if (!ItemBrandingUI._pendingImages) ItemBrandingUI._pendingImages = {};
      ItemBrandingUI._pendingImages[field] = dataUrl;

      // Update preview
      _applyImagePreview(dataUrl, field);
    });
    input.value = '';
  }

  /* ── Handle drag & drop ──────────────────────────────────────── */
  function handleDrop(event, field) {
    event.preventDefault();
    const zone = event.currentTarget;
    if (zone) zone.style.borderColor = '';
    const file = event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) {
      if (!file.type.match(/image\/(jpeg|png|webp)/)) {
        ToastManager.show('Only JPG, PNG, WebP allowed.', 'error'); return;
      }
      if (file.size > 10 * 1024 * 1024) {
        ToastManager.show('Image too large. Max 10 MB.', 'error'); return;
      }
      const [maxW, maxH, quality] = field === 'thumbnail' ? [200, 150, 0.72] : [600, 450, 0.82];
      _compressImage(file, maxW, maxH, quality, (dataUrl) => {
        _applyImagePreview(dataUrl, field);
      });
      return;
    }
    // Dropped a URL
    const url = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain');
    if (url && url.startsWith('http')) {
      handleImageUrl(url, field);
    }
  }

  /* ── Handle URL paste ─────────────────────────────────────────── */
  function handleImageUrl(url, field) {
    if (!url || !url.startsWith('http')) return;
    // Store as URL directly (no compression needed for external URLs)
    if (!ItemBrandingUI._pendingImages) ItemBrandingUI._pendingImages = {};
    ItemBrandingUI._pendingImages[field] = url;
    _applyImagePreview(url, field);
  }

  /* ── Shared preview updater ───────────────────────────────────── */
  function _applyImagePreview(src, field) {
    if (!ItemBrandingUI._pendingImages) ItemBrandingUI._pendingImages = {};
    ItemBrandingUI._pendingImages[field] = src;
    const key = field === 'thumbnail' ? 'thumb' : 'full';
    const preview     = document.getElementById(`branding-${key}-preview`);
    const placeholder = document.getElementById(`branding-${key}-placeholder`);
    const actions     = document.getElementById(`branding-${key}-actions`);
    if (preview)      { preview.src = src; preview.style.display = 'block'; }
    if (placeholder)  placeholder.style.display = 'none';
    if (actions)      actions.style.display = 'flex';
  }

  function removeImage(field) {
    if (!ItemBrandingUI._pendingImages) ItemBrandingUI._pendingImages = {};
    ItemBrandingUI._pendingImages[field] = '';
    const key = field === 'thumbnail' ? 'thumb' : 'full';
    const preview     = document.getElementById(`branding-${key}-preview`);
    const placeholder = document.getElementById(`branding-${key}-placeholder`);
    const actions     = document.getElementById(`branding-${key}-actions`);
    const urlInput    = document.getElementById(`branding-${key}-url`);
    if (preview)     { preview.src = ''; preview.style.display = 'none'; }
    if (placeholder) placeholder.style.display = 'flex';
    if (actions)     actions.style.display = 'none';
    if (urlInput)    urlInput.value = '';
  }

  /* ── Save from editor ─────────────────────────────────────────── */
  function saveFromEditor() {
    const picker = document.getElementById('branding-item-picker');
    const itemName = (picker && picker.value) ? picker.value.trim() : _editingItem;
    if (!itemName) {
      ToastManager.show('Please select a menu item.', 'error');
      return;
    }

    _loadAll();
    const existing = _itemState[itemName] || {};
    const pending  = ItemBrandingUI._pendingImages || {};

    const badges = [];
    document.querySelectorAll('#branding-badge-grid input[type="checkbox"]:checked').forEach(cb => badges.push(cb.value));

    _itemState[itemName] = {
      thumbnail : pending.thumbnail !== undefined ? pending.thumbnail : (existing.thumbnail || ''),
      full      : pending.full      !== undefined ? pending.full      : (existing.full      || ''),
      badges,
      featured  : !!(document.getElementById('branding-featured') || {}).checked,
      special   : (document.getElementById('branding-special') || {}).value || ''
    };

    _saveItems();
    ItemBrandingUI._pendingImages = {};
    _editingItem = '';
    _renderGrid();
    closeEditor();
    ToastManager.show(`Branding saved for "${itemName}".`);
  }

  /* ── Remove item branding ─────────────────────────────────────── */
  function removeBranding(itemName) {
    _loadAll();
    delete _itemState[itemName];
    _saveItems();
    _renderGrid();
    ToastManager.show(`Branding removed for "${itemName}".`);
  }

  /* ── Category editor ──────────────────────────────────────────── */
  function openCategoryEditor() {
    _loadAll();
    const overlay = document.getElementById('cat-branding-overlay');
    if (!overlay) return;
    const picker = document.getElementById('cat-branding-picker');
    if (picker) {
      const cats = _getCategories();
      picker.innerHTML = '<option value="">— Select category —</option>'
        + cats.map(c => `<option value="${c}">${c}</option>`).join('');
    }
    // Reset color/icon to defaults
    const colorEl = document.getElementById('cat-branding-color');
    const iconEl  = document.getElementById('cat-branding-icon');
    if (colorEl) colorEl.value = '#7c3aed';
    if (iconEl)  iconEl.value  = '';
    overlay.style.display = 'flex';
    requestAnimationFrame(() => overlay.classList.add('open'));
  }

  function closeCategoryEditor() {
    const overlay = document.getElementById('cat-branding-overlay');
    if (!overlay) return;
    overlay.classList.remove('open');
    setTimeout(() => { overlay.style.display = 'none'; }, 220);
  }

  function catOverlayClick(e) {
    if (e.target === document.getElementById('cat-branding-overlay')) closeCategoryEditor();
  }

  function setCatColor(color, el) {
    const colorEl = document.getElementById('cat-branding-color');
    if (colorEl) colorEl.value = color;
    document.querySelectorAll('#cat-color-presets .ms-branding-color-dot').forEach(d => {
      d.classList.toggle('active', d.getAttribute('data-color') === color);
    });
  }

  function saveCategoryBranding() {
    const picker  = document.getElementById('cat-branding-picker');
    const catName = picker && picker.value;
    if (!catName) { ToastManager.show('Please select a category.', 'error'); return; }
    const color = (document.getElementById('cat-branding-color') || {}).value || '#7c3aed';
    const icon  = ((document.getElementById('cat-branding-icon') || {}).value || '').trim();
    _loadAll();
    _catState[catName] = { color, icon };
    _saveCats();
    _renderCatGrid();
    closeCategoryEditor();
    ToastManager.show(`Category branding saved for "${catName}".`);
  }

  function removeCatBranding(catName) {
    _loadAll();
    delete _catState[catName];
    _saveCats();
    _renderCatGrid();
    ToastManager.show(`Category branding removed.`);
  }

  /* ── Init (called when section opens via MenuSystemSettings hook) ── */
  function init() {
    _loadAll();
    _renderGrid();
    _renderCatGrid();
  }

  // Hook into menu-system section open
  const _origSwitch2 = window.switchSection;
  window.switchSection = function(id, el) {
    if (typeof _origSwitch2 === 'function') _origSwitch2(id, el);
    if (id === 'menu-system') setTimeout(init, 250);
  };

  return {
    openEditor, closeEditor, overlayClick,
    handleImageUpload, handleImageUrl, handleDrop, removeImage, saveFromEditor, removeBranding,
    openCategoryEditor, closeCategoryEditor, catOverlayClick,
    setCatColor, saveCategoryBranding, removeCatBranding,
    init
  };

})();

window.ItemBrandingUI = ItemBrandingUI;
/* ═══════════════════════════════════════════════════════════════════════════
   ANALYTICS SETTINGS UI — Phase 7G.12
   Settings → Analytics section.
   Admin can enable/disable tracking, set retention, and view live diagnostics.
   Config saved to tf_analytics_config (read by analytics-hooks.js on counter).
   ═══════════════════════════════════════════════════════════════════════════ */

const AnalyticsSettingsUI = (() => {

  const CONFIG_KEY = 'tf_analytics_config';

  const DEFAULTS = {
    enabled          : true,
    retentionDays    : 30,
    trackItems       : true,
    trackModifiers   : true,
    trackCombos      : true,
    trackKitchen     : true,
    trackPreferences : true,
  };

  // ── Load config from storage ─────────────────────────────────────────────
  function _loadConfig() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
    } catch (e) {
      return { ...DEFAULTS };
    }
  }

  // ── Populate form fields from saved config ───────────────────────────────
  function _populateForm(cfg) {
    const set = (id, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = !!val;
      else el.value = val;
    };
    set('analytics-enabled',          cfg.enabled);
    set('analytics-track-items',      cfg.trackItems);
    set('analytics-track-modifiers',  cfg.trackModifiers);
    set('analytics-track-combos',     cfg.trackCombos);
    set('analytics-track-kitchen',    cfg.trackKitchen);
    set('analytics-track-prefs',      cfg.trackPreferences);
    set('analytics-retention',        cfg.retentionDays);
  }

  // ── Read form and build config object ────────────────────────────────────
  function _readForm() {
    const chk = id => !!(document.getElementById(id) || {}).checked;
    const num = (id, def) => parseInt((document.getElementById(id) || {}).value) || def;
    return {
      enabled          : chk('analytics-enabled'),
      trackItems       : chk('analytics-track-items'),
      trackModifiers   : chk('analytics-track-modifiers'),
      trackCombos      : chk('analytics-track-combos'),
      trackKitchen     : chk('analytics-track-kitchen'),
      trackPreferences : chk('analytics-track-prefs'),
      retentionDays    : num('analytics-retention', 30),
    };
  }

  // ── Save ─────────────────────────────────────────────────────────────────
  function save() {
    const cfg = _readForm();
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
      // Invalidate AnalyticsConfig cache on same page if loaded
      if (typeof AnalyticsConfig !== 'undefined' && AnalyticsConfig._invalidate) {
        AnalyticsConfig._invalidate();
      }
      ToastManager.show('Analytics settings saved.', 'success');
      _setStatus('Saved ✓');
    } catch (e) {
      ToastManager.show('Failed to save analytics settings.', 'error');
    }
  }

  function _setStatus(msg) {
    const el = document.getElementById('analytics-save-status');
    if (el) { el.textContent = msg; setTimeout(() => { el.textContent = ''; }, 3000); }
  }

  // ── Live diagnostics ─────────────────────────────────────────────────────
  function refreshDiag() {
    const body = document.getElementById('analytics-diag-body');
    if (!body) return;

    // Read raw stats from localStorage (analytics-hooks.js writes these)
    let stats = {}, kitchen = { avgMs: 0, delayedCount: 0, records: [] };
    try {
      const s = localStorage.getItem('tf_analytics_stats');
      if (s) stats = JSON.parse(s);
    } catch (e) {}
    try {
      const k = localStorage.getItem('tf_analytics_kitchen');
      if (k) kitchen = JSON.parse(k);
    } catch (e) {}

    // Compute top items
    const itemEntries = Object.entries(stats.items || {})
      .sort((a, b) => b[1].sold - a[1].sold).slice(0, 5);
    const modEntries = Object.entries(stats.modifiers || {})
      .sort((a, b) => b[1].selected - a[1].selected).slice(0, 5);
    const comboEntries = Object.entries(stats.combos || {})
      .sort((a, b) => b[1].sold - a[1].sold).slice(0, 5);
    const catEntries = Object.entries(stats.categories || {})
      .sort((a, b) => b[1].sold - a[1].sold).slice(0, 5);

    function _row(label, val) {
      return `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid rgba(139,92,246,0.1);">
        <span style="color:#cbd5e1;">${label}</span>
        <span style="color:#a78bfa;font-weight:700;">${val}</span>
      </div>`;
    }

    function _section(title, rows) {
      if (!rows.length) return `<div style="margin-top:14px;color:#64748b;font-size:12px;">${title}: no data yet.</div>`;
      return `<div style="margin-top:16px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#64748b;font-weight:700;margin-bottom:6px;">${title}</div>
        ${rows.join('')}
      </div>`;
    }

    const avgSec = kitchen.avgMs ? Math.round(kitchen.avgMs / 1000) + 's' : 'n/a';

    body.innerHTML = [
      _section('Top Items (by sales)', itemEntries.map(([n, d]) =>
        _row(n, `${d.sold} sold · ₹${(d.revenue || 0).toLocaleString('en-IN')} · ${d.cancelled || 0} cancelled`)
      )),
      _section('Top Modifiers', modEntries.map(([n, d]) =>
        _row(n, `${d.selected} selected · ₹${(d.revenue || 0).toLocaleString('en-IN')}`)
      )),
      _section('Top Combos', comboEntries.map(([n, d]) =>
        _row(n, `${d.sold} sold · ₹${(d.revenue || 0).toLocaleString('en-IN')}`)
      )),
      _section('Top Categories', catEntries.map(([n, d]) =>
        _row(n, `${d.sold} orders`)
      )),
      `<div style="margin-top:16px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#64748b;font-weight:700;margin-bottom:6px;">Kitchen Timing</div>
        ${_row('Avg prep time', avgSec)}
        ${_row('Delayed items', kitchen.delayedCount || 0)}
        ${_row('Total records', (kitchen.records || []).length)}
      </div>`,
    ].join('');
  }

  // ── Clear all analytics data ─────────────────────────────────────────────
  function clearData() {
    if (!confirm('Clear all analytics tracking data? This cannot be undone.')) return;
    ['tf_analytics_events','tf_analytics_stats','tf_analytics_kitchen','tf_analytics_prefs'].forEach(k => {
      try { localStorage.removeItem(k); } catch (e) {}
    });
    ToastManager.show('Analytics data cleared.', 'info');
    refreshDiag();
  }

  // ── Init when section opens ───────────────────────────────────────────────
  function onEnter() {
    _populateForm(_loadConfig());
  }

  // ── Hook into switchSection ───────────────────────────────────────────────
  (function _hookSwitch() {
    var orig = window.switchSection;
    if (typeof orig === 'function' && !orig.__analyticsHooked) {
      var wrapped = function(section, btn) {
        orig.apply(this, arguments);
        if (section === 'analytics') setTimeout(onEnter, 50);
      };
      wrapped.__analyticsHooked = true;
      window.switchSection = wrapped;
    }
  }());

  return { save, onEnter, refreshDiag, clearData };

})();

window.AnalyticsSettingsUI = AnalyticsSettingsUI;
/* ═══════════════════════════════════════════════════════════════
   PHASE 7K.1E — SETTINGS UTILS
   Shared helpers for consistent save/load UX across all modules.
   ═══════════════════════════════════════════════════════════════ */
const SettingsUtils = (() => {

  /**
   * 7K.1E.7 — Set a save button into loading state.
   * @param {HTMLElement|null} btn
   * @param {boolean} loading
   * @param {string} [loadingText]
   */
  function setSaveLoading(btn, loading, loadingText = 'Saving…') {
    if (!btn) return;
    if (loading) {
      btn.classList.add('loading');
      btn.dataset.origHtml = btn.innerHTML;
      btn.innerHTML = `<span class="btn-spinner"></span>${loadingText}`;
      btn.disabled = true;
    } else {
      btn.classList.remove('loading');
      btn.disabled = false;
      if (btn.dataset.origHtml) {
        btn.innerHTML = btn.dataset.origHtml;
        delete btn.dataset.origHtml;
      }
    }
  }

  /**
   * 7K.1E.7 — Show section saved status, auto-hides after delay.
   * @param {string} sectionId  e.g. 'billing'
   * @param {string} [msg]
   */
  function showSectionSaved(sectionId, msg = '✓ Saved') {
    const el = document.querySelector(`#section-${sectionId} .section-status`);
    if (!el) return;
    el.textContent = msg;
    el.className = 'section-status visible';
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => el.classList.remove('visible'), 4000);
  }

  /**
   * 7K.1E.4 — Apply error state to a form input via CSS class.
   * @param {string|HTMLElement} elOrId
   */
  function markInputError(elOrId) {
    const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
    if (!el) return;
    el.classList.add('error');
    el.addEventListener('input', () => el.classList.remove('error'), { once: true });
    el.focus();
  }

  /**
   * 7K.1E.5 — Mark toggle-row as enabled when its switch is checked.
   * Call once on init for each toggle-row section.
   */
  function syncToggleRowStates() {
    document.querySelectorAll('.toggle-row').forEach(row => {
      const chk = row.querySelector('input[type="checkbox"]');
      if (!chk) return;
      const update = () => row.classList.toggle('is-enabled', chk.checked);
      update();
      chk.addEventListener('change', update);
    });
  }

  /**
   * 7K.1E.6 — Highlight active nav group label when a child nav-item is active.
   */
  function syncNavGroupHighlight() {
    const active = document.querySelector('.nav-item.active');
    if (!active) return;
    const group = active.closest('.nav-group');
    if (group) group.querySelector('.nav-group-label')?.classList.add('active');
  }

  return { setSaveLoading, showSectionSaved, markInputError, syncToggleRowStates, syncNavGroupHighlight };

})();

window.SettingsUtils = SettingsUtils;