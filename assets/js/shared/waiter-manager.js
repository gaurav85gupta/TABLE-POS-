// ═══════════════════════════════════════════════════════════════════════════
//  shared/waiter-manager.js — NextGenAutomations POS
//  Phase 7F.3.5 — Waiter Assignment System
//
//  WHAT THIS FILE IS:
//    Centralized runtime waiter assignment engine.
//    Handles assigning, reassigning, and tracking waiters for tables and orders.
//    Reads all waiter data from StaffManager (never hardcoded names).
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an authentication layer
//    ✗ Not attendance / payroll / commission tracking
//    ✗ Does not rewrite the table session engine
//    Assignment ≠ Authentication. Real access control is in PermissionEngine.
//
//  LOAD ORDER:
//    1. staff-manager.js         (StaffManager.getAll, getActiveWaiters)
//    2. role-registry.js         (RoleRegistry.renderBadgeCompact)
//    3. current-staff.js         (CurrentStaff.get — for auto-assign)
//    4. table-session-manager.js (TableSessionManager.update)
//    5. waiter-manager.js        ← this file
//
//  ASSIGNMENT MODEL (stored in session.meta.waiter):
//    {
//      waiterId    : "staff_004",        — StaffManager id
//      waiterName  : "Rahul",            — display name (cached from StaffManager)
//      assignedAt  : 1716900000000,      — epoch ms
//      assignedBy  : "staff_001",        — operator who made the assignment
//      previousWaiter : {                — last waiter before reassignment (or null)
//        waiterId   : "staff_003",
//        waiterName : "Priya",
//        assignedAt : 1716890000000,
//      },
//      reassignedBy : "staff_001",       — set only on reassignment
//      reassignedAt : 1716900500000,     — set only on reassignment
//    }
//
//  FALLBACK:
//    If a waiter is deleted / deactivated, lookups return { waiterId, waiterName: 'Unassigned' }.
//
//  PUBLIC API:
//    WaiterManager.getWaiters()                       → active waiter staff[]
//    WaiterManager.assign(tableId, waiterId, opts)    → assignment object | null
//    WaiterManager.autoAssign(tableId)                → assignment object | null
//    WaiterManager.reassign(tableId, newWaiterId, opts) → assignment object | null
//    WaiterManager.getAssignment(tableId)             → assignment object | null
//    WaiterManager.getWaiterName(tableId)             → string (or 'Unassigned')
//    WaiterManager.clearAssignment(tableId)           → void
//    WaiterManager.resolveWaiter(waiterId)            → {waiterId, waiterName} | null
//    WaiterManager.buildDropdownHTML(opts)            → HTML string for <select> options
//    WaiterManager.renderChip(tableId)                → HTML string for waiter chip
//    WaiterManager.attachDropdown(selectEl, opts)     → void (populates a <select>)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Internal: resolve waiter role criteria ───────────────────────────────
  // Roles that can be assigned as a waiter on a table.
  // Mirrors StaffManager.getActiveWaiters() logic — waiter + captain.
  var WAITER_ROLES = ['waiter', 'captain'];

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _now() { return Date.now(); }

  /** Current operator id, or empty string if unavailable. */
  function _operatorId() {
    try {
      if (typeof CurrentStaff !== 'undefined' && CurrentStaff.getId) {
        return CurrentStaff.getId() || '';
      }
    } catch (e) {}
    return '';
  }

  /** Emit via eventBus (both lowercase and uppercase variants). */
  function _emit(event, payload) {
    if (global.eventBus && typeof global.eventBus.emit === 'function') {
      global.eventBus.emit(event, payload);
    }
    if (global.EventBus && typeof global.EventBus.emit === 'function') {
      global.EventBus.emit(event, payload);
    }
  }

  // ─── localStorage persistence key ───────────────────────────────────────
  // Stored OUTSIDE TableSessionManager so waiter assignments survive
  // session close/clear on navigation (counter page closing session on back).
  var _LS_KEY = 'tf_waiter_assignments';

  /** Load the entire assignments map from localStorage. */
  function _loadLS() {
    try {
      var raw = localStorage.getItem(_LS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }

  /** Persist the entire assignments map to localStorage. */
  function _saveLS(map) {
    try { localStorage.setItem(_LS_KEY, JSON.stringify(map)); } catch (e) {}
  }

  /**
   * Read assignment for a tableId.
   * Priority: TableSessionManager (live session) → localStorage (persisted fallback).
   * If found only in localStorage, re-syncs back into session so it stays warm.
   */
  function _readAssignment(tableId) {
    // 1. Try live session first
    try {
      if (typeof TableSessionManager !== 'undefined') {
        var session = TableSessionManager.get(tableId);
        if (session && session.meta && session.meta.waiter && session.meta.waiter.waiterId) {
          // Warm the localStorage copy too (keep them in sync)
          var map = _loadLS();
          map[tableId] = session.meta.waiter;
          _saveLS(map);
          return session.meta.waiter;
        }
      }
    } catch (e) {}

    // 2. Fallback: localStorage (survives session close / page navigation)
    try {
      var lsMap = _loadLS();
      var lsAssignment = lsMap[tableId];
      if (lsAssignment && lsAssignment.waiterId) {
        console.log('[WaiterManager] Restored assignment for table', tableId,
          'from localStorage → waiter:', lsAssignment.waiterName);
        // Re-sync back into session if session exists
        try {
          if (typeof TableSessionManager !== 'undefined') {
            var sess = TableSessionManager.get(tableId);
            if (sess) {
              TableSessionManager.update(tableId, {
                meta  : { waiter: lsAssignment },
                waiter: lsAssignment.waiterName || '',
              });
            }
          }
        } catch (e2) {}
        return lsAssignment;
      }
    } catch (e) {}

    return null;
  }

  /**
   * Write assignment to BOTH TableSessionManager (live) AND localStorage (persisted).
   * Dual-write ensures the assignment survives page navigation / session close.
   */
  function _writeAssignment(tableId, assignment) {
    // 1. Persist to localStorage FIRST (always succeeds regardless of session state)
    try {
      var map = _loadLS();
      if (assignment) {
        map[tableId] = assignment;
      } else {
        delete map[tableId]; // clearAssignment passes null
      }
      _saveLS(map);
      console.log('[WaiterManager] Assignment saved to localStorage for table:', tableId,
        assignment ? ('→ ' + assignment.waiterName) : '→ cleared');
    } catch (e) {
      console.warn('[WaiterManager] localStorage write failed:', e);
    }

    // 2. Also write into live TableSessionManager session
    try {
      if (typeof TableSessionManager !== 'undefined') {
        TableSessionManager.update(tableId, {
          meta  : { waiter: assignment },
          waiter: assignment ? assignment.waiterName : '',
        });
      }
    } catch (e) {
      console.warn('[WaiterManager] Could not write assignment to session:', e);
    }
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  var WaiterManager = {

    // ── getWaiters ────────────────────────────────────────────────────────────
    /**
     * Returns all active staff eligible to be assigned as waiter.
     * Uses StaffManager.getActiveWaiters() which includes waiter + captain roles.
     *
     * @returns {Array<{id, name, role, active}>}
     */
    getWaiters: function () {
      if (typeof StaffManager !== 'undefined') {
        // getActiveWaiters returns waiter + captain — correct set
        var waiters = StaffManager.getActiveWaiters();
        if (waiters && waiters.length > 0) return waiters;
        // Fallback: filter all active staff by WAITER_ROLES manually
        return StaffManager.getAll().filter(function (s) {
          return s.active && WAITER_ROLES.indexOf(s.role) !== -1;
        });
      }
      console.warn('[WaiterManager] StaffManager not available — returning empty waiter list.');
      return [];
    },

    // ── resolveWaiter ─────────────────────────────────────────────────────────
    /**
     * Lookup a waiter by id from StaffManager.
     * If the waiter is deleted or inactive, returns { waiterId, waiterName:'Unassigned' }.
     *
     * @param {string} waiterId
     * @returns {{ waiterId: string, waiterName: string } | null}
     */
    resolveWaiter: function (waiterId) {
      if (!waiterId) return null;
      if (typeof StaffManager !== 'undefined') {
        var staff = StaffManager.getById(waiterId);
        if (staff) {
          return {
            waiterId  : staff.id,
            waiterName: staff.active ? staff.name : 'Unassigned',
          };
        }
      }
      // Id not found in StaffManager — deleted/inactive
      return { waiterId: waiterId, waiterName: 'Unassigned' };
    },

    // ── assign ────────────────────────────────────────────────────────────────
    /**
     * Assign a waiter to a table session.
     * Creates a fresh assignment; replaces any existing one.
     * For mid-session changes use reassign() which keeps history.
     *
     * @param {string} tableId
     * @param {string} waiterId   — StaffManager id
     * @param {Object} [opts]
     * @param {string} [opts.assignedBy]  — operator id (defaults to CurrentStaff)
     * @returns {Object|null}  assignment model, or null on failure
     */
    assign: function (tableId, waiterId, opts) {
      opts = opts || {};
      var resolved = WaiterManager.resolveWaiter(waiterId);
      if (!resolved) {
        console.warn('[WaiterManager] assign() — unknown waiterId:', waiterId);
        return null;
      }

      var assignment = {
        waiterId       : resolved.waiterId,
        waiterName     : resolved.waiterName,
        assignedAt     : _now(),
        assignedBy     : opts.assignedBy || _operatorId(),
        previousWaiter : null,
        reassignedBy   : null,
        reassignedAt   : null,
      };

      _writeAssignment(tableId, assignment);

      console.log('[WAITER ASSIGNED] table:', tableId,
        '| waiter:', resolved.waiterName, '(' + resolved.waiterId + ')',
        '| by:', assignment.assignedBy);

      _emit('WAITER_ASSIGNED', {
        tableId     : tableId,
        waiterId    : resolved.waiterId,
        waiterName  : resolved.waiterName,
        assignedBy  : assignment.assignedBy,
        assignedAt  : assignment.assignedAt,
      });

      return assignment;
    },

    // ── autoAssign ────────────────────────────────────────────────────────────
    /**
     * Auto-assign the currently logged-in staff member as waiter,
     * IF they have a waiter-eligible role.
     *
     * Designed to be called when a table is opened.
     * No-ops silently if operator is not a waiter or table already has a waiter.
     *
     * @param {string} tableId
     * @returns {Object|null}  assignment model or null if skipped
     */
    autoAssign: function (tableId) {
      // Skip if table already has a waiter
      var existing = _readAssignment(tableId);
      if (existing && existing.waiterId) {
        return null; // already assigned, don't overwrite
      }

      var op = null;
      try {
        if (typeof CurrentStaff !== 'undefined') op = CurrentStaff.get();
      } catch (e) {}

      if (!op || !op.id) return null;
      if (WAITER_ROLES.indexOf(op.role) === -1) return null; // not a waiter role

      var assignment = {
        waiterId       : op.id,
        waiterName     : op.name || 'Waiter',
        assignedAt     : _now(),
        assignedBy     : op.id,  // self-assigned
        previousWaiter : null,
        reassignedBy   : null,
        reassignedAt   : null,
      };

      _writeAssignment(tableId, assignment);

      console.log('[WAITER AUTO-ASSIGNED] table:', tableId,
        '| waiter:', assignment.waiterName, '(' + assignment.waiterId + ')');

      _emit('WAITER_ASSIGNED', {
        tableId    : tableId,
        waiterId   : assignment.waiterId,
        waiterName : assignment.waiterName,
        assignedBy : assignment.assignedBy,
        assignedAt : assignment.assignedAt,
        auto       : true,
      });

      return assignment;
    },

    // ── reassign ──────────────────────────────────────────────────────────────
    /**
     * Reassign the waiter for a table mid-session.
     * Preserves the previous waiter in assignment history.
     *
     * @param {string} tableId
     * @param {string} newWaiterId
     * @param {Object} [opts]
     * @param {string} [opts.reassignedBy]  — operator id (defaults to CurrentStaff)
     * @returns {Object|null}
     */
    reassign: function (tableId, newWaiterId, opts) {
      opts = opts || {};
      var resolved = WaiterManager.resolveWaiter(newWaiterId);
      if (!resolved) {
        console.warn('[WaiterManager] reassign() — unknown newWaiterId:', newWaiterId);
        return null;
      }

      var previous = _readAssignment(tableId);
      var previousSnapshot = previous
        ? { waiterId: previous.waiterId, waiterName: previous.waiterName, assignedAt: previous.assignedAt }
        : null;

      var reassignedBy = opts.reassignedBy || _operatorId();

      var assignment = {
        waiterId       : resolved.waiterId,
        waiterName     : resolved.waiterName,
        assignedAt     : previous ? previous.assignedAt : _now(), // preserve original assignment time
        assignedBy     : previous ? previous.assignedBy : reassignedBy,
        previousWaiter : previousSnapshot,
        reassignedBy   : reassignedBy,
        reassignedAt   : _now(),
      };

      _writeAssignment(tableId, assignment);

      console.log('[WAITER REASSIGNED] table:', tableId,
        '| previous:', previousSnapshot ? previousSnapshot.waiterName : 'none',
        '| new:', resolved.waiterName, '(' + resolved.waiterId + ')',
        '| by:', reassignedBy);

      _emit('WAITER_REASSIGNED', {
        tableId        : tableId,
        waiterId       : resolved.waiterId,
        waiterName     : resolved.waiterName,
        previousWaiter : previousSnapshot,
        reassignedBy   : reassignedBy,
        reassignedAt   : assignment.reassignedAt,
      });

      return assignment;
    },

    // ── getAssignment ─────────────────────────────────────────────────────────
    /**
     * Returns the current waiter assignment for a table, or null if unassigned.
     * Always validates the waiter is still active in StaffManager.
     *
     * @param {string} tableId
     * @returns {Object|null}
     */
    getAssignment: function (tableId) {
      var raw = _readAssignment(tableId);
      if (!raw || !raw.waiterId) return null;

      // Validate against StaffManager — if waiter was deleted/deactivated, show Unassigned
      var resolved = WaiterManager.resolveWaiter(raw.waiterId);
      if (!resolved || resolved.waiterName === 'Unassigned') {
        return Object.assign({}, raw, { waiterName: 'Unassigned', _inactive: true });
      }

      return raw;
    },

    // ── getWaiterName ─────────────────────────────────────────────────────────
    /**
     * Convenience: returns waiter display name for a table, or 'Unassigned'.
     *
     * @param {string} tableId
     * @returns {string}
     */
    getWaiterName: function (tableId) {
      var a = WaiterManager.getAssignment(tableId);
      return (a && a.waiterName) ? a.waiterName : 'Unassigned';
    },

    // ── clearAssignment ───────────────────────────────────────────────────────
    /**
     * Remove the waiter assignment from a table session.
     *
     * @param {string} tableId
     */
    clearAssignment: function (tableId) {
      _writeAssignment(tableId, null);
      console.log('[WaiterManager] Assignment cleared for table:', tableId);
    },

    // ── buildDropdownHTML ─────────────────────────────────────────────────────
    /**
     * Build <option> elements for a waiter <select> dropdown.
     * Includes role badge icons from RoleRegistry.
     *
     * @param {Object} [opts]
     * @param {string} [opts.placeholder]   — e.g. "Select Waiter" (value="")
     * @param {string} [opts.selectedId]    — pre-select this waiterId
     * @param {boolean} [opts.includeUnassigned] — add "Unassigned" option (value="")
     * @returns {string}  HTML fragment of <option> elements
     */
    buildDropdownHTML: function (opts) {
      opts = opts || {};
      var waiters = WaiterManager.getWaiters();
      var html    = '';

      if (opts.placeholder) {
        html += '<option value="">' + _esc(opts.placeholder) + '</option>';
      }
      if (opts.includeUnassigned) {
        html += '<option value="">— Unassigned —</option>';
      }

      for (var i = 0; i < waiters.length; i++) {
        var w       = waiters[i];
        var icon    = '';
        var sel     = (w.id === opts.selectedId) ? ' selected' : '';
        try {
          if (typeof RoleRegistry !== 'undefined') {
            icon = RoleRegistry.getRoleIcon(w.role) + '\u00a0';
          }
        } catch (e) {}
        html += '<option value="' + _esc(w.id) + '"' + sel + '>'
          + icon + _esc(w.name)
          + '</option>';
      }

      return html;
    },

    // ── attachDropdown ────────────────────────────────────────────────────────
    /**
     * Populate an existing <select> element with waiter options.
     * Safe to call multiple times — replaces content each time.
     *
     * @param {HTMLSelectElement} selectEl
     * @param {Object} [opts]  — same as buildDropdownHTML opts
     */
    attachDropdown: function (selectEl, opts) {
      if (!selectEl) return;
      selectEl.innerHTML = WaiterManager.buildDropdownHTML(opts);
    },

    // ── renderChip ────────────────────────────────────────────────────────────
    /**
     * Render a compact waiter chip HTML for display on table cards.
     *
     * Example output:
     *   <span class="waiter-chip waiter-chip--assigned">🍽️ Rahul</span>
     *   <span class="waiter-chip waiter-chip--unassigned">Unassigned</span>
     *
     * @param {string} tableId
     * @returns {string}  HTML string
     */
    renderChip: function (tableId) {
      var a = WaiterManager.getAssignment(tableId);
      if (!a || !a.waiterId || a.waiterName === 'Unassigned') {
        return '<span class="waiter-chip waiter-chip--unassigned">Unassigned</span>';
      }

      var icon = '🍽️';
      try {
        if (typeof RoleRegistry !== 'undefined') {
          var s = typeof StaffManager !== 'undefined' ? StaffManager.getById(a.waiterId) : null;
          if (s) icon = RoleRegistry.getRoleIcon(s.role);
        }
      } catch (e) {}

      return '<span class="waiter-chip waiter-chip--assigned" title="Waiter: ' + _esc(a.waiterName) + '">'
        + icon + '\u00a0' + _esc(a.waiterName)
        + '</span>';
    },

    // ── getSettlementData ─────────────────────────────────────────────────────
    /**
     * Returns servedBy object for inclusion in settlement / order history payloads.
     *
     * @param {string} tableId
     * @returns {{ servedBy: string, servedByName: string }}
     */
    getSettlementData: function (tableId) {
      var a = WaiterManager.getAssignment(tableId);
      return {
        servedBy    : a ? a.waiterId   : '',
        servedByName: a ? a.waiterName : 'Unassigned',
      };
    },

    // ── openAssignModal ───────────────────────────────────────────────────────
    /**
     * Opens the built-in waiter assignment modal for a table.
     * Injects the modal DOM if not already present, then shows it.
     *
     * @param {string} tableId
     * @param {Object} [opts]
     * @param {Function} [opts.onAssigned]  — callback(assignment) after assign/reassign
     */
    openAssignModal: function (tableId, opts) {
      opts = opts || {};
      _ensureModalCSS();

      var existing = _readAssignment(tableId);
      var currentId   = existing ? existing.waiterId   : '';
      var currentName = existing ? existing.waiterName : '';
      var isReassign  = !!(existing && existing.waiterId);

      var waiters = WaiterManager.getWaiters();
      var tableLabel = tableId; // could be enriched from TableManager if needed

      // Build options
      var optionsHtml = '<option value="">— Select Waiter —</option>';
      for (var i = 0; i < waiters.length; i++) {
        var w    = waiters[i];
        var icon = '';
        var sel  = (w.id === currentId) ? ' selected' : '';
        try {
          if (typeof RoleRegistry !== 'undefined') icon = RoleRegistry.getRoleIcon(w.role) + '\u00a0';
        } catch(e) {}
        var badgeHtml = '';
        try {
          if (typeof RoleRegistry !== 'undefined') badgeHtml = RoleRegistry.renderBadgeCompact(w.role);
        } catch(e) {}
        optionsHtml += '<option value="' + _esc(w.id) + '"' + sel + '>'
          + icon + _esc(w.name) + '</option>';
      }

      // Build waiter list for visual selection
      var listHtml = '';
      if (waiters.length === 0) {
        listHtml = '<div class="wm-no-waiters">No active waiters configured.<br>'
          + '<small>Add waiters in Settings → Staff Management.</small></div>';
      } else {
        for (var j = 0; j < waiters.length; j++) {
          var ww = waiters[j];
          var isSelected = (ww.id === currentId);
          var roleIcon   = '🍽️';
          var roleColor  = '#fbbf24';
          var roleBadge  = '';
          try {
            if (typeof RoleRegistry !== 'undefined') {
              roleIcon  = RoleRegistry.getRoleIcon(ww.role);
              roleColor = RoleRegistry.getRoleColor(ww.role);
              roleBadge = RoleRegistry.renderBadgeCompact(ww.role);
            }
          } catch(e) {}
          listHtml += '<div class="wm-waiter-item' + (isSelected ? ' wm-selected' : '') + '"'
            + ' data-id="' + _esc(ww.id) + '"'
            + ' onclick="WaiterManager._modalSelect(\'' + _esc(ww.id) + '\')">'
            + '<span class="wm-waiter-avatar" style="background:' + roleColor + '22;border-color:' + roleColor + '44">'
            + roleIcon
            + '</span>'
            + '<span class="wm-waiter-info">'
            + '<span class="wm-waiter-name">' + _esc(ww.name) + '</span>'
            + '<span class="wm-waiter-badge">' + roleBadge + '</span>'
            + '</span>'
            + (isSelected ? '<span class="wm-check">✓</span>' : '')
            + '</div>';
        }
      }

      var previousHtml = '';
      if (isReassign && existing.previousWaiter && existing.previousWaiter.waiterName) {
        previousHtml = '<div class="wm-previous-info">Previous: '
          + _esc(existing.previousWaiter.waiterName) + '</div>';
      }

      var modalHtml = '<div class="wm-overlay" id="wm-overlay" onclick="WaiterManager._closeModal()">'
        + '<div class="wm-modal" onclick="event.stopPropagation()">'
        + '<div class="wm-header">'
        + '<div class="wm-title">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>'
        + (isReassign ? 'Reassign Waiter' : 'Assign Waiter')
        + '</div>'
        + '<span class="wm-table-tag">Table ' + _esc(tableLabel) + '</span>'
        + '<button class="wm-close" onclick="WaiterManager._closeModal()">✕</button>'
        + '</div>'
        + (currentName ? '<div class="wm-current-info">Current: <strong>' + _esc(currentName) + '</strong></div>' : '')
        + previousHtml
        + '<div class="wm-list" id="wm-list">' + listHtml + '</div>'
        + '<div class="wm-footer">'
        + '<button class="wm-btn-cancel" onclick="WaiterManager._closeModal()">Cancel</button>'
        + (isReassign ? '<button class="wm-btn-clear" onclick="WaiterManager._modalClear()">Remove Waiter</button>' : '')
        + '<button class="wm-btn-confirm" id="wm-confirm" onclick="WaiterManager._modalConfirm()">'
        + (isReassign ? 'Reassign' : 'Assign') + '</button>'
        + '</div>'
        + '</div>'
        + '</div>';

      // Inject/replace modal
      var old = document.getElementById('wm-overlay');
      if (old) old.remove();
      var tmp = document.createElement('div');
      tmp.innerHTML = modalHtml;
      document.body.appendChild(tmp.firstElementChild);

      // Store context on the modal element for confirm handler
      var overlay = document.getElementById('wm-overlay');
      overlay._wmTableId    = tableId;
      overlay._wmIsReassign = isReassign;
      overlay._wmSelected   = currentId || '';
      overlay._wmOnAssigned = opts.onAssigned || null;
    },

    // ── Internal modal helpers (called by onclick attributes) ─────────────────

    _modalSelect: function (waiterId) {
      var overlay = document.getElementById('wm-overlay');
      if (!overlay) return;
      overlay._wmSelected = waiterId;
      // Update visual selection
      var items = document.querySelectorAll('#wm-overlay .wm-waiter-item');
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var isThis = (item.dataset.id === waiterId);
        item.classList.toggle('wm-selected', isThis);
        // Update checkmark
        var check = item.querySelector('.wm-check');
        if (isThis && !check) {
          var chk = document.createElement('span');
          chk.className = 'wm-check';
          chk.textContent = '✓';
          item.appendChild(chk);
        } else if (!isThis && check) {
          check.remove();
        }
      }
    },

    _modalConfirm: function () {
      var overlay = document.getElementById('wm-overlay');
      if (!overlay) return;
      var tableId    = overlay._wmTableId;
      var selected   = overlay._wmSelected;
      var isReassign = overlay._wmIsReassign;
      var onAssigned = overlay._wmOnAssigned;

      if (!selected) {
        var confirmBtn = document.getElementById('wm-confirm');
        if (confirmBtn) {
          confirmBtn.textContent = 'Select a waiter first!';
          setTimeout(function () {
            if (confirmBtn) confirmBtn.textContent = isReassign ? 'Reassign' : 'Assign';
          }, 1500);
        }
        return;
      }

      var assignment = isReassign
        ? WaiterManager.reassign(tableId, selected)
        : WaiterManager.assign(tableId, selected);

      WaiterManager._closeModal();
      if (typeof onAssigned === 'function') onAssigned(assignment);
    },

    _modalClear: function () {
      var overlay = document.getElementById('wm-overlay');
      if (!overlay) return;
      var tableId    = overlay._wmTableId;
      var onAssigned = overlay._wmOnAssigned;
      WaiterManager.clearAssignment(tableId);
      WaiterManager._closeModal();
      if (typeof onAssigned === 'function') onAssigned(null);
    },

    _closeModal: function () {
      var overlay = document.getElementById('wm-overlay');
      if (overlay) overlay.remove();
    },

  }; // end WaiterManager

  // ─── XSS-safe escaping ───────────────────────────────────────────────────
  function _esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ─── Inject modal CSS once ────────────────────────────────────────────────
  var _cssInjected = false;
  function _ensureModalCSS() {
    if (_cssInjected) return;
    _cssInjected = true;
    var style = document.createElement('style');
    style.id  = 'wm-modal-css';
    style.textContent = `
/* ── Waiter Manager Modal — Phase 7F.3.5 ─────────────────────────────── */
.wm-overlay {
  position: fixed; inset: 0; z-index: 9900;
  background: rgba(0,0,0,.55); backdrop-filter: blur(3px);
  display: flex; align-items: center; justify-content: center;
  animation: wm-fadein .15s ease;
}
@keyframes wm-fadein { from { opacity:0 } to { opacity:1 } }

.wm-modal {
  background: var(--card-bg, #1e2230);
  border: 1px solid var(--border, #2d3448);
  border-radius: 16px;
  width: 360px; max-width: 94vw;
  max-height: 80vh;
  display: flex; flex-direction: column;
  box-shadow: 0 24px 60px rgba(0,0,0,.4);
  overflow: hidden;
  animation: wm-slidein .18s ease;
}
@keyframes wm-slidein { from { transform:translateY(12px); opacity:0 } to { transform:translateY(0); opacity:1 } }

.wm-header {
  display: flex; align-items: center; gap: 10px;
  padding: 16px 18px 12px;
  border-bottom: 1px solid var(--border, #2d3448);
}
.wm-title {
  display: flex; align-items: center; gap: 8px;
  font-weight: 700; font-size: 15px;
  color: var(--text-primary, #e2e8f0);
  flex: 1;
}
.wm-table-tag {
  background: var(--accent-muted, #1e3a5f);
  color: var(--accent, #60a5fa);
  border-radius: 99px;
  padding: 2px 10px;
  font-size: 12px; font-weight: 600;
}
.wm-close {
  background: none; border: none;
  color: var(--text-muted, #94a3b8);
  font-size: 16px; cursor: pointer;
  width: 28px; height: 28px;
  border-radius: 6px;
  display: flex; align-items: center; justify-content: center;
  transition: background .15s, color .15s;
}
.wm-close:hover { background: var(--hover-bg, #2d3448); color: var(--text-primary, #e2e8f0); }

.wm-current-info, .wm-previous-info {
  padding: 8px 18px 0;
  font-size: 12px;
  color: var(--text-muted, #94a3b8);
}
.wm-current-info strong { color: var(--text-primary, #e2e8f0); }

.wm-list {
  flex: 1; overflow-y: auto;
  padding: 10px 12px;
  display: flex; flex-direction: column; gap: 6px;
}
.wm-list::-webkit-scrollbar { width: 4px; }
.wm-list::-webkit-scrollbar-thumb { background: var(--border, #2d3448); border-radius: 4px; }

.wm-waiter-item {
  display: flex; align-items: center; gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid transparent;
  cursor: pointer;
  transition: background .15s, border-color .15s;
}
.wm-waiter-item:hover { background: var(--hover-bg, #2d3448); }
.wm-waiter-item.wm-selected {
  background: var(--accent-muted, #1e3a5f);
  border-color: var(--accent, #60a5fa);
}

.wm-waiter-avatar {
  width: 38px; height: 38px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 18px;
  border: 1px solid transparent;
  flex-shrink: 0;
}
.wm-waiter-info { flex: 1; display: flex; flex-direction: column; gap: 3px; }
.wm-waiter-name { font-size: 14px; font-weight: 600; color: var(--text-primary, #e2e8f0); }
.wm-waiter-badge { }
.wm-check {
  color: var(--accent, #60a5fa);
  font-size: 16px; font-weight: 700;
}

.wm-no-waiters {
  text-align: center;
  padding: 28px 12px;
  color: var(--text-muted, #94a3b8);
  font-size: 13px;
  line-height: 1.6;
}

.wm-footer {
  display: flex; gap: 8px; align-items: center;
  padding: 12px 16px;
  border-top: 1px solid var(--border, #2d3448);
}
.wm-btn-cancel, .wm-btn-confirm, .wm-btn-clear {
  border: none; border-radius: 8px;
  padding: 8px 16px;
  font-size: 13px; font-weight: 600;
  cursor: pointer;
  transition: opacity .15s, transform .1s;
}
.wm-btn-cancel:active, .wm-btn-confirm:active, .wm-btn-clear:active { transform: scale(.97); }
.wm-btn-cancel {
  background: var(--hover-bg, #2d3448);
  color: var(--text-muted, #94a3b8);
}
.wm-btn-cancel:hover { opacity: .8; }
.wm-btn-clear {
  background: #3d1a1a;
  color: #f87171;
}
.wm-btn-clear:hover { opacity: .85; }
.wm-btn-confirm {
  margin-left: auto;
  background: var(--accent, #60a5fa);
  color: #0f172a;
}
.wm-btn-confirm:hover { opacity: .9; }

/* ── Waiter chip on table cards ──────────────────────────────────────────── */
.waiter-chip {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 12px; font-weight: 600;
  border-radius: 99px;
  padding: 2px 8px;
}
.waiter-chip--assigned {
  background: #fbbf2420;
  color: #fbbf24;
  border: 1px solid #fbbf2440;
}
.waiter-chip--unassigned {
  background: var(--hover-bg, #2d3448);
  color: var(--text-muted, #94a3b8);
  border: 1px solid transparent;
}

/* ── Waiter assign button on table cards ────────────────────────────────── */
.table-assign-btn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 10px;
  border: 1px solid var(--border, #2d3448);
  border-radius: 8px;
  background: none;
  color: var(--text-muted, #94a3b8);
  font-size: 12px; font-weight: 500;
  cursor: pointer;
  transition: background .15s, color .15s, border-color .15s;
}
.table-assign-btn:hover {
  background: var(--hover-bg, #2d3448);
  color: var(--text-primary, #e2e8f0);
  border-color: var(--accent, #60a5fa);
}
`;
    document.head.appendChild(style);
  }

  // ─── eventBus listeners for live sync ─────────────────────────────────────
  function _initEventListeners() {
    if (typeof eventBus === 'undefined' && typeof global.eventBus === 'undefined') return;
    var bus = global.eventBus || eventBus;
    if (!bus || typeof bus.on !== 'function') return;

    // When staff is updated from Settings, re-validate all assignments
    bus.on('STAFF_UPDATED', function () {
      console.log('[WaiterManager] STAFF_UPDATED — waiter assignments will re-validate on next access.');
    });

    // When a table session is opened/restored (e.g. counter → back to table view),
    // re-sync the localStorage assignment back into the fresh session.
    bus.on('TABLE_SESSION_OPENED', function (payload) {
      if (!payload || !payload.tableId) return;
      var tableId = payload.tableId;
      var lsMap = _loadLS();
      var saved = lsMap[tableId];
      if (saved && saved.waiterId) {
        try {
          if (typeof TableSessionManager !== 'undefined') {
            var sess = TableSessionManager.get(tableId);
            if (sess) {
              TableSessionManager.update(tableId, {
                meta  : { waiter: saved },
                waiter: saved.waiterName || '',
              });
              console.log('[WaiterManager] TABLE_SESSION_OPENED — restored assignment for',
                tableId, '→', saved.waiterName);
            }
          }
        } catch (e) {}
      }
    });

    // When a session is fully closed/settled, clean up localStorage assignment
    bus.on('TABLE_SESSION_CLOSED', function (payload) {
      if (!payload || !payload.tableId) return;
      var map = _loadLS();
      delete map[payload.tableId];
      _saveLS(map);
      console.log('[WaiterManager] TABLE_SESSION_CLOSED — assignment cleared for', payload.tableId);
    });

    // Also clear on payment success (table settled)
    bus.on('PAYMENT_SUCCESS', function (payload) {
      if (!payload || !payload.tableId) return;
      var map = _loadLS();
      delete map[payload.tableId];
      _saveLS(map);
    });
  }

  // ─── Auto-init ────────────────────────────────────────────────────────────
  function _init() {
    _initEventListeners();
    console.log('[WaiterManager] ✅ Phase 7F.3.5 — Waiter Assignment System loaded.');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    _init();
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.WaiterManager = WaiterManager;

}(window));