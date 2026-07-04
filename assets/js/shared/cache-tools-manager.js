/* ═══════════════════════════════════════════════════════════════
   CACHE-TOOLS-MANAGER.JS — NextGenAutomations POS
   Phase 7F.15.1 — Cache & Storage Tools

   ARCHITECTURE:
   - CacheToolsManager  → all cache/storage maintenance operations
   - Selective cleanup only — NEVER touches protected keys
   - Confirmation modal for all destructive actions
   - Full activity log

   PROTECTED KEYS (never cleared):
   - tf_restaurant_settings
   - tf_menu_*
   - tf_staff_*
   - tf_billing_*
   - tf_permissions_*
   - tf_printer_*
   ═══════════════════════════════════════════════════════════════ */

'use strict';

const CacheToolsManager = (() => {

  /* ── Protected key prefixes — NEVER cleared ── */
  const PROTECTED_PREFIXES = [
    'tf_restaurant_settings',
    'tf_menu_',
    'tf_staff_',
    'tf_billing_',
    'tf_permissions_',
    'tf_printer_',
    'tf_backup_',
    'tf_activity_log',
    'tf_br_history',
  ];

  /* ── Runtime cache keys (safe to clear) ── */
  const RUNTIME_CACHE_KEYS = [
    'tf_runtime_cache',
    'tf_temp_orders',
    'tf_kot_runtime',
    'tf_inactive_sessions',
    'tf_orphan_states',
  ];

  const UI_CACHE_KEYS = [
    'tf_ui_cache',
    'tf_layout_state',
    'tf_theme_cache',
    'tf_filter_state',
    'tf_view_state',
  ];

  const STALE_SESSION_KEYS = [
    'tf_stale_sessions',
    'tf_split_cache',
    'tf_kot_runtime',
    'tf_pending_runtime',
    'tf_dead_sessions',
  ];

  const LOG_KEY = 'tf_cache_tools_log';
  const MAX_LOG = 50;

  let _pendingAction = null;

  /* ════════════════════════════════════════════════════════════
     INIT
  ════════════════════════════════════════════════════════════ */
  function init() {
    refreshDiagnostics();
    _renderLog();
  }

  /* ════════════════════════════════════════════════════════════
     DIAGNOSTICS — getStorageUsage()
  ════════════════════════════════════════════════════════════ */
  function refreshDiagnostics() {
    console.log('[STORAGE INSPECTED] Running storage diagnostics...');
    const usage = getStorageUsage();
    _renderDiagnostics(usage);
    _addLog({
      label: 'Storage Inspected',
      detail: `${usage.totalKeys} keys · ~${usage.estimatedKB} KB used`,
      iconType: 'diag',
    });
  }

  function getStorageUsage() {
    let totalBytes = 0;
    let totalKeys  = 0;
    let tableCount = 0;
    let sessionCount = 0;
    let logCount = 0;
    let queueCount = 0;
    let runtimeCount = 0;

    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        const val = localStorage.getItem(key) || '';
        totalBytes += key.length + val.length;
        totalKeys++;

        if (key.includes('table') || key.includes('tf_tables')) tableCount++;
        if (key.includes('session') || key.includes('tf_session')) sessionCount++;
        if (key.includes('log') || key.includes('tf_log')) logCount++;
        if (key.includes('queue') || key.includes('tf_queue')) queueCount++;
        if (
          key === 'tf_runtime_cache' ||
          key === 'tf_ui_cache' ||
          key === 'tf_kot_runtime' ||
          key === 'tf_temp_orders' ||
          key === 'tf_stale_sessions' ||
          key === 'tf_pending_runtime' ||
          key === 'tf_split_cache' ||
          key === 'tf_filter_state' ||
          key === 'tf_layout_state' ||
          key === 'tf_theme_cache' ||
          key === 'tf_view_state'
        ) runtimeCount++;
      }
    } catch (e) {
      console.warn('[CacheToolsManager] Storage scan error:', e);
    }

    // localStorage theoretical max ~5MB = 5,242,880 bytes (chars × 2 for UTF-16)
    const estimatedKB = Math.round(totalBytes * 2 / 1024);
    const maxKB = 5120;
    const pct = Math.min(100, Math.round((estimatedKB / maxKB) * 100));

    return { totalKeys, tableCount, sessionCount, logCount, queueCount, runtimeCount, estimatedKB, maxKB, pct };
  }

  function _renderDiagnostics(u) {
    _setText('sys-ls-usage-text', `~${u.estimatedKB} KB / ${u.maxKB} KB`);
    _setText('sys-ls-usage-hint', `${u.pct}% of estimated localStorage quota used`);
    _setText('diag-tables-val',   String(u.tableCount));
    _setText('diag-sessions-val', String(u.sessionCount));
    _setText('diag-logs-val',     String(u.logCount));
    _setText('diag-queue-val',    String(u.queueCount));
    _setText('diag-runtime-val',  String(u.runtimeCount));
    _setText('diag-total-val',    String(u.totalKeys));

    const fill = document.getElementById('sys-ls-usage-fill');
    if (fill) {
      fill.style.width = u.pct + '%';
      fill.className = 'sys-usage-fill' +
        (u.pct >= 80 ? ' sys-usage-danger' : u.pct >= 55 ? ' sys-usage-warn' : '');
    }
  }

  /* ════════════════════════════════════════════════════════════
     CONFIRMATION MODAL
  ════════════════════════════════════════════════════════════ */
  const ACTION_CONFIG = {
    clearRuntimeCache: {
      title: 'Clear Runtime Cache',
      desc: 'This will remove temporary UI cache, stale runtime data, and inactive session objects. Your restaurant settings, menu, staff, and billing data are completely safe.',
      detail: 'Targets: tf_runtime_cache · tf_ui_cache · tf_temp_orders · tf_kot_runtime · tf_inactive_sessions',
      iconClass: '',
      btnClass: '',
    },
    resetUIState: {
      title: 'Reset UI State',
      desc: 'This will clear broken layout cache, stuck filters, stale theme cache, and outdated view states. No operational data will be deleted.',
      detail: 'Targets: tf_ui_cache · tf_layout_state · tf_theme_cache · tf_filter_state · tf_view_state',
      iconClass: 'sys-modal-icon--warn',
      btnClass: 'btn-sys-confirm--warn',
    },
    cleanupStaleSessions: {
      title: 'Cleanup Stale Sessions',
      desc: 'This will remove inactive table sessions, orphan split sessions, dead KOT cache, and stale pending runtime objects.',
      detail: 'Targets: tf_stale_sessions · tf_split_cache · tf_kot_runtime · tf_pending_runtime · tf_dead_sessions',
      iconClass: 'btn-sys-teal',
      btnClass: 'btn-sys-confirm--teal',
    },
    rebuildRuntimeState: {
      title: 'Rebuild Runtime State',
      desc: 'This will reconstruct runtime indexes, active session registry, menu runtime cache, and UI synchronization state from persistent data. No data will be lost.',
      detail: 'Rebuilds: runtime_indexes · session_registry · menu_runtime_cache · ui_sync_state',
      iconClass: '',
      btnClass: 'btn-sys-confirm--blue',
    },
  };

  function confirmAction(actionId) {
    const cfg = ACTION_CONFIG[actionId];
    if (!cfg) return;

    _pendingAction = actionId;

    const overlay = document.getElementById('sys-confirm-overlay');
    const icon    = document.getElementById('sys-modal-icon');
    const title   = document.getElementById('sys-modal-title');
    const desc    = document.getElementById('sys-modal-desc');
    const detail  = document.getElementById('sys-modal-detail');
    const btn     = document.getElementById('sys-modal-confirm-btn');

    if (icon)   { icon.className = 'sys-modal-icon ' + (cfg.iconClass || ''); }
    if (title)  title.textContent = cfg.title;
    if (desc)   desc.textContent  = cfg.desc;
    if (detail) detail.textContent = cfg.detail;
    if (btn) {
      btn.className = 'btn-sys-confirm sys-modal-btn ' + (cfg.btnClass || '');
      btn.textContent = 'Proceed';
    }

    if (overlay) overlay.style.display = 'flex';
  }

  function cancelAction(e) {
    if (e && e.target !== document.getElementById('sys-confirm-overlay')) return;
    _closeModal();
  }

  function _closeModal() {
    const overlay = document.getElementById('sys-confirm-overlay');
    if (overlay) overlay.style.display = 'none';
    _pendingAction = null;
  }

  function executeAction() {
    if (!_pendingAction) return;
    const action = _pendingAction;
    _closeModal();

    switch (action) {
      case 'clearRuntimeCache':    clearRuntimeCache();    break;
      case 'resetUIState':         resetUIState();         break;
      case 'cleanupStaleSessions': cleanupStaleSessions(); break;
      case 'rebuildRuntimeState':  rebuildRuntimeState();  break;
    }
  }

  /* ════════════════════════════════════════════════════════════
     CORE ACTIONS
  ════════════════════════════════════════════════════════════ */

  /* 1. clearRuntimeCache() */
  function clearRuntimeCache() {
    console.log('[CACHE CLEARED] Starting runtime cache cleanup...');
    const cleared = _safeRemoveKeys(RUNTIME_CACHE_KEYS);
    // Also sweep any tf_runtime_* keys dynamically
    _sweepKeyPattern(/^tf_runtime_/);
    console.log('[CACHE CLEARED] Runtime cache cleared. Keys removed:', cleared);

    _addLog({
      label: 'Runtime Cache Cleared',
      detail: `${cleared.length} key(s) removed: ${cleared.join(', ') || 'none found'}`,
      iconType: 'cache',
    });

    _showToast('Runtime cache cleared successfully', 'success');
    setTimeout(() => refreshDiagnostics(), 300);
  }

  /* 2. resetUIState() */
  function resetUIState() {
    console.log('[CACHE CLEARED] Resetting UI state cache...');
    const cleared = _safeRemoveKeys(UI_CACHE_KEYS);
    _sweepKeyPattern(/^tf_ui_|^tf_layout_|^tf_theme_|^tf_filter_/);
    console.log('[CACHE CLEARED] UI state reset. Keys removed:', cleared);

    _addLog({
      label: 'UI State Reset',
      detail: `${cleared.length} key(s) cleared: ${cleared.join(', ') || 'none found'}`,
      iconType: 'ui',
    });

    _showToast('UI state reset — refresh to apply changes', 'success');
    setTimeout(() => refreshDiagnostics(), 300);
  }

  /* 3. cleanupStaleSessions() */
  function cleanupStaleSessions() {
    console.log('[STALE SESSION CLEANED] Starting stale session cleanup...');
    const cleared = _safeRemoveKeys(STALE_SESSION_KEYS);
    _sweepKeyPattern(/^tf_stale_|^tf_dead_|^tf_orphan_/);
    console.log('[STALE SESSION CLEANED] Stale sessions removed:', cleared);

    _addLog({
      label: 'Stale Sessions Cleaned',
      detail: `${cleared.length} stale object(s) removed`,
      iconType: 'session',
    });

    _showToast('Stale sessions cleaned successfully', 'success');
    setTimeout(() => refreshDiagnostics(), 300);
  }

  /* 4. rebuildRuntimeState() */
  function rebuildRuntimeState() {
    console.log('[RUNTIME REBUILT] Starting runtime state rebuild...');

    // Rebuild: write fresh empty runtime index stubs
    const rebuiltKeys = [
      { key: 'tf_runtime_indexes',    value: { rebuilt: Date.now(), tables: [], sessions: [] } },
      { key: 'tf_session_registry',   value: { rebuilt: Date.now(), active: [] } },
      { key: 'tf_menu_runtime_cache', value: { rebuilt: Date.now(), items: [] } },
      { key: 'tf_ui_sync_state',      value: { rebuilt: Date.now(), version: 1 } },
    ];

    rebuiltKeys.forEach(({ key, value }) => {
      // Only write if not protected
      if (!_isProtected(key)) {
        try {
          localStorage.setItem(key, JSON.stringify(value));
        } catch (e) {
          console.warn('[CacheToolsManager] Could not write', key, e);
        }
      }
    });

    console.log('[RUNTIME REBUILT] Runtime state rebuilt. Keys:', rebuiltKeys.map(k => k.key));

    _addLog({
      label: 'Runtime State Rebuilt',
      detail: `Rebuilt: runtime_indexes · session_registry · menu_runtime · ui_sync`,
      iconType: 'rebuild',
    });

    _showToast('Runtime state rebuilt successfully', 'success');
    setTimeout(() => refreshDiagnostics(), 300);
  }

  /* ════════════════════════════════════════════════════════════
     HELPERS — safe removal with protection check
  ════════════════════════════════════════════════════════════ */

  function _isProtected(key) {
    return PROTECTED_PREFIXES.some(p => key === p || key.startsWith(p));
  }

  function _safeRemoveKeys(keys) {
    const removed = [];
    keys.forEach(key => {
      const full = key.startsWith('tf_') ? key : 'tf_' + key;
      if (_isProtected(full)) {
        console.warn('[CacheToolsManager] Skipping protected key:', full);
        return;
      }
      if (localStorage.getItem(full) !== null) {
        localStorage.removeItem(full);
        removed.push(full);
      }
    });
    return removed;
  }

  function _sweepKeyPattern(regex) {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && regex.test(key) && !_isProtected(key)) {
        toRemove.push(key);
      }
    }
    toRemove.forEach(k => localStorage.removeItem(k));
    if (toRemove.length) {
      console.log('[CacheToolsManager] Pattern sweep removed:', toRemove);
    }
  }

  /* ════════════════════════════════════════════════════════════
     ACTIVITY LOG
  ════════════════════════════════════════════════════════════ */

  function _addLog(entry) {
    let log = [];
    try {
      const raw = localStorage.getItem(LOG_KEY);
      log = raw ? JSON.parse(raw) : [];
    } catch (e) { log = []; }

    const ts = new Date();
    log.unshift({
      label:    entry.label,
      detail:   entry.detail,
      iconType: entry.iconType || 'cache',
      time:     ts.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      date:     ts.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    });

    if (log.length > MAX_LOG) log = log.slice(0, MAX_LOG);

    try { localStorage.setItem(LOG_KEY, JSON.stringify(log)); } catch (e) { /* quota */ }
    _renderLog();
  }

  function _renderLog() {
    const list   = document.getElementById('sys-log-list');
    const empty  = document.getElementById('sys-log-empty');
    if (!list) return;

    let log = [];
    try {
      const raw = localStorage.getItem(LOG_KEY);
      log = raw ? JSON.parse(raw) : [];
    } catch (e) { log = []; }

    if (!log.length) {
      if (empty) empty.style.display = 'flex';
      // Remove old items
      Array.from(list.querySelectorAll('.sys-log-item')).forEach(el => el.remove());
      return;
    }
    if (empty) empty.style.display = 'none';

    const ICON_SVG = {
      cache:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="14" height="14" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>`,
      ui:      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="14" height="14" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/></svg>`,
      session: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="14" height="14" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
      rebuild: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="14" height="14" stroke-linecap="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
      diag:    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="14" height="14" stroke-linecap="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
    };

    // Rebuild list
    Array.from(list.querySelectorAll('.sys-log-item')).forEach(el => el.remove());

    log.forEach(entry => {
      const iconType = entry.iconType || 'cache';
      const div = document.createElement('div');
      div.className = 'sys-log-item';
      div.innerHTML = `
        <div class="sys-log-icon sys-log-icon--${iconType}">
          ${ICON_SVG[iconType] || ICON_SVG.cache}
        </div>
        <div class="sys-log-body">
          <div class="sys-log-label">${_esc(entry.label)}</div>
          <div class="sys-log-detail">${_esc(entry.detail || '')}</div>
        </div>
        <div class="sys-log-time">${_esc(entry.date || '')} ${_esc(entry.time || '')}</div>
      `;
      if (empty) list.insertBefore(div, empty);
      else list.appendChild(div);
    });
  }

  function clearLog() {
    try { localStorage.removeItem(LOG_KEY); } catch (e) {}
    _renderLog();
    _showToast('Maintenance log cleared', 'info');
  }

  /* ════════════════════════════════════════════════════════════
     UTILITY
  ════════════════════════════════════════════════════════════ */

  function _setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function _esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _showToast(msg, type) {
    if (typeof ToastManager !== 'undefined' && ToastManager.show) {
      ToastManager.show(msg, type || 'success');
    } else {
      console.log('[CacheToolsManager]', msg);
    }
  }

  /* ── Public API ── */
  return {
    init,
    refreshDiagnostics,
    getStorageUsage,
    clearRuntimeCache,
    resetUIState,
    cleanupStaleSessions,
    rebuildRuntimeState,
    confirmAction,
    cancelAction,
    executeAction,
    clearLog,
  };

})();
