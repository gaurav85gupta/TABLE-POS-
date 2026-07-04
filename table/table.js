/**
 * table.js — Table Page Controller
 * NextGenAutomations POS — Phase 7K.1G (Enterprise Floor Management Consistency)
 *
 * 7K.1G changes:
 *  - _replaceCard() helper: smooth no-flicker live card swaps
 *  - All card replacements use _replaceCard() (no-anim + fade-in class)
 *  - buildTableCard: item-count styled as badge, guest badge improved
 *  - statusLabel map expanded for operational clarity
 */

'use strict';

// ── State ──────────────────────────────────────────────────
let _activeFloor    = null;
let _countdown      = 15;
let _countdownTimer = null;
let _elapsedTimer   = null;

// ── Auth guard ─────────────────────────────────────────────
// FIX 7F.1D.FIX5 — Upgraded from bare token check to full RuntimeRouteGuard.protect().
// Previously only checked if a token existed; did not enforce PAGE_ROLES at all.
// Now: session check + restaurant scope + role-based page access enforced properly.
(function () {
  try {
    if (typeof RuntimeRouteGuard !== 'undefined') {
      // Full guard: session + scope + PAGE_ROLES['table'] check
      RuntimeRouteGuard.protect({ page: 'table', base: '..' });
    } else if (typeof getToken === 'function' && !getToken()) {
      // Fallback if bundle hasn't loaded (dev / direct open)
      window.location.replace('../login/login.html');
    }
  } catch (e) { /* auth.js not loaded — skip in dev */ }
})();

// ── Theme ──────────────────────────────────────────────────
(function initTheme() {
  const saved = localStorage.getItem('tf_theme') || 'dark';
  if (saved === 'light') document.body.classList.add('light');
  updateThemeBtn();
})();

function toggleTheme() {
  document.body.classList.toggle('light');
  const t = document.body.classList.contains('light') ? 'light' : 'dark';
  localStorage.setItem('tf_theme', t);
  updateThemeBtn();
}
function updateThemeBtn() {
  const btn = document.getElementById('theme-btn');
  if (btn) btn.textContent = document.body.classList.contains('light') ? '🌙' : '☀';
}

// ── Sidebar removed — stubs kept to prevent any legacy call errors ──
function toggleSidebar()  {}
function closeSidebarNav() {}

// ── Notifications (stub) ───────────────────────────────────
function toggleNotifications() {
  alert('Notifications panel — coming soon');
}

// ── Logout ─────────────────────────────────────────────────
function doLogout() {
  try {
    if (typeof TFSession !== 'undefined' && TFSession.cleanLogout) {
      TFSession.cleanLogout('../login/login.html');
      return;
    }
  } catch (e) {}
  localStorage.removeItem('tf_token');
  localStorage.removeItem('tf_user');
  window.location.replace('../login/login.html');
}

// ── Floor tabs ─────────────────────────────────────────────
function buildFloorTabs(floors) {
  const tabs = document.getElementById('floor-tabs');
  tabs.innerHTML = '';

  const allBtn = document.createElement('button');
  allBtn.className = 'floor-tab';
  allBtn.textContent = 'All';
  allBtn.dataset.floor = '__all__';
  allBtn.onclick = () => setFloor('__all__');
  tabs.appendChild(allBtn);

  floors.forEach(f => {
    const btn = document.createElement('button');
    btn.className = 'floor-tab';
    btn.textContent = f;
    btn.dataset.floor = f;
    btn.onclick = () => setFloor(f);
    tabs.appendChild(btn);
  });

  setFloor(_activeFloor || floors[0] || '__all__');
}

function setFloor(floor) {
  _activeFloor = floor;
  document.querySelectorAll('.floor-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.floor === floor);
  });
  document.querySelectorAll('.floor-section').forEach(sec => {
    if (floor === '__all__') {
      sec.classList.add('active');
    } else {
      sec.classList.toggle('active', sec.dataset.floor === floor);
    }
  });
}

// ── Table card builder ─────────────────────────────────────
function statusLabel(status) {
  const map = {
    available : 'Available',
    running   : 'Running',
    kot_sent  : 'KOT Sent',
    paid      : 'Paid ✓',
    printed   : 'Bill Printed',
    pending   : 'Pay Now',
    reserved  : 'Reserved',
    on_hold   : 'On Hold',   // Phase 7E.4
    ordering  : 'Ordering',
    cooking   : 'Cooking',
    billing   : 'Billing',
  };
  return map[status] || status;
}

