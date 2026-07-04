// ══════════════════════════════════════════════════════════════════════
//  TableFlow — Window Controls  (Phase 6E)
//  frontend/assets/js/shared/window-controls.js
//
//  Role-aware multi-window launch buttons for the dashboard.
//
//  Renders:
//    • Kitchen button          — all roles that can access dashboard
//    • Customer Display button — all roles that can access dashboard
//    • Intelligence button     — ADMIN / OWNER / RESTAURANT ONLY
//                                NEVER rendered or callable for staff
//
//  Usage:
//    <script src="../assets/js/shared/auth.js"></script>
//    <script src="../assets/js/shared/window-controls.js"></script>
//
//  Then in your dashboard HTML, add a container:
//    <div id="tf-window-controls"></div>
//
//  Or call manually:
//    TFWindowControls.init('#tf-window-controls');
//
//  In Electron the buttons call window.tableflow.* (preload bridge).
//  In browser (dev / web preview) they navigate directly to the URL.
// ══════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Role constants ─────────────────────────────────────────────────
  // 7F.1B.4 — Intelligence access is now checked via TF_AUTH.can() or
  // by reading permission metadata. The ADMIN_ROLES set is kept as a
  // fallback for when auth.js is not yet loaded.
  const ADMIN_ROLES = new Set(['admin', 'restaurant', 'owner', 'superadmin']);

  // ── Is running inside Electron? ───────────────────────────────────
  // window.tableflow is exposed by preload.js via contextBridge.
  function _isElectron() {
    return !!(global.tableflow && typeof global.tableflow.openKitchen === 'function');
  }

  // ── Current role from auth.js ────────────────────────────────────
  function _role() {
    if (typeof getRole === 'function') return (getRole() || '').toLowerCase().trim();
    // Fallback: read directly from localStorage
    return (
      localStorage.getItem('role') ||
      (() => {
        try {
          const u = JSON.parse(localStorage.getItem('tf_user') || 'null');
          return (u && u.role) || '';
        } catch { return ''; }
      })()
    ).toLowerCase().trim();
  }

  // ── Can this session open the Intelligence panel? ────────────────
  // 7F.1B.4 — prefers TF_AUTH.can() (metadata-driven); ADMIN_ROLES is fallback
  function canAccessIntelligence() {
    if (typeof TF_AUTH !== 'undefined' && typeof TF_AUTH.can === 'function') {
      return TF_AUTH.can('viewIntelligence');
    }
    return ADMIN_ROLES.has(_role());
  }

  // ─────────────────────────────────────────────────────────────────
  //  OPEN KITCHEN
  // ─────────────────────────────────────────────────────────────────
  async function openKitchen(opts) {
    if (_isElectron()) {
      const result = await global.tableflow.openKitchen(opts || {});
      if (!result.ok) {
        console.error('[WindowControls] openKitchen failed:', result.reason);
        _showError('Could not open Kitchen Display.\n' + (result.reason || ''));
      }
      return result;
    }
    // Browser fallback
    window.open('../kitchen/kitchen.html', 'tf_kitchen');
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────
  //  OPEN CUSTOMER DISPLAY
  // ─────────────────────────────────────────────────────────────────
  async function openCustomer() {
    if (_isElectron()) {
      const result = await global.tableflow.openCustomer();
      if (!result.ok) {
        console.error('[WindowControls] openCustomer failed:', result.reason);
        _showError('Could not open Customer Display.\n' + (result.reason || ''));
      }
      return result;
    }
    window.open('../customer-display/customer.html', 'tf_customer');
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────
  //  OPEN INTELLIGENCE
  //
  //  STAFF HARD BLOCK — function refuses to proceed for staff.
  //  Even if a staff user somehow calls this function, the main
  //  process re-validates the role and rejects the IPC call.
  //  Double-layer protection.
  // ─────────────────────────────────────────────────────────────────
  async function openIntelligence() {
    // ── Layer 1: renderer-side role check ─────────────────────────
    if (!canAccessIntelligence()) {
      console.warn('[WindowControls] 🚫 Intelligence access denied — role:', _role());
      _showError('Intelligence is restricted to admin and owner accounts.');
      return { ok: false, code: 'ROLE_DENIED' };
    }

    if (_isElectron()) {
      // ── Layer 2: main process will re-validate role ────────────
      const result = await global.tableflow.openIntelligence({ role: _role() });
      if (!result.ok) {
        console.error('[WindowControls] openIntelligence denied by main:', result.code, result.message);
        _showError(result.message || 'Could not open Intelligence Panel.');
      }
      return result;
    }

    // Browser fallback (still guarded)
    window.open('../intelligence/intelligence.html', 'tf_intelligence');
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────
  //  RENDER BUTTONS  (called by init())
  //
  //  Produces the launch buttons DOM and injects into container.
  //  Intelligence button is OMITTED entirely for staff — not just
  //  hidden with CSS (which could be overridden by DevTools).
  // ─────────────────────────────────────────────────────────────────
  function _renderButtons(container) {
    const isAdmin = canAccessIntelligence();

    // Clear container
    container.innerHTML = '';

    // ── Kitchen button ─────────────────────────────────────────
    const kitchenBtn = _makeBtn({
      icon:    '🍳',
      label:   'Kitchen',
      title:   'Open Kitchen Display',
      cls:     'tf-win-btn tf-win-btn--kitchen',
      onClick: () => openKitchen(),
    });
    container.appendChild(kitchenBtn);

    // ── Customer Display button ─────────────────────────────────
    const customerBtn = _makeBtn({
      icon:    '🖥️',
      label:   'Customer Display',
      title:   'Open Customer Display',
      cls:     'tf-win-btn tf-win-btn--customer',
      onClick: () => openCustomer(),
    });
    container.appendChild(customerBtn);

    // ── Intelligence button — ONLY for admin/owner ──────────────
    // Staff users never see this button in the DOM at all.
    if (isAdmin) {
      const intelBtn = _makeBtn({
        icon:    '📊',
        label:   'Intelligence',
        title:   'Open Intelligence Panel',
        cls:     'tf-win-btn tf-win-btn--intelligence',
        onClick: () => openIntelligence(),
      });
      container.appendChild(intelBtn);
    }

    // ── Kitchen Fullscreen button ───────────────────────────────
    const fsBtn = _makeBtn({
      icon:    '⛶',
      label:   'Kitchen (Fullscreen)',
      title:   'Open Kitchen in Fullscreen / Kiosk Mode',
      cls:     'tf-win-btn tf-win-btn--kitchen-fs',
      onClick: () => openKitchen({ fullscreen: true }),
    });
    container.appendChild(fsBtn);
  }

  function _makeBtn({ icon, label, title, cls, onClick }) {
    const btn = document.createElement('button');
    btn.className = cls;
    btn.title     = title;
    btn.innerHTML = `<span class="tf-win-btn-icon">${icon}</span><span class="tf-win-btn-label">${label}</span>`;
    btn.addEventListener('click', onClick);
    return btn;
  }

  // ─────────────────────────────────────────────────────────────────
  //  INJECT STYLES  (minimal, overridable)
  // ─────────────────────────────────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('tf-win-ctrl-styles')) return;
    const style = document.createElement('style');
    style.id = 'tf-win-ctrl-styles';
    style.textContent = `
      .tf-win-controls {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: center;
      }
      .tf-win-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 14px;
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 8px;
        background: rgba(255,255,255,0.06);
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s, transform 0.1s;
        font-family: inherit;
        white-space: nowrap;
      }
      .tf-win-btn:hover {
        background: rgba(255,255,255,0.12);
        border-color: rgba(255,255,255,0.25);
        transform: translateY(-1px);
      }
      .tf-win-btn:active { transform: translateY(0); }
      .tf-win-btn-icon { font-size: 14px; line-height: 1; }

      /* Kitchen — emerald tint */
      .tf-win-btn--kitchen,
      .tf-win-btn--kitchen-fs {
        border-color: rgba(16,185,129,0.3);
        background: rgba(16,185,129,0.08);
      }
      .tf-win-btn--kitchen:hover,
      .tf-win-btn--kitchen-fs:hover {
        background: rgba(16,185,129,0.18);
        border-color: rgba(16,185,129,0.5);
      }

      /* Customer — blue tint */
      .tf-win-btn--customer {
        border-color: rgba(59,130,246,0.3);
        background: rgba(59,130,246,0.08);
      }
      .tf-win-btn--customer:hover {
        background: rgba(59,130,246,0.18);
        border-color: rgba(59,130,246,0.5);
      }

      /* Intelligence — violet tint — admin/owner ONLY */
      .tf-win-btn--intelligence {
        border-color: rgba(124,58,237,0.3);
        background: rgba(124,58,237,0.08);
      }
      .tf-win-btn--intelligence:hover {
        background: rgba(124,58,237,0.18);
        border-color: rgba(124,58,237,0.5);
      }
    `;
    document.head.appendChild(style);
  }

  // ─────────────────────────────────────────────────────────────────
  //  ERROR HELPER
  // ─────────────────────────────────────────────────────────────────
  function _showError(msg) {
    // Use existing notify system if available
    if (typeof showNotification === 'function') {
      showNotification(msg, 'error');
    } else if (typeof alert === 'function') {
      alert(msg);
    }
    console.error('[WindowControls]', msg);
  }

  // ─────────────────────────────────────────────────────────────────
  //  PUBLIC: init(selector)
  //  Renders window-control buttons into the given container.
  //  Defaults to '#tf-window-controls' if omitted.
  // ─────────────────────────────────────────────────────────────────
  function init(selector) {
    _injectStyles();
    const sel       = selector || '#tf-window-controls';
    const container = typeof sel === 'string'
      ? document.querySelector(sel)
      : sel;

    if (!container) {
      console.warn('[WindowControls] Container not found:', sel);
      return;
    }

    container.classList.add('tf-win-controls');
    _renderButtons(container);
    console.log('[WindowControls] Initialized. Role:', _role(), '| admin?', canAccessIntelligence());
  }

  // ─────────────────────────────────────────────────────────────────
  //  PUBLIC API
  // ─────────────────────────────────────────────────────────────────
  global.TFWindowControls = {
    init,
    openKitchen,
    openCustomer,
    openIntelligence,
    canAccessIntelligence,
  };

})(window);