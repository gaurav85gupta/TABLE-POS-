// ═══════════════════════════════════════════════════════════════════════════
//  shared/operator-chip.js — NextGenAutomations POS
//  Phase 7F.3.3 — Operator Identity Chip (Shared Renderer)
//
//  WHAT THIS FILE IS:
//    Reusable renderer for the operator identity chip shown in every page navbar.
//    Reads from CurrentStaff + RoleRegistry and updates the chip DOM in-place.
//    Works on counter, settings, kitchen, table — any page with the chip HTML.
//
//  LOAD ORDER (after these are already on the page):
//    role-registry.js → current-staff.js → operator-chip.js
//
//  CHIP HTML REQUIRED ON EACH PAGE (in the navbar/header):
//    <div id="operator-chip" class="operator-chip" title="" aria-label="Current operator">
//      <span id="operator-chip-avatar" class="operator-chip__avatar" aria-hidden="true"></span>
//      <span class="operator-chip__info">
//        <span id="operator-chip-name"  class="operator-chip__name">—</span>
//        <span id="operator-chip-badge" class="operator-chip__badge"></span>
//      </span>
//    </div>
//
//  PUBLIC API:
//    OperatorChip.render()   — render/refresh the chip from CurrentStaff
//    OperatorChip.hide()     — force-hide the chip
//    OperatorChip.show()     — un-hide the chip
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  function render() {
    if (typeof CurrentStaff === 'undefined') return;

    var op      = CurrentStaff.get();
    var chip    = document.getElementById('operator-chip');
    var avatar  = document.getElementById('operator-chip-avatar');
    var nameEl  = document.getElementById('operator-chip-name');
    var badgeEl = document.getElementById('operator-chip-badge');

    if (!chip) return; // this page doesn't have the chip HTML

    // Hide chip for guest / unauthenticated sessions
    if (!op || !CurrentStaff.isLoggedIn()) {
      chip.setAttribute('data-hidden', '');
      return;
    }

    chip.removeAttribute('data-hidden');

    // Avatar — image > role emoji > first initial
    if (op.avatar) {
      avatar.innerHTML = '<img src="' + op.avatar + '" alt="" '
        + 'style="width:100%;height:100%;border-radius:50%;object-fit:cover">';
    } else if (typeof RoleRegistry !== 'undefined') {
      avatar.textContent = RoleRegistry.getRoleIcon(op.role);
      avatar.style.background = RoleRegistry.getRoleColor(op.role) + '22';
    } else {
      avatar.textContent = (op.name || 'O').charAt(0).toUpperCase();
    }

    // Name
    if (nameEl) nameEl.textContent = op.name || 'Operator';

    // Role badge — compact variant for navbar
    if (badgeEl) {
      if (typeof RoleRegistry !== 'undefined') {
        badgeEl.innerHTML = RoleRegistry.renderBadgeCompact(op.role);
      } else {
        badgeEl.textContent = op.role;
      }
    }

    // Tooltip
    chip.setAttribute('title',
      (op.name || 'Operator') + ' · ' + (op.role || '') + (op.mapped ? '' : ' (unmapped)')
    );

    console.log('[OperatorChip] Rendered — ' + op.name + ' (' + op.role + ')');
  }

  function hide() {
    var chip = document.getElementById('operator-chip');
    if (chip) chip.setAttribute('data-hidden', '');
  }

  function show() {
    var chip = document.getElementById('operator-chip');
    if (chip) chip.removeAttribute('data-hidden');
  }

  // ── Auto-render when CurrentStaff resolves ──────────────────────────────
  function _init() {
    if (typeof CurrentStaff !== 'undefined') {
      CurrentStaff.onReady(render);
    }
    // Re-render on cross-tab operator change
    if (typeof eventBus !== 'undefined') {
      eventBus.on('OPERATOR_CHANGED', render);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    _init();
  }

  global.OperatorChip = { render: render, hide: hide, show: show };

  console.log('[OperatorChip] ✅ Phase 7F.3.3 — Operator chip renderer loaded.');

}(window));