function buildTableCard(table) {
  const card = document.createElement('div');
  card.className = `table-card ${table.status}`;
  card.dataset.id = table.id;

  const isOccupied = ['running', 'kot_sent', 'printed', 'paid', 'pending', 'on_hold'].includes(table.status);

  // ── Live session badge: show item count when session has cart ──
  const session = (typeof TableSessionManager !== 'undefined')
    ? TableSessionManager.get(table.id) : null;
  const cartCount = (session && session.cart) ? session.cart.length : 0;

  // ── Phase 7E.5.1: kitchen status pill ─────────────────────────
  // Read from session.kitchen (never from session.status — lifecycle is separate)
  const kitchenStatus = (session && session.kitchen && session.kitchen.status) || null;
  let kitchenPill = '';
  if (kitchenStatus && isOccupied) {
    const kMap = {
      NEW:      { icon: '🆕', label: 'New',      cls: 'kitchen-new'      },
      PREPARING:{ icon: '🍳', label: 'Preparing', cls: 'kitchen-preparing'},
      READY:    { icon: '✅', label: 'Ready',     cls: 'kitchen-ready'    },
      SERVED:   { icon: '🍽️', label: 'Served',   cls: 'kitchen-served'   },
    };
    const k = kMap[kitchenStatus];
    if (k) {
      kitchenPill = `<div class="kitchen-pill ${k.cls}">${k.icon} ${k.label}</div>`;
    }
  }

  // ── ON_HOLD specific data ──────────────────────────────────────
  const isOnHold = table.status === 'on_hold';
  const holdReason = (session && session.holdReason) ? session.holdReason : '';
  const holdAt   = (session && session.holdAt)
    ? new Date(session.holdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';

  let innerHtml = `
    <div class="table-top">
      <div class="table-number">${table.label || table.id}</div>
      <div class="table-status-dot"></div>
    </div>
    <div class="table-status-label">${statusLabel(table.status)}</div>
  `;

  if (table.status === 'available') {
    innerHtml += `
      <div class="available-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M3 11l19-9-9 19-2-8-8-2z"/>
        </svg>
      </div>
    `;
  } else if (table.status === 'reserved') {
    innerHtml += `
      <div class="table-mid">
        <div class="table-note">${table.note || 'Reserved'}</div>
      </div>
    `;
  } else if (isOnHold) {
    // ── ON_HOLD card body ──────────────────────────────────────────────────
    innerHtml += `<div class="table-mid">`;
    innerHtml += `<div class="table-hold-icon">⏸</div>`;
    if (table.amount) {
      innerHtml += `<div class="table-amount">₹${table.amount.toLocaleString('en-IN')}</div>`;
    }
    if (cartCount > 0) {
      innerHtml += `<div class="table-item-count">${cartCount} item${cartCount !== 1 ? 's' : ''}</div>`;
    }
    if (holdAt) {
      innerHtml += `<div class="table-hold-time">Held at ${holdAt}</div>`;
    }
    if (holdReason) {
      innerHtml += `<div class="table-hold-reason">${holdReason}</div>`;
    }
    innerHtml += `</div>`;
  } else {
    innerHtml += `<div class="table-mid">`;
    if (table.elapsed) {
      innerHtml += `<div class="table-elapsed" data-started="${table.startedAt}">${table.elapsed}</div>`;
    }
    if (table.amount) {
      innerHtml += `<div class="table-amount">₹${table.amount.toLocaleString('en-IN')}</div>`;
    }
    if (cartCount > 0) {
      innerHtml += `<div class="table-item-count">${cartCount} item${cartCount !== 1 ? 's' : ''}</div>`;
    }
    // Phase 7E.5.1: kitchen status indicator
    if (kitchenPill) {
      innerHtml += kitchenPill;
    }
    innerHtml += `</div>`;
  }

  if (isOccupied) {
    // Phase 7F.3.5: waiter assignment via WaiterManager (with legacy fallback)
    var waiterChipHtml = '';
    var waiterName     = '';
    if (typeof WaiterManager !== 'undefined') {
      waiterChipHtml = WaiterManager.renderChip(table.id);
      waiterName     = WaiterManager.getWaiterName(table.id);
    } else {
      // Legacy fallback — plain string from session or table record
      if (session && session.meta && session.meta.waiter && session.meta.waiter.name) {
        waiterName = session.meta.waiter.name;
      } else if (table.waiter) {
        waiterName = table.waiter;
      }
      waiterChipHtml = waiterName
        ? `<span class="waiter-chip waiter-chip--assigned">🍽️ ${waiterName}</span>`
        : `<span class="waiter-chip waiter-chip--unassigned">Unassigned</span>`;
    }
    // Always show assign/change button — chip shown only when waiter assigned
    var assignBtnLabel = (waiterName && waiterName !== 'Unassigned') ? 'Change' : 'Assign';
    var assignBtnTitle = (waiterName && waiterName !== 'Unassigned') ? 'Reassign waiter' : 'Assign waiter';

    // 7E.3.2: merged table indicator badge
    var mergedTables = (session && session.meta && Array.isArray(session.meta.mergedTables))
      ? session.meta.mergedTables : [];
    var mergedBadge = mergedTables.length > 0
      ? `<span class="table-merged-badge" title="Merged with: ${mergedTables.map(m => m.tableId).join(', ')}">⊕ ${mergedTables.length} merged</span>`
      : '';

    innerHtml += `
      <div class="table-bottom">
        <div class="table-waiter" title="Waiter assignment">
          ${waiterChipHtml}
          <button class="table-assign-btn" data-id="${table.id}"
            title="${assignBtnTitle}"
            onclick="event.stopPropagation(); openWaiterAssignModal('${table.id}')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>
              <line x1="19" y1="8" x2="19" y2="14"/><line x1="16" y1="11" x2="22" y2="11"/>
            </svg>
            ${assignBtnLabel}
          </button>
        </div>
        <div class="table-covers">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
            <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
          </svg>
          ${table.covers || (session && session.meta && session.meta.covers) || '—'}
        </div>
      </div>
      ${mergedBadge}
    `;

    // Build action buttons without nested template literals (avoids TS1005 parse error)
    var _tid = table.id;
    var _actionHtml;
    if (isOnHold) {
      _actionHtml =
        '<button class="table-resume-btn" data-id="' + _tid + '" title="Resume order"' +
        ' onclick="event.stopPropagation(); resumeOrder(\'' + _tid + '\')">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<polygon points="5 3 19 12 5 21 5 3"/></svg>Resume</button>';
    } else if (table.status === 'paid') {
      _actionHtml =
        '<button class="table-clear-btn" data-id="' + _tid + '" title="Clear table and mark as available"' +
        ' onclick="event.stopPropagation(); clearTable(\'' + _tid + '\')">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<polyline points="3 6 5 6 21 6"/>' +
        '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
        '<path d="M10 11v6M14 11v6"/>' +
        '<path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>' +
        '</svg>Clear Table</button>';
    } else {
      _actionHtml =
        '<button class="table-hold-btn" data-id="' + _tid + '" title="Hold order"' +
        ' onclick="event.stopPropagation(); openHoldModal(\'' + _tid + '\')">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>' +
        '</svg>Hold</button>' +
        '<button class="table-transfer-btn" data-id="' + _tid + '" title="Transfer table"' +
        ' onclick="event.stopPropagation(); openTransferModal(\'' + _tid + '\')">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M5 12h14M15 6l6 6-6 6"/>' +
        '</svg>Transfer</button>' +
        '<button class="table-merge-btn" data-id="' + _tid + '" title="Merge tables"' +
        ' onclick="event.stopPropagation(); openMergeModal(\'' + _tid + '\')">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M8 7H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h4"/>' +
        '<path d="M16 7h4a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-4"/>' +
        '<path d="M8 12h8"/><path d="M11 9l3 3-3 3"/>' +
        '</svg>Merge</button>' +
        '<button class="table-split-btn" data-id="' + _tid + '" title="Split to table"' +
        ' onclick="event.stopPropagation(); openSplitModal(\'' + _tid + '\')">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M16 3h5v5"/><path d="M8 3H3v5"/>' +
        '<path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"/>' +
        '<path d="m15 9 6-6"/>' +
        '</svg>Split</button>';
    }
    innerHtml += '<div class="table-action-row">' + _actionHtml + '</div>';
  }

  card.innerHTML = innerHtml;
  card.addEventListener('click', () => onTableClick(table));
  return card;
}

function onTableClick(table) {
  if (table.status === 'reserved') {
    alert(`Table ${table.id} is reserved.\n${table.note || ''}`);
    return;
  }
  // Phase 7E.4: clicking a held table → offer to resume
  if (table.status === 'on_hold') {
    resumeOrder(table.id);
    return;
  }
  // For all other statuses (available, running, printed, pending) → open counter
  // TableManager.openTable() handles the ?restore=1 flag via TableSessionManager
  TableManager.openTable(table.id);
}

// ── Phase 7F.3.5: Waiter assignment modal trigger ──────────
/**
 * Opens the WaiterManager assignment modal for a table card.
 * After assigning/reassigning, re-renders the affected card in-place.
 *
 * @param {string} tableId
 */
function openWaiterAssignModal(tableId) {
  if (typeof WaiterManager === 'undefined') {
    console.warn('[Table] WaiterManager not loaded — cannot open assign modal.');
    return;
  }
  WaiterManager.openAssignModal(tableId, {
    onAssigned: function (assignment) {
      // Re-render just this card — no full DOM rebuild
      const existing = document.querySelector(`.table-card[data-id="${tableId}"]`);
      if (existing) {
        const table = (typeof TableManager !== 'undefined')
          ? TableManager.getTables().find(t => t.id === tableId) : null;
        if (table) _replaceCard(tableId, table);
      }
      // Broadcast so counter/kitchen tabs update
      if (typeof eventBus !== 'undefined' && assignment) {
        eventBus.emit('WAITER_ASSIGNED', {
          tableId    : tableId,
          waiterId   : assignment.waiterId,
          waiterName : assignment.waiterName,
        });
      }
    }
  });
}

// ── Floor sections builder ─────────────────────────────────
function buildFloorSections() {
  const container = document.getElementById('floor-sections');
  container.innerHTML = '';

  const floors = TableManager.getFloors();
  floors.forEach(floor => {
    const section = document.createElement('div');
    section.className = 'floor-section';
    section.dataset.floor = floor;

    section.innerHTML = `<div class="floor-label">${floor}</div>`;

    const grid = document.createElement('div');
    grid.className = 'table-grid';
    grid.id = `grid-${floor.replace(/\s+/g, '-')}`;

    TableManager.getTables(floor).forEach(t => grid.appendChild(buildTableCard(t)));

    section.appendChild(grid);
    container.appendChild(section);
  });
}

// ── 7K.1G.7 — Smooth live card replacement (no flicker) ────
/**
 * Replaces an existing table card in-place with a smooth fade-in.
 * Applies the no-anim class to suppress the stagger animation used
 * at initial render, preventing layout jump on realtime updates.
 */
function _replaceCard(tableId, tableData) {
  const existing = document.querySelector(`.table-card[data-id="${tableId}"]`);
  if (!existing || !tableData) return false;
  const newCard = buildTableCard(tableData);
  newCard.classList.add('no-anim', 'table-card--updating');
  existing.replaceWith(newCard);
  return true;
}

// ── Stats bar ──────────────────────────────────────────────
function updateStats() {
  const s = TableManager.stats();
  document.getElementById('stat-total').textContent     = s.total;
  document.getElementById('stat-available').textContent = s.available;
  document.getElementById('stat-running').textContent   = s.running;
  document.getElementById('stat-printed').textContent   = s.printed;
  document.getElementById('stat-pending').textContent   = s.pending;
  document.getElementById('stat-reserved').textContent  = s.reserved;

  const kotEl = document.getElementById('stat-kot-sent');
  if (kotEl) kotEl.textContent = s.kot_sent || 0;

  const paidEl = document.getElementById('stat-paid');
  if (paidEl) paidEl.textContent = s.paid || 0;

  // Phase 7E.4: on_hold stat chip
  const holdEl = document.getElementById('stat-on-hold');
  if (holdEl) holdEl.textContent = s.on_hold || 0;

  document.getElementById('stats-revenue').textContent  =
    '₹' + s.revenue.toLocaleString('en-IN');

  const badge = document.getElementById('notif-badge');
  if (badge) badge.style.display = s.pending > 0 ? 'block' : 'none';
}

// ── Live elapsed timers ────────────────────────────────────
function tickElapsed() {
  document.querySelectorAll('[data-started]').forEach(el => {
    const started = parseInt(el.dataset.started, 10);
    if (!started) return;
    const secs = Math.floor((Date.now() - started) / 1000);
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    el.textContent = m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
  });
}

// ── Refresh countdown ──────────────────────────────────────
function startCountdown() {
  _countdown = 15;
  clearInterval(_countdownTimer);
  _countdownTimer = setInterval(() => {
    _countdown--;
    const el = document.getElementById('refresh-countdown');
    if (el) el.textContent = _countdown;
    if (_countdown <= 0) _countdown = 15;
  }, 1000);
}

// ── Manual refresh ─────────────────────────────────────────
async function manualRefresh() {
  const icon = document.getElementById('refresh-icon');
  if (icon) {
    icon.style.transition = 'transform 0.6s ease';
    icon.style.transform  = 'rotate(360deg)';
    setTimeout(() => { icon.style.transform = ''; icon.style.transition = ''; }, 700);
  }
  await TableManager.load();
  renderAll();
  startCountdown();
}

// ── Full render ────────────────────────────────────────────
function renderAll() {
  const floors = TableManager.getFloors();
  buildFloorTabs(floors);
  buildFloorSections();
  updateStats();
  if (_activeFloor) setFloor(_activeFloor);
}

// ── Table Transfer Modal ───────────────────────────────────
/**
 * Phase 7E.3.1 — Transfer Modal
 *
 * Opens a modal listing only AVAILABLE tables.
 * Confirms before executing transfer.
 * Updates both cards in-place — no page refresh.
 */

let _transferSourceId = null; // tableId being transferred FROM

function openTransferModal(sourceTableId) {
  // Phase 7F.3.4 — Permission check
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeTransferTable()) return;
  }

  _transferSourceId = sourceTableId;

  // Collect available tables (exclude source)
  const allTables = TableManager.getTables();
  const available = allTables.filter(t =>
    t.status === 'available' && t.id !== sourceTableId
  );

  // Build modal markup
  const sourceTable = allTables.find(t => t.id === sourceTableId);
  const sourceLabel = sourceTable ? (sourceTable.label || sourceTable.id) : sourceTableId;
  const sourceAmount = sourceTable && sourceTable.amount
    ? `₹${sourceTable.amount.toLocaleString('en-IN')}` : '';
  const sourceStatus = sourceTable ? sourceTable.status : '';

  let targetListHtml = '';
  if (available.length === 0) {
    targetListHtml = `<div class="transfer-no-tables">No available tables to transfer to.</div>`;
  } else {
    targetListHtml = available.map(t => `
      <button class="transfer-target-btn" data-target-id="${t.id}" onclick="selectTransferTarget('${t.id}')">
        <span class="transfer-target-label">${t.label || t.id}</span>
        <span class="transfer-target-floor">${t.floor || ''}</span>
        <span class="transfer-target-badge">Available</span>
      </button>
    `).join('');
  }

  const modalHtml = `
    <div class="transfer-modal-overlay" id="transfer-modal-overlay" onclick="closeTransferModal()">
      <div class="transfer-modal" onclick="event.stopPropagation()">
        <div class="transfer-modal-header">
          <div class="transfer-modal-title">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20">
              <path d="M5 12h14M15 6l6 6-6 6"/>
            </svg>
            Transfer Table
          </div>
          <button class="transfer-modal-close" onclick="closeTransferModal()">✕</button>
        </div>

        <div class="transfer-modal-source">
          <div class="transfer-source-label">Moving from</div>
          <div class="transfer-source-chip">
            <span class="transfer-source-id">${sourceLabel}</span>
            ${sourceAmount ? `<span class="transfer-source-amount">${sourceAmount}</span>` : ''}
            <span class="transfer-source-status ${sourceStatus}">${statusLabel(sourceStatus)}</span>
          </div>
          <div class="transfer-arrow-line">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>
            </svg>
          </div>
          <div class="transfer-source-label">Select target table</div>
        </div>

        <div class="transfer-target-grid" id="transfer-target-grid">
          ${targetListHtml}
        </div>

        <div class="transfer-modal-confirm" id="transfer-confirm-row" style="display:none">
          <div class="transfer-confirm-text" id="transfer-confirm-text"></div>
          <div class="transfer-confirm-actions">
            <button class="transfer-btn-cancel" onclick="cancelTransferConfirm()">Cancel</button>
            <button class="transfer-btn-confirm" id="transfer-btn-confirm" onclick="executeTransfer()">Confirm Transfer</button>
          </div>
        </div>
      </div>
    </div>
  `;

  // Inject modal into DOM
  let existing = document.getElementById('transfer-modal-overlay');
  if (existing) existing.remove();
  document.body.insertAdjacentHTML('beforeend', modalHtml);
}

let _transferTargetId = null;

function selectTransferTarget(targetTableId) {
  _transferTargetId = targetTableId;

  // Highlight selected
  document.querySelectorAll('.transfer-target-btn').forEach(btn => {
    btn.classList.toggle('selected', btn.dataset.targetId === targetTableId);
  });

  // Show confirm row
  const allTables = TableManager.getTables();
  const src = allTables.find(t => t.id === _transferSourceId);
  const tgt = allTables.find(t => t.id === targetTableId);
  const srcLabel = src ? (src.label || src.id) : _transferSourceId;
  const tgtLabel = tgt ? (tgt.label || tgt.id) : targetTableId;

  const confirmRow  = document.getElementById('transfer-confirm-row');
  const confirmText = document.getElementById('transfer-confirm-text');
  if (confirmRow && confirmText) {
    confirmText.innerHTML = `Transfer <strong>${srcLabel}</strong> → <strong>${tgtLabel}</strong>?
      <span class="transfer-warn">All orders, items, and totals will move to ${tgtLabel}.</span>`;
    confirmRow.style.display = 'block';
  }
}

function cancelTransferConfirm() {
  _transferTargetId = null;
  document.querySelectorAll('.transfer-target-btn').forEach(btn => btn.classList.remove('selected'));
  const confirmRow = document.getElementById('transfer-confirm-row');
  if (confirmRow) confirmRow.style.display = 'none';
}

function executeTransfer() {
  if (!_transferSourceId || !_transferTargetId) return;

  const btn = document.getElementById('transfer-btn-confirm');
  if (btn) { btn.disabled = true; btn.textContent = 'Transferring…'; }

  const result = TableManager.transferTable(_transferSourceId, _transferTargetId);

  if (!result.ok) {
    alert('Transfer failed: ' + (result.error || 'Unknown error'));
    if (btn) { btn.disabled = false; btn.textContent = 'Confirm Transfer'; }
    return;
  }

  // ── Live UI update — no page refresh ────────────────────
  _applyTransferToUI(_transferSourceId, _transferTargetId, result.session);

  closeTransferModal();
  _transferSourceId = null;
  _transferTargetId = null;
}

/**
 * Surgically updates the two affected table cards in-place.
 * Falls back to a full renderAll() if targeted update fails.
 */
function _applyTransferToUI(sourceId, targetId, session) {
  try {
    const allTables = TableManager.getTables();

    // Source card → available
    const srcData = allTables.find(t => t.id === sourceId);
    const srcCard = document.querySelector(`.table-card[data-id="${sourceId}"]`);
    if (srcData) _replaceCard(sourceId, srcData);

    // Target card → active session
    const tgtData = allTables.find(t => t.id === targetId);
    const tgtCard = document.querySelector(`.table-card[data-id="${targetId}"]`);
    if (tgtData) _replaceCard(targetId, tgtData);

    updateStats();
    console.log('[Table][7E.3.1] Live UI updated: source=', sourceId, 'target=', targetId);
  } catch (e) {
    console.warn('[Table][7E.3.1] Targeted card update failed, falling back to renderAll:', e);
    renderAll();
  }
}

function closeTransferModal() {
  const overlay = document.getElementById('transfer-modal-overlay');
  if (overlay) overlay.remove();
  _transferSourceId = null;
  _transferTargetId = null;
}

// ── Table Merge Modal ──────────────────────────────────────
/**
 * Phase 7E.3.2 — Merge Modal
 *
 * Designates a primary table, then lets the user pick one or more
 * compatible active tables to merge into it.
 *
 * Compatible = active (not available, not paid).
 * Confirms combined total + covers before executing.
 */

let _mergePrimaryId    = null;
let _mergeSelectedIds  = new Set();

function openMergeModal(primaryTableId) {
  // Phase 7F.3.4 — Permission check
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeMergeTable()) return;
  }

  _mergePrimaryId   = primaryTableId;
  _mergeSelectedIds = new Set();

  const allTables   = TableManager.getTables();
  const primaryTbl  = allTables.find(t => t.id === primaryTableId);
  const primaryLabel = primaryTbl ? (primaryTbl.label || primaryTbl.id) : primaryTableId;

  // Compatible targets: active, not paid, not self
  const MERGEABLE_STATUSES = ['running', 'kot_sent', 'printed', 'pending'];
  const compatible = allTables.filter(t =>
    t.id !== primaryTableId &&
    MERGEABLE_STATUSES.includes(t.status)
  );

  let targetListHtml = '';
  if (compatible.length === 0) {
    targetListHtml = `<div class="merge-no-tables">No active tables available to merge.</div>`;
  } else {
    targetListHtml = compatible.map(t => {
      const session = (typeof TableSessionManager !== 'undefined') ? TableSessionManager.get(t.id) : null;
      const waiterName = (session && session.meta && session.meta.waiter && session.meta.waiter.name)
        || t.waiter || '';
      const covers = (session && session.meta && session.meta.covers) || t.covers || 0;
      const amount = t.amount ? `₹${t.amount.toLocaleString('en-IN')}` : '₹0';
      return `
        <button class="merge-target-btn" data-target-id="${t.id}" onclick="toggleMergeTarget('${t.id}')">
          <div class="merge-target-top">
            <span class="merge-target-label">${t.label || t.id}</span>
            <span class="merge-target-status ${t.status}">${statusLabel(t.status)}</span>
          </div>
          <div class="merge-target-info">
            <span class="merge-target-amount">${amount}</span>
            ${covers ? `<span class="merge-target-covers">👥 ${covers}</span>` : ''}
            ${waiterName ? `<span class="merge-target-waiter">👤 ${waiterName}</span>` : ''}
          </div>
          <div class="merge-target-check" aria-hidden="true">✓</div>
        </button>
      `;
    }).join('');
  }

  const primaryAmount = primaryTbl && primaryTbl.amount
    ? `₹${primaryTbl.amount.toLocaleString('en-IN')}` : '₹0';
  const primaryCovers = (primaryTbl && primaryTbl.covers)
    || (primaryTbl && primaryTbl.meta && primaryTbl.meta.covers) || 0;

  const modalHtml = `
    <div class="merge-modal-overlay" id="merge-modal-overlay" onclick="closeMergeModal()">
      <div class="merge-modal" onclick="event.stopPropagation()">
        <div class="merge-modal-header">
          <div class="merge-modal-title">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20">
              <path d="M8 7H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h4"/>
              <path d="M16 7h4a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-4"/>
              <path d="M8 12h8"/><path d="M11 9l3 3-3 3"/>
            </svg>
            Merge Tables
          </div>
          <button class="merge-modal-close" onclick="closeMergeModal()">✕</button>
        </div>

        <div class="merge-primary-section">
          <div class="merge-section-label">Billing master (primary)</div>
          <div class="merge-primary-chip">
            <span class="merge-primary-id">${primaryLabel}</span>
            <span class="merge-primary-amount">${primaryAmount}</span>
            ${primaryCovers ? `<span class="merge-primary-covers">👥 ${primaryCovers}</span>` : ''}
            <span class="merge-primary-badge">PRIMARY</span>
          </div>
          <div class="merge-section-label" style="margin-top:14px">Select tables to merge in</div>
        </div>

        <div class="merge-target-grid" id="merge-target-grid">
          ${targetListHtml}
        </div>

        <div class="merge-summary" id="merge-summary" style="display:none">
          <div class="merge-summary-row">
            <span class="merge-summary-label">Combined total</span>
            <span class="merge-summary-amount" id="merge-summary-amount">₹0</span>
          </div>
          <div class="merge-summary-row">
            <span class="merge-summary-label">Total covers</span>
            <span class="merge-summary-covers" id="merge-summary-covers">0</span>
          </div>
          <div class="merge-summary-row">
            <span class="merge-summary-label">Total items</span>
            <span class="merge-summary-items" id="merge-summary-items">0</span>
          </div>
        </div>

        <div class="merge-modal-footer">
          <button class="merge-btn-cancel" onclick="closeMergeModal()">Cancel</button>
          <button class="merge-btn-confirm" id="merge-btn-confirm" disabled onclick="executeMerge()">
            Merge Tables
          </button>
        </div>
      </div>
    </div>
  `;

  let existing = document.getElementById('merge-modal-overlay');
  if (existing) existing.remove();
  document.body.insertAdjacentHTML('beforeend', modalHtml);
}

function toggleMergeTarget(targetId) {
  if (_mergeSelectedIds.has(targetId)) {
    _mergeSelectedIds.delete(targetId);
  } else {
    _mergeSelectedIds.add(targetId);
  }

  // Update button visual state
  document.querySelectorAll('.merge-target-btn').forEach(btn => {
    btn.classList.toggle('selected', _mergeSelectedIds.has(btn.dataset.targetId));
  });

  _updateMergeSummary();
}

function _updateMergeSummary() {
  const confirmBtn = document.getElementById('merge-btn-confirm');
  const summary    = document.getElementById('merge-summary');

  if (_mergeSelectedIds.size === 0) {
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Merge Tables'; }
    if (summary) summary.style.display = 'none';
    return;
  }

  // Calculate combined preview
  const allTables  = TableManager.getTables();
  const primaryTbl = allTables.find(t => t.id === _mergePrimaryId);

  let totalAmount = primaryTbl ? (primaryTbl.amount || 0) : 0;
  let totalCovers = primaryTbl
    ? (primaryTbl.covers || (primaryTbl.meta && primaryTbl.meta.covers) || 0) : 0;
  let totalItems  = 0;

  // Count primary cart items
  const pSession = (typeof TableSessionManager !== 'undefined') ? TableSessionManager.get(_mergePrimaryId) : null;
  if (pSession && pSession.cart) totalItems += pSession.cart.length;

  _mergeSelectedIds.forEach(id => {
    const tbl = allTables.find(t => t.id === id);
    if (tbl) {
      totalAmount += tbl.amount || 0;
      totalCovers += tbl.covers || (tbl.meta && tbl.meta.covers) || 0;
    }
    const sec = (typeof TableSessionManager !== 'undefined') ? TableSessionManager.get(id) : null;
    if (sec && sec.cart) totalItems += sec.cart.length;
  });

  // Show summary
  if (summary) {
    summary.style.display = 'block';
    const amtEl = document.getElementById('merge-summary-amount');
    const covEl = document.getElementById('merge-summary-covers');
    const itmEl = document.getElementById('merge-summary-items');
    if (amtEl) amtEl.textContent = '₹' + totalAmount.toLocaleString('en-IN');
    if (covEl) covEl.textContent = totalCovers || '—';
    if (itmEl) itmEl.textContent = totalItems;
  }

  if (confirmBtn) {
    confirmBtn.disabled = false;
    const n = _mergeSelectedIds.size;
    confirmBtn.textContent = `Merge ${n} table${n > 1 ? 's' : ''} into ${_mergePrimaryId}`;
  }
}

function executeMerge() {
  if (!_mergePrimaryId || _mergeSelectedIds.size === 0) return;

  const btn = document.getElementById('merge-btn-confirm');
  if (btn) { btn.disabled = true; btn.textContent = 'Merging…'; }

  const secondaryIds = Array.from(_mergeSelectedIds);
  const result = TableManager.mergeTable(_mergePrimaryId, secondaryIds);

  if (!result.ok) {
    alert('Merge failed: ' + (result.error || 'Unknown error'));
    if (btn) { btn.disabled = false; btn.textContent = `Merge ${secondaryIds.length} table(s) into ${_mergePrimaryId}`; }
    return;
  }

  // ── Live UI update ───────────────────────────────────────
  _applyMergeToUI(_mergePrimaryId, secondaryIds, result.session);

  closeMergeModal();
}

/**
 * Surgically updates all affected table cards in-place.
 * Falls back to a full renderAll() if any targeted update fails.
 */
function _applyMergeToUI(primaryId, secondaryIds, session) {
  try {
    const allTables = TableManager.getTables();

    // Update primary card
    const primaryData = allTables.find(t => t.id === primaryId);
    const primaryCard = document.querySelector(`.table-card[data-id="${primaryId}"]`);
    if (primaryCard && primaryData) {
      _replaceCard(primaryData.id, primaryData);
    }

    // Update each secondary card → available
    secondaryIds.forEach(secId => {
      const secData = allTables.find(t => t.id === secId);
      const secCard = document.querySelector(`.table-card[data-id="${secId}"]`);
      if (secCard && secData) {
        _replaceCard(secData.id, secData);
      }
    });

    updateStats();
    console.log('[Table][7E.3.2] Live UI updated: primary=', primaryId, 'merged=', secondaryIds);
  } catch (e) {
    console.warn('[Table][7E.3.2] Targeted card update failed, falling back to renderAll:', e);
    renderAll();
  }
}

function closeMergeModal() {
  const overlay = document.getElementById('merge-modal-overlay');
  if (overlay) overlay.remove();
  _mergePrimaryId   = null;
  _mergeSelectedIds = new Set();
}

// ── Table Split Modal ──────────────────────────────────────
/**
 * Phase 7E.3.3.3 — Split To Table Modal
 *
 * 1. Shows source table's cart items with quantity steppers (select how many to move).
 * 2. Shows only AVAILABLE target tables.
 * 3. Live preview: source remaining vs target new totals.
 * 4. Executes via TableManager.splitTable() on confirm.
 */

let _splitSourceId       = null;
let _splitTargetId       = null;
let _splitSelections     = {};   // { itemKey: qtyToSplit }

function openSplitModal(sourceTableId) {
  // Phase 7F.3.4 — Permission check
  if (typeof PermissionEngine !== 'undefined') {
    if (!PermissionEngine.Actions.beforeSplitBill()) return;
  }

  _splitSourceId   = sourceTableId;
  _splitTargetId   = null;
  _splitSelections = {};

  const session = (typeof TableSessionManager !== 'undefined')
    ? TableSessionManager.get(sourceTableId) : null;

  if (!session || !session.cart || session.cart.length === 0) {
    alert('No items on ' + sourceTableId + ' to split.');
    return;
  }

  const allTables  = TableManager.getTables();
  const sourceTbl  = allTables.find(t => t.id === sourceTableId);
  const srcLabel   = sourceTbl ? (sourceTbl.label || sourceTbl.id) : sourceTableId;

  // Build item rows — one per cart item with a qty stepper
  const itemRowsHtml = session.cart.map(item => {
    const maxQty  = item.qty || 1;
    const itemKey = item.key || (item.name + ':' + (item.size || ''));
    // Ensure key is stored on the item object (may be missing on legacy data)
    const safeKey = itemKey.replace(/"/g, '&quot;');
    return `
      <div class="split-item-row" data-item-key="${safeKey}">
        <div class="split-item-info">
          <span class="split-item-name">${item.name}${item.size ? ' <em class="split-item-size">('+item.size+')</em>' : ''}</span>
          <span class="split-item-price">₹${(item.price * (item.qty || 1)).toLocaleString('en-IN')}</span>
        </div>
        <div class="split-item-controls">
          <span class="split-item-src-qty" id="split-src-qty-${safeKey}">On table: ${maxQty}</span>
          <div class="split-qty-stepper">
            <button class="split-step-btn" onclick="changeSplitQty('${safeKey}', -1, ${maxQty})" aria-label="Decrease">−</button>
            <span class="split-qty-val" id="split-qty-${safeKey}">0</span>
            <button class="split-step-btn" onclick="changeSplitQty('${safeKey}', +1, ${maxQty})" aria-label="Increase">+</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  // Available target tables only
  const availableTargets = allTables.filter(t =>
    t.id !== sourceTableId && t.status === 'available'
  );

  const targetListHtml = availableTargets.length === 0
    ? `<div class="split-no-tables">No available tables to split to.</div>`
    : availableTargets.map(t => `
        <button class="split-target-btn" data-target-id="${t.id}" onclick="selectSplitTarget('${t.id}')">
          <span class="split-target-label">${t.label || t.id}</span>
          <span class="split-target-status">Available</span>
        </button>
      `).join('');

  const modalHtml = `
    <div class="split-modal-overlay" id="split-modal-overlay" onclick="closeSplitModal()">
      <div class="split-modal" onclick="event.stopPropagation()">

        <div class="split-modal-header">
          <div class="split-modal-title">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                 stroke-linecap="round" stroke-linejoin="round" width="20" height="20">
              <path d="M16 3h5v5"/><path d="M8 3H3v5"/>
              <path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"/>
              <path d="m15 9 6-6"/>
            </svg>
            Split Table — ${srcLabel}
          </div>
          <button class="split-modal-close" onclick="closeSplitModal()">✕</button>
        </div>

        <div class="split-modal-body">

          <!-- Left: item selection -->
          <div class="split-col split-col-items">
            <div class="split-section-label">Select items &amp; quantities to move</div>
            <div class="split-item-list" id="split-item-list">
              ${itemRowsHtml}
            </div>
          </div>

          <!-- Right: target table + preview -->
          <div class="split-col split-col-target">
            <div class="split-section-label">Move to table</div>
            <div class="split-target-grid" id="split-target-grid">
              ${targetListHtml}
            </div>

            <div class="split-preview" id="split-preview" style="display:none">
              <div class="split-preview-row">
                <span class="split-preview-label">Source keeps</span>
                <span class="split-preview-val" id="split-preview-src">₹0 · 0 items</span>
              </div>
              <div class="split-preview-row">
                <span class="split-preview-label">Target receives</span>
                <span class="split-preview-val" id="split-preview-tgt">₹0 · 0 items</span>
              </div>
              <div class="split-preview-arrow" id="split-preview-arrow"></div>
            </div>
          </div>
        </div>

        <div class="split-modal-footer">
          <button class="split-btn-cancel" onclick="closeSplitModal()">Cancel</button>
          <button class="split-btn-confirm" id="split-btn-confirm" disabled onclick="executeSplit()">
            Split Items
          </button>
        </div>

      </div>
    </div>
  `;

  const existing = document.getElementById('split-modal-overlay');
  if (existing) existing.remove();
  document.body.insertAdjacentHTML('beforeend', modalHtml);
}

function changeSplitQty(itemKey, delta, maxQty) {
  const current = _splitSelections[itemKey] || 0;
  const next    = Math.max(0, Math.min(maxQty, current + delta));
  _splitSelections[itemKey] = next;

  const qtyEl = document.getElementById('split-qty-' + itemKey);
  if (qtyEl) qtyEl.textContent = next;

  _updateSplitState();
}

function selectSplitTarget(targetTableId) {
  _splitTargetId = targetTableId;
  document.querySelectorAll('.split-target-btn').forEach(btn => {
    btn.classList.toggle('selected', btn.dataset.targetId === targetTableId);
  });
  _updateSplitState();
}

function _updateSplitState() {
  // Count how many items are queued for split
  const selectedItems = Object.entries(_splitSelections)
    .filter(([, qty]) => qty > 0);

  const confirmBtn = document.getElementById('split-btn-confirm');
  const preview    = document.getElementById('split-preview');

  const canSplit   = selectedItems.length > 0 && _splitTargetId !== null;

  // Update confirm button
  if (confirmBtn) {
    confirmBtn.disabled    = !canSplit;
    confirmBtn.textContent = canSplit
      ? `Split ${selectedItems.length} item type${selectedItems.length > 1 ? 's' : ''} to ${_splitTargetId}`
      : 'Split Items';
  }

  // Build preview
  if (!preview) return;

  if (!canSplit) {
    preview.style.display = 'none';
    return;
  }

  const session = (typeof TableSessionManager !== 'undefined')
    ? TableSessionManager.get(_splitSourceId) : null;
  if (!session) return;

  const gstRate = (typeof TableSessionManager !== 'undefined' && TableSessionManager.GST_RATE)
    ? TableSessionManager.GST_RATE : 0.05;

  let srcSubtotal = 0;
  let srcItemCount = 0;
  let tgtSubtotal  = 0;
  let tgtItemCount = 0;

  (session.cart || []).forEach(item => {
    const itemKey  = item.key || (item.name + ':' + (item.size || ''));
    const maxQty   = item.qty || 1;
    const splitQty = _splitSelections[itemKey] || 0;
    const keepQty  = maxQty - splitQty;

    const unitPrice = Number(item.price) || 0;
    tgtSubtotal  += unitPrice * splitQty;
    tgtItemCount += splitQty > 0 ? 1 : 0;
    srcSubtotal  += unitPrice * keepQty;
    srcItemCount += keepQty > 0 ? 1 : 0;
  });

  const srcTotal = Math.round(srcSubtotal * (1 + gstRate) * 100) / 100;
  const tgtTotal = Math.round(tgtSubtotal * (1 + gstRate) * 100) / 100;

  const srcEl = document.getElementById('split-preview-src');
  const tgtEl = document.getElementById('split-preview-tgt');
  const arrEl = document.getElementById('split-preview-arrow');

  if (srcEl) srcEl.textContent = `₹${srcTotal.toLocaleString('en-IN')} · ${srcItemCount} item type${srcItemCount !== 1 ? 's' : ''}`;
  if (tgtEl) tgtEl.textContent = `₹${tgtTotal.toLocaleString('en-IN')} · ${tgtItemCount} item type${tgtItemCount !== 1 ? 's' : ''}`;
  if (arrEl) arrEl.textContent = `${_splitSourceId} → ${_splitTargetId}`;

  preview.style.display = 'block';
}

function executeSplit() {
  if (!_splitSourceId || !_splitTargetId) return;

  const splitItems = Object.entries(_splitSelections)
    .filter(([, qty]) => qty > 0)
    .map(([key, qty]) => ({ key, qty }));

  if (splitItems.length === 0) {
    alert('Select at least one item to split.');
    return;
  }

  const btn = document.getElementById('split-btn-confirm');
  if (btn) { btn.disabled = true; btn.textContent = 'Splitting…'; }

  const result = TableManager.splitTable(_splitSourceId, _splitTargetId, splitItems);

  if (!result.ok) {
    alert('Split failed: ' + (result.error || 'Unknown error'));
    if (btn) { btn.disabled = false; btn.textContent = 'Split Items'; }
    return;
  }

  // ── Live UI update ───────────────────────────────────────
  _applySplitToUI(_splitSourceId, _splitTargetId, result.sourceSession, result.targetSession);
  closeSplitModal();
}

/**
 * Surgically updates the two affected table cards in-place.
 * Falls back to renderAll() on failure.
 */
function _applySplitToUI(sourceId, targetId, sourceSession, targetSession) {
  try {
    const allTables = TableManager.getTables();

    // Update source card (reduced cart, same status)
    const srcData = allTables.find(t => t.id === sourceId);
    const srcCard = document.querySelector(`.table-card[data-id="${sourceId}"]`);
    _replaceCard(srcData.id, srcData);

    // Update target card (now running)
    const tgtData = allTables.find(t => t.id === targetId);
    const tgtCard = document.querySelector(`.table-card[data-id="${targetId}"]`);
    _replaceCard(tgtData.id, tgtData);

    updateStats();
    console.log('[Table][7E.3.3.3] Live UI updated: source=', sourceId, 'target=', targetId);
  } catch (e) {
    console.warn('[Table][7E.3.3.3] Targeted card update failed, falling back to renderAll:', e);
    renderAll();
  }
}

function closeSplitModal() {
  const overlay = document.getElementById('split-modal-overlay');
  if (overlay) overlay.remove();
  _splitSourceId   = null;
  _splitTargetId   = null;
  _splitSelections = {};
}

// ══════════════════════════════════════════════════════════════
//  Phase 7E.4 — HOLD ORDER SYSTEM
// ══════════════════════════════════════════════════════════════

let _holdSourceId = null; // tableId being held

/**
 * Open the Hold Order modal for a table.
 * Blocked for PAID tables.
 */
function openHoldModal(tableId) {
  _holdSourceId = tableId;

  const allTables = TableManager.getTables();
  const tbl = allTables.find(t => t.id === tableId);
  if (!tbl) return;

  // Safety: cannot hold a PAID table
  if (tbl.status === 'paid') {
    alert(`Table ${tableId} is already PAID — cannot place on hold.`);
    return;
  }
  if (tbl.status === 'on_hold') {
    alert(`Table ${tableId} is already on hold.`);
    return;
  }
  if (tbl.status === 'available') {
    alert(`Table ${tableId} is empty — nothing to hold.`);
    return;
  }

  const label     = tbl.label || tbl.id;
  const amount    = tbl.amount ? `₹${tbl.amount.toLocaleString('en-IN')}` : '—';
  const cartCount = (() => {
    const s = (typeof TableSessionManager !== 'undefined') ? TableSessionManager.get(tableId) : null;
    return s && s.cart ? s.cart.length : 0;
  })();

  const html = `
  <div class="modal-overlay" id="hold-modal-overlay" onclick="closeHoldModal()">
    <div class="modal-panel" onclick="event.stopPropagation()" style="max-width:440px">
      <div class="modal-header">
        <div class="modal-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
               stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px;margin-right:8px;vertical-align:middle">
            <rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>
          </svg>
          Hold Order — Table ${label}
        </div>
        <button class="modal-close" onclick="closeHoldModal()">✕</button>
      </div>

      <div class="modal-body" style="padding:20px">
        <div class="hold-info-row">
          <span class="hold-info-chip">${cartCount} item${cartCount !== 1 ? 's' : ''}</span>
          <span class="hold-info-chip">${amount}</span>
          <span class="hold-info-chip status-chip-running">${statusLabel(tbl.status)}</span>
        </div>

        <p style="color:var(--text-sub);font-size:0.88rem;margin:16px 0 8px">
          The order will be safely suspended. No KOT will be printed. You can resume anytime by clicking the table.
        </p>

        <label style="display:block;font-size:0.82rem;color:var(--text-sub);margin-bottom:6px">
          Hold reason <span style="color:var(--text-muted)">(optional)</span>
        </label>
        <input id="hold-reason-input" type="text" class="modal-input"
          placeholder="e.g. Guest stepped out, Waiting for someone…"
          maxlength="120"
          style="width:100%;padding:10px 12px;background:var(--surface-2);border:1px solid var(--border);
                 border-radius:8px;color:var(--text-primary);font-size:0.9rem;outline:none"
          onkeydown="if(event.key==='Enter') confirmHoldOrder()"
        />

        <div class="modal-footer" style="margin-top:20px;display:flex;gap:10px;justify-content:flex-end">
          <button class="btn-secondary" onclick="closeHoldModal()">Cancel</button>
          <button class="btn-primary hold-confirm-btn" id="hold-confirm-btn" onclick="confirmHoldOrder()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                 stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px">
              <rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>
            </svg>
            Hold Order
          </button>
        </div>
      </div>
    </div>
  </div>`;

  document.body.insertAdjacentHTML('beforeend', html);
  // Auto-focus the reason input
  setTimeout(() => {
    const inp = document.getElementById('hold-reason-input');
    if (inp) inp.focus();
  }, 80);
}

function confirmHoldOrder() {
  if (!_holdSourceId) return;
  const btn = document.getElementById('hold-confirm-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Holding…'; }

  const reason = (document.getElementById('hold-reason-input') || {}).value || '';

  const result = TableManager.holdTable(_holdSourceId, { reason: reason.trim() });

  if (!result.ok) {
    alert('Hold failed: ' + (result.error || 'Unknown error'));
    if (btn) { btn.disabled = false; btn.innerHTML = 'Hold Order'; }
    return;
  }

  // ── Live UI update: replace the single card in-place ──────
  try {
    const allTables  = TableManager.getTables();
    const updatedTbl = allTables.find(t => t.id === _holdSourceId);
    const existing   = document.querySelector(`.table-card[data-id="${_holdSourceId}"]`);
    _replaceCard(updatedTbl.id, updatedTbl);
  } catch (e) {
    renderAll();
  }
  updateStats();

  closeHoldModal();
  console.log('[Table][7E.4] Order held for', _holdSourceId, '| reason:', reason || '(none)');
}

function closeHoldModal() {
  const overlay = document.getElementById('hold-modal-overlay');
  if (overlay) overlay.remove();
  _holdSourceId = null;
}

/**
 * Resume a held order.
 * Called from: Resume button click, or clicking the card directly.
 */
function resumeOrder(tableId) {
  const allTables = TableManager.getTables();
  const tbl = allTables.find(t => t.id === tableId);

  if (!tbl || tbl.status !== 'on_hold') {
    // Clicked a held table but status may have changed — just open counter
    TableManager.openTable(tableId);
    return;
  }

  const session = (typeof TableSessionManager !== 'undefined')
    ? TableSessionManager.get(tableId) : null;
  const cartCount = session && session.cart ? session.cart.length : 0;
  const amount    = tbl.amount ? `₹${tbl.amount.toLocaleString('en-IN')}` : '—';
  const reason    = (session && session.holdReason) ? session.holdReason : '';
  const label     = tbl.label || tbl.id;

  // Confirm resume
  const msg = `Resume order for Table ${label}?\n\n` +
    `${cartCount} item${cartCount !== 1 ? 's' : ''} · ${amount}` +
    (reason ? `\nHold reason: ${reason}` : '');

  if (!confirm(msg)) return;

  const result = TableManager.resumeTable(tableId);
  if (!result.ok) {
    alert('Resume failed: ' + (result.error || 'Unknown error'));
    return;
  }

  // ── Live UI update ────────────────────────────────────────
  try {
    const updatedTbl = TableManager.getTables().find(t => t.id === tableId);
    const existing   = document.querySelector(`.table-card[data-id="${tableId}"]`);
    _replaceCard(updatedTbl.id, updatedTbl);
  } catch (e) {
    renderAll();
  }
  updateStats();

  // Navigate to counter to continue the order
  TableManager.openTable(tableId);
}

// ── Clear Table (O4) ──────────────────────────────────────
/**
 * O4: Clears a PAID table — destroys its session and resets to available.
 * Shows a confirmation dialog before proceeding.
 *
 * @param {string} tableId
 */
function clearTable(tableId) {
  const allTables = TableManager.getTables();
  const tbl = allTables.find(t => t.id === tableId);

  if (!tbl) return;

  if (tbl.status !== 'paid') {
    alert(`Table ${tbl.label || tableId} is not marked as Paid yet.\nOnly paid tables can be cleared.`);
    return;
  }

  const label  = tbl.label || tableId;
  const amount = tbl.amount ? `₹${tbl.amount.toLocaleString('en-IN')}` : '';

  const msg = `Clear Table ${label}?\n\n` +
    (amount ? `Total collected: ${amount}\n\n` : '') +
    `This will mark the table as Available and remove the session.\nThis action cannot be undone.`;

  if (!confirm(msg)) return;

  // Use TableSessionManager.clearTable() — it handles the session destruction
  // and emits TABLE_CLEARED + TABLE_STATUS_CHANGED so the eventBus listener in
  // this file (line ~1775) will call TableManager.setStatus + renderAll().
  if (typeof TableSessionManager !== 'undefined' && TableSessionManager.clearTable) {
    const ok = TableSessionManager.clearTable(tableId);
    if (!ok) {
      // Fallback: manually reset status if clearTable() returned false
      // (e.g. session already gone but table still shows paid in memory)
      TableManager.setStatus(tableId, 'available', {
        amount: 0, startedAt: null, waiter: '', covers: 0
      });
      _replaceCard(tableId, TableManager.getTables().find(t => t.id === tableId));
      updateStats();
      console.log('[Table][O4] clearTable fallback — table', tableId, '→ available');
    }
    // If ok === true, the TABLE_CLEARED eventBus listener handles the UI update.
  } else {
    // TableSessionManager not loaded — do it directly
    TableManager.setStatus(tableId, 'available', {
      amount: 0, startedAt: null, waiter: '', covers: 0
    });
    const updated = TableManager.getTables().find(t => t.id === tableId);
    if (updated) _replaceCard(tableId, updated);
    updateStats();
    console.log('[Table][O4] clearTable (no TSM) — table', tableId, '→ available');
  }
}

// ── Phase 53.2 FIX: Cross-device draft hydration ──────────
// Fetches ALL active drafts from MongoDB in a single request and writes them
// into localStorage + TableManager in-memory layer BEFORE renderAll() runs.
//
// WHY THIS IS NEEDED:
//   table.html previously only read from localStorage (via TableSessionManager).
//   On Device B that localStorage is empty/stale — so buildTableCard() showed
//   the correct status badge (TableManager) but ZERO items (TableSessionManager).
//   After this runs, both sources are consistent and the full session is visible.
//
// CALL ORDER: await this AFTER TableManager.load() but BEFORE renderAll().
async function _hydrateAllDraftsFromServer() {
  if (typeof TableDraftSync === 'undefined' || !TableDraftSync.isEnabled()) return;
  try {
    var token = (typeof getToken === 'function') ? getToken() :
                (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
    var base  = (typeof tfApiBase === 'function') ? tfApiBase() :
                (location.hostname === 'localhost' || location.hostname === '127.0.0.1'
                  ? 'http://localhost:3000' : location.origin);

    var res = await fetch(base + '/api/dine-in-draft', {
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type':  'application/json',
      },
    });
    if (!res.ok) {
      console.warn('[Table][53.2 FIX] Draft list fetch failed — HTTP', res.status);
      return;
    }
    var data = await res.json();
    var activeDrafts = (data.ok && Array.isArray(data.drafts)) ? data.drafts : [];

    // ── Build set of tableIds that MongoDB currently has active drafts for ─
    var serverTableIds = {};
    activeDrafts.forEach(function (d) { if (d && d.tableId) serverTableIds[d.tableId] = true; });

    // ── Cross-device CLEAR: wipe local sessions not present in MongoDB ──────
    // If Device A cleared/paid a table, its MongoDB draft was deleted.
    // Device B still has the old local session showing running/kot_sent.
    // Detect these orphan sessions and clear them so the table shows available.
    var PREFIX = 'tf_table_session:';
    var staleKeys = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(PREFIX) !== 0) continue;
        var tid = k.slice(PREFIX.length);
        if (!tid || tid === 'Takeaway') continue;
        if (serverTableIds[tid]) continue;
        var localRaw = null;
        try { localRaw = localStorage.getItem(k); } catch (_) {}
        if (!localRaw) continue;
        var localSess = null;
        try { localSess = JSON.parse(localRaw); } catch (_) { continue; }
        if (!localSess || localSess.status === 'available') continue;
        var age = Date.now() - (localSess.updatedAt || 0);
        if (age < 10000) continue;
        staleKeys.push({ key: k, tableId: tid });
      }
    } catch (_e) {}

    staleKeys.forEach(function (entry) {
      try { localStorage.removeItem(entry.key); } catch (_) {}
      if (typeof TableManager !== 'undefined' && TableManager.setStatus) {
        TableManager.setStatus(entry.tableId, 'available', {
          amount: 0, startedAt: null, waiter: '', covers: 0,
        });
      }
      console.log('[Table][53.2 FIX] Cross-device clear: wiped stale local session for',
        entry.tableId, '(no MongoDB draft — cleared on another device)');
    });

    // ── Hydrate active server drafts into localStorage + TableManager ──────
    if (activeDrafts.length === 0 && staleKeys.length === 0) return;

    var hydrated = 0;
    activeDrafts.forEach(function (draft) {
      if (!draft || !draft.tableId) return;

      // Write into localStorage so TableSessionManager.get() returns full session
      var ok = TableDraftSync.hydrateLocal(draft.tableId, draft);

      // Keep TableManager in-memory status aligned
      if (typeof TableManager !== 'undefined' && TableManager.setStatus) {
        TableManager.setStatus(draft.tableId, draft.status, {
          amount   : draft.amount    || 0,
          startedAt: draft.startedAt || null,
          waiter   : draft.waiter    || '',
          covers   : draft.covers    || 0,
        });
      }
      if (ok) hydrated++;
    });

    console.log('[Table][53.2 FIX] ✅ Hydrated', hydrated, '/', activeDrafts.length,
      'table draft(s) from MongoDB.',
      staleKeys.length > 0 ? ('Cross-device cleared: ' + staleKeys.map(function(e){return e.tableId;}).join(', ')) : '');
  } catch (e) {
    // Non-fatal — table view degrades gracefully to localStorage-only
    console.warn('[Table][53.2 FIX] _hydrateAllDraftsFromServer error:', e.message);
  }
}

// ── Init ───────────────────────────────────────────────────
// ── Phase 7F.3.5: Restore waiter assignments from localStorage ───────────────
// Called on page load and on each auto-refresh.
// Reads tf_waiter_assignments and re-syncs into TableSessionManager + re-renders
// only the affected table cards so the chip shows the correct waiter name.
function _restoreWaiterAssignments() {
  if (typeof WaiterManager === 'undefined') return;
  try {
    var raw = localStorage.getItem('tf_waiter_assignments');
    if (!raw) return;
    var map = JSON.parse(raw);
    var tableIds = Object.keys(map);
    if (!tableIds.length) return;

    tableIds.forEach(function (tableId) {
      var saved = map[tableId];
      if (!saved || !saved.waiterId) return;

      // Re-sync into session if session exists
      if (typeof TableSessionManager !== 'undefined') {
        var sess = TableSessionManager.get(tableId);
        if (sess) {
          var current = sess.meta && sess.meta.waiter && sess.meta.waiter.waiterId;
          if (!current) {
            // Session exists but no waiter — restore it
            TableSessionManager.update(tableId, {
              meta  : { waiter: saved },
              waiter: saved.waiterName || '',
            });
            console.log('[WaiterRestore] Synced', tableId, '→', saved.waiterName, 'into session');
          }
        }
      }

      // Re-render just this card so the chip updates immediately
      var card = document.querySelector('.table-card[data-id="' + tableId + '"]');
      if (card) {
        var tableData = (typeof TableManager !== 'undefined')
          ? TableManager.getTables().find(function (t) { return t.id === tableId; })
          : null;
        if (tableData) {
          _replaceCard(tableData.id, tableData);
          console.log('[WaiterRestore] Card re-rendered for', tableId, '→', saved.waiterName);
        }
      }
    });
  } catch (e) {
    console.warn('[WaiterRestore] Failed:', e);
  }
}

(async function init() {

  // Phase 7C.1: prune sessions older than 18 hours on startup
  if (typeof TableSessionManager !== 'undefined' && TableSessionManager.pruneStale) {
    TableSessionManager.pruneStale();
  }

  await TableManager.load();

  // O4 FIX: If we just arrived from a Clear Table action (?cleared=Tx),
  // the freshly-loaded mock data will still carry the old status (e.g. 'running').
  // Correct it in-memory immediately, before the first renderAll().
  // _enrich() will now honour status='available' and skip the session overlay.
  (function applyClearedParam() {
    try {
      const params    = new URLSearchParams(window.location.search);
      const clearedId = params.get('cleared');
      if (clearedId && typeof TableManager !== 'undefined' && TableManager.setStatus) {
        TableManager.setStatus(clearedId, 'available', {
          amount: 0, startedAt: null, waiter: '', covers: 0
        });
        console.log('[Table][O4] Applied ?cleared param — table', clearedId, '→ available');
        // Clean the URL so a manual F5 refresh doesn't re-apply the param
        try {
          const clean = window.location.pathname;
          window.history.replaceState({}, '', clean);
        } catch(e) {}
      }
    } catch(e) {}
  })();

  // Phase 53.2 FIX: Pull ALL active table drafts from MongoDB and hydrate
  // localStorage + TableManager BEFORE renderAll(). This is the cross-device
  // fix — Device B previously rendered with empty localStorage sessions.
  await _hydrateAllDraftsFromServer();

  renderAll();

  // Phase 7F.3.5 fix — restore waiter assignments from localStorage after render
  // Needed because page navigation can clear TableSessionManager sessions
  _restoreWaiterAssignments();

  // Auto-refresh every 15 s
  // Phase 53.2 FIX: also re-hydrate from MongoDB on each cycle so Device B
  // picks up changes made on Device A without a manual page reload.
  TableManager.startRefresh(async () => {
    await _hydrateAllDraftsFromServer();
    renderAll();
    _restoreWaiterAssignments(); // also restore on each auto-refresh
    startCountdown();
  });

  // Tick elapsed timers every second
  _elapsedTimer = setInterval(tickElapsed, 1000);
  startCountdown();

  // ── EventBus listeners ───────────────────────────────────
  if (typeof EventBus !== 'undefined' && EventBus.on) {
    EventBus.on('order:placed', () => TableManager.load().then(renderAll));
    EventBus.on('order:paid',   () => TableManager.load().then(renderAll));
  }

  if (typeof eventBus !== 'undefined') {
    // Status changed (KOT printed, payment pending, etc.)
    eventBus.on('TABLE_STATUS_CHANGED', function (payload) {
      console.log('[Table][7C.1] TABLE_STATUS_CHANGED →', payload);
      // Phase 34: Sync TableManager in-memory status so _statusOverrides stays
      // current. Without this, after load() resets _tables from the backend,
      // the 'paid' override is lost and _enrich() would fall through incorrectly.
      // The live session in localStorage is always the authority, but keeping
      // the in-memory override in sync adds a second layer of correctness.
      if (payload && payload.tableId && payload.status &&
          typeof TableManager !== 'undefined' && typeof TableManager.setStatus === 'function') {
        TableManager.setStatus(payload.tableId, payload.status, {});
      }
      renderAll();
    });

    // New session opened (counter navigated to a table)
    eventBus.on('TABLE_SESSION_OPENED', function (payload) {
      console.log('[Table][7C.1] TABLE_SESSION_OPENED →', payload);
      renderAll();
    });

    // Session closed (payment done)
    eventBus.on('TABLE_SESSION_CLOSED', function (payload) {
      console.log('[Table][7C.1] TABLE_SESSION_CLOSED →', payload);
      renderAll();
    });

    // Phase 7E.5.1: Kitchen updated → refresh the affected table card only (no full reload)
    eventBus.on('KITCHEN_STATUS_UPDATED', function (payload) {
      console.log('[Table][7E.5.1] KITCHEN_STATUS_UPDATED →', payload);
      if (!payload || !payload.kitchenStatus) return;
      // Normalize tableId — kitchen may have raw backend value ("1", "T 1", "Table 1")
      // TableSessionManager keys are always the full ID ("T1", "F2" etc.)
      if (payload.tableId) {
        payload = Object.assign({}, payload, {
          tableId: (function(raw) {
            var s = String(raw).trim().replace(/^table\s+/i,'').replace(/^tbl\s+/i,'').replace(/\s+/g,'');
            return /^\d+$/.test(s) ? 'T'+s : s;
          })(payload.tableId)
        });
      }
      if (!payload.tableId) return;

      // 1. Update the session's kitchen sub-object in-place via TableSessionManager
      //    (handles same-tab case; cross-tab case was already written by broadcast-sync.js
      //     delivering the raw BroadcastChannel message which TableSessionManager doesn't
      //     auto-write — we do it here explicitly so this tab's localStorage is consistent)
      if (typeof TableSessionManager !== 'undefined' && TableSessionManager.setKitchenStatus) {
        // Avoid double-emit loop: call the internal write directly if we can,
        // otherwise setKitchenStatus will emit again (harmless — same-tab only)
        var tblSession = TableSessionManager.get(payload.tableId);
        if (tblSession) {
          // Patch kitchen sub-object directly without emitting again
          var now = Date.now();
          if (!tblSession.kitchen || typeof tblSession.kitchen !== 'object') {
            tblSession.kitchen = { status: null, updatedAt: null, startedAt: null, readyAt: null, servedAt: null };
          }
          tblSession.kitchen.status    = payload.kitchenStatus;
          tblSession.kitchen.updatedAt = now;
          if (payload.kitchenStatus === 'PREPARING' && !tblSession.kitchen.startedAt) tblSession.kitchen.startedAt = now;
          if (payload.kitchenStatus === 'READY')   tblSession.kitchen.readyAt  = now;
          if (payload.kitchenStatus === 'SERVED')  tblSession.kitchen.servedAt = now;
          try {
            localStorage.setItem('tf_table_session:' + payload.tableId, JSON.stringify(tblSession));
          } catch(e) {}
        }
      }

      // 2. Re-render only the one affected card — no full DOM rebuild
      var existingCard = document.querySelector('.table-card[data-id="' + payload.tableId + '"]');
      if (existingCard && typeof TableManager !== 'undefined') {
        var updatedTbl = TableManager.getTables().find(function(t) { return t.id === payload.tableId; });
        _replaceCard(updatedTbl.id, updatedTbl);
      }
    });

    // ── Phase 7E.5.3: Kitchen Action Push Notifications → Table Card UI ──
    // These listeners supplement KITCHEN_STATUS_UPDATED:
    //   • KITCHEN_PREPARING → flash card + ensure kitchen pill shows "Preparing"
    //   • KITCHEN_READY     → flash card + ensure kitchen pill shows "Ready" badge
    //   • KITCHEN_DELAY_ALERT → pulse card with delay warning colour
    //
    // Session writes are intentionally NOT duplicated here — KITCHEN_STATUS_UPDATED
    // already owns session state (7E.5.1). These handlers only update visual state
    // for immediate feedback before the session write propagates.

    // Dedup guard — prevents double-flash when same event fires via both same-tab
    // eventBus and BroadcastChannel inbound within the same 2-second window.
    var _tableKitchenFlashSeen = {};
    function _tableFlashGuard(evt, tableId) {
      var key = evt + ':' + (tableId || 'x');
      var now = Date.now();
      if (_tableKitchenFlashSeen[key] && now - _tableKitchenFlashSeen[key] < 2000) return true;
      _tableKitchenFlashSeen[key] = now;
      return false;
    }

    // Helper: apply a transient CSS class to a table card for N ms
    function _flashTableCard(tableId, cls, durationMs) {
      var card = document.querySelector('.table-card[data-id="' + tableId + '"]');
      if (!card) return;
      card.classList.add(cls);
      setTimeout(function() { card.classList.remove(cls); }, durationMs || 2000);
    }

    eventBus.on('KITCHEN_PREPARING', function (payload) {
      if (!payload || !payload.tableId) return;
      if (_tableFlashGuard('KITCHEN_PREPARING', payload.tableId)) return;
      console.log('[Table][7E.5.3] KITCHEN_PREPARING →', payload);
      // Visual: brief "cooking started" pulse
      _flashTableCard(payload.tableId, 'kitchen-flash-preparing', 2200);
      // Ensure kitchen pill is PREPARING (session already updated by KITCHEN_STATUS_UPDATED
      // which fires in the same tick; this is a belt-and-braces DOM patch for instant feedback)
      var card = document.querySelector('.table-card[data-id="' + payload.tableId + '"]');
      if (card) {
        var pill = card.querySelector('.kitchen-pill');
        if (!pill) {
          // Inject pill immediately — session write may not have propagated yet
          var midEl = card.querySelector('.table-mid') || card.querySelector('.table-status-label');
          if (midEl) {
            var np = document.createElement('div');
            np.className = 'kitchen-pill kitchen-preparing';
            np.textContent = '🍳 Preparing';
            midEl.insertAdjacentElement('afterend', np);
          }
        } else {
          pill.className = 'kitchen-pill kitchen-preparing';
          pill.textContent = '🍳 Preparing';
        }
      }
    });

    eventBus.on('KITCHEN_READY', function (payload) {
      if (!payload || !payload.tableId) return;
      if (_tableFlashGuard('KITCHEN_READY', payload.tableId)) return;
      console.log('[Table][7E.5.3] KITCHEN_READY →', payload);
      // Visual: bright "ready" flash
      _flashTableCard(payload.tableId, 'kitchen-flash-ready', 3000);
      // Patch kitchen pill to READY immediately
      var card = document.querySelector('.table-card[data-id="' + payload.tableId + '"]');
      if (card) {
        var pill = card.querySelector('.kitchen-pill');
        if (!pill) {
          var midEl = card.querySelector('.table-mid') || card.querySelector('.table-status-label');
          if (midEl) {
            var np = document.createElement('div');
            np.className = 'kitchen-pill kitchen-ready kitchen-ready-pulse';
            np.textContent = '✅ Ready';
            midEl.insertAdjacentElement('afterend', np);
          }
        } else {
          pill.className = 'kitchen-pill kitchen-ready kitchen-ready-pulse';
          pill.textContent = '✅ Ready';
        }
      }
    });

    eventBus.on('KITCHEN_DELAY_ALERT', function (payload) {
      if (!payload || !payload.tableId) return;
      if (_tableFlashGuard('KITCHEN_DELAY_ALERT', payload.tableId)) return;
      console.log('[Table][7E.5.3] KITCHEN_DELAY_ALERT →', payload);
      var cls = (payload.severity === 'high') ? 'kitchen-flash-delay-high' : 'kitchen-flash-delay';
      _flashTableCard(payload.tableId, cls, 4000);
    });
    // ── End Phase 7E.5.3 ──────────────────────────────────────────────────

    // Phase 7E.3.3.3: Table split from another tab/window
    eventBus.on('TABLE_SPLIT', function (payload) {
      console.log('[Table][7E.3.3.3] TABLE_SPLIT →', payload);
      if (payload && payload.sourceTableId && payload.targetTableId) {
        if (typeof TableManager !== 'undefined') {
          // Update source in-memory (reduced amount)
          const srcSession = (typeof TableSessionManager !== 'undefined')
            ? TableSessionManager.get(payload.sourceTableId) : null;
          if (srcSession) {
            TableManager.setStatus(payload.sourceTableId, srcSession.status, {
              amount    : srcSession.amount || 0,
              startedAt : srcSession.startedAt || null,
              waiter    : (srcSession.meta && srcSession.meta.waiter && srcSession.meta.waiter.name) || srcSession.waiter || '',
              covers    : (srcSession.meta && srcSession.meta.covers) || srcSession.covers || 0,
            });
          }
          // Update target in-memory (new running)
          const tgtSession = (typeof TableSessionManager !== 'undefined')
            ? TableSessionManager.get(payload.targetTableId) : null;
          if (tgtSession) {
            TableManager.setStatus(payload.targetTableId, 'running', {
              amount    : tgtSession.amount || 0,
              startedAt : tgtSession.startedAt || null,
              waiter    : tgtSession.waiter || '',
              covers    : 0,
            });
          }
        }
        const srcS = (typeof TableSessionManager !== 'undefined')
          ? TableSessionManager.get(payload.sourceTableId) : null;
        const tgtS = (typeof TableSessionManager !== 'undefined')
          ? TableSessionManager.get(payload.targetTableId) : null;
        _applySplitToUI(payload.sourceTableId, payload.targetTableId, srcS, tgtS);
      }
    });

    // Phase 7E.3.2: Tables merged from another tab/window
    eventBus.on('TABLE_MERGED', function (payload) {
      console.log('[Table][7E.3.2] TABLE_MERGED →', payload);
      if (payload && payload.primaryTableId && Array.isArray(payload.mergedTableIds)) {
        const session = (typeof TableSessionManager !== 'undefined')
          ? TableSessionManager.get(payload.primaryTableId) : null;
        if (typeof TableManager !== 'undefined') {
          // Free secondaries
          payload.mergedTableIds.forEach(secId => {
            TableManager.setStatus(secId, 'available', {
              amount: 0, startedAt: null, waiter: '', covers: 0,
            });
          });
          // Update primary
          if (session) {
            TableManager.setStatus(payload.primaryTableId, session.status, {
              amount    : session.amount || 0,
              startedAt : session.startedAt || null,
              waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name) || session.waiter || '',
              covers    : (session.meta && session.meta.covers) || session.covers || 0,
            });
          }
        }
        _applyMergeToUI(payload.primaryTableId, payload.mergedTableIds, session);
      }
    });

    // Phase 7E.3.1: Table transferred from another tab/window
    eventBus.on('TABLE_TRANSFERRED', function (payload) {
      console.log('[Table][7E.3.1] TABLE_TRANSFERRED →', payload);
      if (payload && payload.fromTableId && payload.toTableId) {
        const session = (typeof TableSessionManager !== 'undefined')
          ? TableSessionManager.get(payload.toTableId) : null;
        // Update in-memory state first
        if (typeof TableManager !== 'undefined') {
          TableManager.setStatus(payload.fromTableId, 'available', {
            amount: 0, startedAt: null, waiter: '', covers: 0,
          });
          if (session) {
            TableManager.setStatus(payload.toTableId, session.status, {
              amount    : session.amount || 0,
              startedAt : session.startedAt || null,
              waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name) || session.waiter || '',
              covers    : (session.meta && session.meta.covers) || session.covers || 0,
            });
          }
        }
        _applyTransferToUI(payload.fromTableId, payload.toTableId, session);
      }
    });

    // Phase 7E.4: Order held from another tab/window
    eventBus.on('TABLE_ORDER_HELD', function (payload) {
      console.log('[Table][7E.4] TABLE_ORDER_HELD →', payload);
      if (payload && payload.tableId && typeof TableManager !== 'undefined') {
        const session = (typeof TableSessionManager !== 'undefined')
          ? TableSessionManager.get(payload.tableId) : null;
        TableManager.setStatus(payload.tableId, 'on_hold', {
          amount    : session ? (session.amount || 0)    : 0,
          startedAt : session ? (session.startedAt || null) : null,
          waiter    : session ? ((session.meta && session.meta.waiter && session.meta.waiter.name) || session.waiter || '') : '',
          covers    : session ? ((session.meta && session.meta.covers) || session.covers || 0) : 0,
        });
        const existing  = document.querySelector(`.table-card[data-id="${payload.tableId}"]`);
        const updatedTbl = TableManager.getTables().find(t => t.id === payload.tableId);
        _replaceCard(updatedTbl.id, updatedTbl);
        updateStats();
      }
    });

    // Phase 7E.4: Order resumed from another tab/window
    eventBus.on('TABLE_ORDER_RESUMED', function (payload) {
      console.log('[Table][7E.4] TABLE_ORDER_RESUMED →', payload);
      if (payload && payload.tableId && typeof TableManager !== 'undefined') {
        const session = (typeof TableSessionManager !== 'undefined')
          ? TableSessionManager.get(payload.tableId) : null;
        const restoredStatus = (payload.restoredTo) || (session && session.status) || 'running';
        TableManager.setStatus(payload.tableId, restoredStatus, {
          amount    : session ? (session.amount || 0)    : 0,
          startedAt : session ? (session.startedAt || null) : null,
          waiter    : session ? ((session.meta && session.meta.waiter && session.meta.waiter.name) || session.waiter || '') : '',
          covers    : session ? ((session.meta && session.meta.covers) || session.covers || 0) : 0,
        });
        const existing   = document.querySelector(`.table-card[data-id="${payload.tableId}"]`);
        const updatedTbl = TableManager.getTables().find(t => t.id === payload.tableId);
        _replaceCard(updatedTbl.id, updatedTbl);
        updateStats();
      }
    });

    // O4: Table cleared — session destroyed, table back to available
    eventBus.on('TABLE_CLEARED', function (payload) {
      console.log('[Table][O4] TABLE_CLEARED →', payload);
      // 1. Correct in-memory status BEFORE renderAll() so _enrich() sees 'available'
      if (payload && payload.tableId && typeof TableManager !== 'undefined') {
        TableManager.setStatus(payload.tableId, 'available', {
          amount: 0, startedAt: null, waiter: '', covers: 0
        });
        console.log('[Table][O4] setStatus → available for', payload.tableId, '(pre-render)');
      }
      // 2. Re-render — _enrich() will now skip the session overlay and
      //    return the table as green/available
      renderAll();
    });

    // Cart updated — lightweight: only re-render stats + affected card
    eventBus.on('TABLE_CART_UPDATED', function (payload) {
      updateStats();
      // Re-render just the card for this table (avoids full DOM rebuild)
      if (payload && payload.tableId) {
        const existing = document.querySelector(`.table-card[data-id="${payload.tableId}"]`);
        if (existing) {
          const table = TableManager.getTables().find(t => t.id === payload.tableId);
          if (table) {
            const newCard = buildTableCard(table);
            existing.replaceWith(newCard);
          }
        }
      }
    });

    // New order placed from counter
    eventBus.on('ORDER_CREATED', function () {
      TableManager.load().then(renderAll);
    });

    // ── Phase 7G.SAVEFIX.4: Table Runtime Reflection ───────────────────────
    // Instant table card updates when counter saves/prints an order.
    // These listeners fire BEFORE ORDER_CREATED (which does a slow backend load)
    // so the table view reflects changes without any perceptible lag.
    //
    // Strategy: targeted card re-render using in-memory TableSessionManager data
    // (already updated by TableSessionManager.setStatus/saveBill before these
    // events fire). Full renderAll() is used as fallback if card is not found.

    function _refreshTableCard(tableId) {
      if (!tableId) return;
      console.log('[TABLE REFLECTION] refreshing card for table=' + tableId);
      var existing = document.querySelector('.table-card[data-id="' + tableId + '"]');
      if (existing && typeof TableManager !== 'undefined') {
        var tbl = TableManager.getTables().find(function (t) { return t.id === tableId; });
        if (tbl) {
          try {
            var newCard = buildTableCard(tbl);
            existing.replaceWith(newCard);
            updateStats();
            console.log('[TABLE REFLECTION] card updated — table=' + tableId + ' status=' + tbl.status);
            return;
          } catch (e) {
            console.warn('[TABLE REFLECTION] targeted update failed, falling back to renderAll:', e);
          }
        }
      }
      // Fallback: full re-render (no backend fetch — uses in-memory session data)
      renderAll();
    }

    // table:updated — generic state change (emitted by _updateTableRuntime)
    eventBus.on('table:updated', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7G.SAVEFIX.4] table:updated →', payload.tableId, payload.status);
      _refreshTableCard(payload.tableId);
    });

    // table:running — KOT sent, order active
    eventBus.on('table:running', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7G.SAVEFIX.4] table:running →', payload.tableId);
      _refreshTableCard(payload.tableId);
    });

    // table:occupied — bill printed / order saved
    eventBus.on('table:occupied', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7G.SAVEFIX.4] table:occupied →', payload.tableId);
      _refreshTableCard(payload.tableId);
    });

    // table:completed — payment settled
    eventBus.on('table:completed', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7G.SAVEFIX.4] table:completed →', payload.tableId);
      _refreshTableCard(payload.tableId);
    });

    // order:saved — order finalized (printAndSave / kotAndPrint / saveOrder)
    eventBus.on('order:saved', function (payload) {
      if (!payload || !payload.table) return;
      console.log('[Table][7G.SAVEFIX.4] order:saved → table=' + payload.table);
      _refreshTableCard(payload.table);
    });

    // order:kot_sent — KOT dispatched to kitchen
    eventBus.on('order:kot_sent', function (payload) {
      if (!payload || !payload.table) return;
      console.log('[Table][7G.SAVEFIX.4] order:kot_sent → table=' + payload.table);
      _refreshTableCard(payload.table);
    });

    // bill:printed — bill printed (triggers printed status badge)
    eventBus.on('bill:printed', function (payload) {
      if (!payload || !payload.table) return;
      console.log('[Table][7G.SAVEFIX.4] bill:printed → table=' + payload.table);
      _refreshTableCard(payload.table);
    });

    // seat:updated — seat assignment changed (waiter/covers refresh)
    eventBus.on('seat:updated', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7G.SAVEFIX.4] seat:updated → table=' + payload.tableId);
      _refreshTableCard(payload.tableId);
    });

    // Phase 7E.7.2 — Split bill partial payment: refresh the affected table card
    // so its status badge and tooltip show the latest settlement progress.
    eventBus.on('SPLIT_BILL_PAYMENT', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7E.7.2] SPLIT_BILL_PAYMENT →', payload.tableId,
        payload.billLabel, payload.status,
        '| paid ₹' + payload.paid, '| remaining ₹' + payload.remaining);

      updateStats();

      // Re-render only the affected card (no full DOM rebuild needed)
      const existing = document.querySelector(`.table-card[data-id="${payload.tableId}"]`);
      if (existing) {
        const table = TableManager.getTables().find(function (t) { return t.id === payload.tableId; });
        if (table) {
          const newCard = buildTableCard(table);
          existing.replaceWith(newCard);
        }
      }
    });

    // Phase 7E.7.2 — All split bills settled: mark table as paid in-memory
    // then re-render so the card flips to the green PAID state immediately,
    // without waiting for the next poll cycle.
    eventBus.on('SPLIT_SETTLEMENT_COMPLETE', function (payload) {
      if (!payload || !payload.tableId) return;
      console.log('[Table][7E.7.2] SPLIT_SETTLEMENT_COMPLETE →', payload.tableId,
        '| ₹' + payload.paidAmount, '| settled by', payload.settledBy || 'cashier');

      // Push status into TableManager in-memory layer
      if (typeof TableManager !== 'undefined' && typeof TableManager.setStatus === 'function') {
        TableManager.setStatus(payload.tableId, 'paid', {});
      }

      updateStats();

      const existing = document.querySelector(`.table-card[data-id="${payload.tableId}"]`);
      if (existing) {
        const table = TableManager.getTables().find(function (t) { return t.id === payload.tableId; });
        if (table) {
          const newCard = buildTableCard(table);
          existing.replaceWith(newCard);
        }
      }
    });
  }

  // Save workspace
  try {
    if (typeof TFSession !== 'undefined' && TFSession.saveWorkspace) {
      TFSession.saveWorkspace('table');
    }
  } catch (e) {}
})();