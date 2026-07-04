/**
 * table-manager.js — Shared Table State Engine
 * NextGenAutomations POS — Phase 7F.3 (Dynamic Table System)
 *
 * Responsibilities:
 *  - Load & cache table data from tf_restaurant_settings.tables (sole source of truth)
 *  - Self-bootstrap DEFAULT_TABLES (T1–T4) when no config exists yet
 *  - Track table states and timers
 *  - Broadcast updates via EventBus (if available)
 *  - Auto-refresh every 15 seconds
 *
 * No migration layer. No hardcoded MOCK_TABLES.
 * All floors and tables are configured exclusively through Settings → Tables.
 */

(function (global) {
  'use strict';

  // ── Constants ──────────────────────────────────────────────
  const REFRESH_INTERVAL_MS = 15000;
  const STORAGE_KEY_TABLES  = 'tf_tables_state';
  const API_ENDPOINT        = '/api/tables'; // future backend

  // ── Status definitions ─────────────────────────────────────
  const STATUS = {
    AVAILABLE : 'available',
    RUNNING   : 'running',
    KOT_SENT  : 'kot_sent',
    PRINTED   : 'printed',
    PAID      : 'paid',
    PENDING   : 'pending',   // payment pending
    RESERVED  : 'reserved',
    ON_HOLD   : 'on_hold',   // Phase 7E.4 — intentional operational suspension
  };

  // ── Safe defaults (written to tf_restaurant_settings if no config exists) ─
  // MOCK_TABLES removed. Dynamic config from tf_restaurant_settings is the
  // sole source of truth. These minimal defaults bootstrap a brand-new install.
  const DEFAULT_TABLES = [
    { id: 'T1', name: 'T1', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
    { id: 'T2', name: 'T2', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
    { id: 'T3', name: 'T3', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
    { id: 'T4', name: 'T4', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
  ];

  // ── Tenant-isolated localStorage helpers ───────────────────
  // Mirrors StorageManager._key() from settings.js exactly so that
  // table-manager reads from the same keyed slot that settings writes to.
  function _getRid() {
    try {
      var rid = localStorage.getItem('tf_restaurant_id') || '';
      if (!rid) {
        var u = JSON.parse(localStorage.getItem('tf_user') || '{}');
        rid = u.restaurant_id || u.restaurantId || '';
      }
      return rid;
    } catch (e) { return ''; }
  }

  function _rsKey() {
    // settings.js stores under  tf_restaurant_settings_<rid>
    var rid = _getRid();
    return rid ? 'tf_restaurant_settings_' + rid : 'tf_restaurant_settings';
  }

  function _stateKey() {
    // Isolate table runtime state per restaurant as well
    var rid = _getRid();
    return rid ? 'tf_tables_state_' + rid : 'tf_tables_state';
  }

  // ── Internal state ─────────────────────────────────────────
  let _tables        = {};     // { floorName: [tableObj, …] }
  let _refreshTimer  = null;
  let _listeners     = [];
  let _useMock       = true;   // auto-set to false once real API responds OK
  let _backendChecked = false; // prevent repeated probe on every load()
  // Bug 1/3 Fix: persist in-memory status overrides so that mock reload
  // (every 15s) does NOT overwrite a table that was just cleared to 'available'.
  let _statusOverrides = {};  // { tableId: { status, amount, startedAt, waiter, covers } }

  // ── Helpers ────────────────────────────────────────────────
  function _emit(event, data) {
    _listeners.forEach(fn => { try { fn(event, data); } catch(e){} });
    // Also push to EventBus if available
    if (global.EventBus && EventBus.emit) EventBus.emit(event, data);
  }

  function _elapsed(startedAt) {
    if (!startedAt) return null;
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}m ${String(s).padStart(2,'0')}s` : `${s}s`;
  }

  function _elapsedMins(startedAt) {
    if (!startedAt) return 0;
    return Math.floor((Date.now() - startedAt) / 60000);
  }

  // ── Dynamic config loader ──────────────────────────────────
  //
  // Sole source of truth: tf_restaurant_settings.tables
  // Written by the Settings → Tables UI.
  //
  // If the key is absent or empty, _loadDynamicConfig() writes safe
  // DEFAULT_TABLES into tf_restaurant_settings and returns those, so
  // the system is always self-bootstrapping. No migration layer needed.
  //
  // IDs and labels are taken verbatim from settings — never regenerated —
  // so existing TableSessionManager sessions survive intact.
  function _loadDynamicConfig() {
    try {
      const raw      = localStorage.getItem(_rsKey());
      const settings = raw ? JSON.parse(raw) : {};

      // ── Bootstrap: no tables configured yet → write safe defaults ───────
      // Only bootstrap if admin has NEVER saved a table config before.
      // If tables_initialized is true (admin explicitly saved settings, even
      // with 0 tables), we must NOT overwrite with defaults — that would undo
      // intentional deletions.
      if (!Array.isArray(settings.tables) || 
          (settings.tables.length === 0 && !settings.tables_initialized)) {
        const now = new Date().toISOString();
        settings.tables = DEFAULT_TABLES.map(function (t) {
          return Object.assign({}, t, { createdAt: now, updatedAt: now });
        });
        try {
          localStorage.setItem(_rsKey(), JSON.stringify(settings));
          console.log('[DEFAULT TABLES CREATED] No table config found — wrote ' +
            settings.tables.length + ' default tables to tf_restaurant_settings');
        } catch (e) {
          console.warn('[TableManager] Could not save default tables to localStorage:', e);
        }
      }

      // ── Collect valid table IDs from settings (Step 1) ─────────────────────
      const validTableIds = new Set(
        settings.tables
          .filter(function (t) { return t && t.id && t.active !== false; })
          .map(function (t) { return t.id; })
      );
      console.log('[DYNAMIC TABLE CLEANUP] Valid table IDs from settings: ' +
        Array.from(validTableIds).join(', '));

      // ── Clean stale entries from tf_tables_state (Step 1) ──────────────────
      // Prevents old table IDs (T5/T6/T7/T8 etc.) from being restored via
      // TableManager.restore() and showing up in the rendered table view.
      try {
        const rawState = localStorage.getItem(_stateKey());
        if (rawState) {
          const cachedState = JSON.parse(rawState);
          let staleFound = false;
          Object.keys(cachedState).forEach(function (floor) {
            const arr = cachedState[floor];
            if (!Array.isArray(arr)) return;
            arr.forEach(function (t) {
              if (t && t.id && !validTableIds.has(t.id)) {
                console.log('[STALE TABLE REMOVED] ' + t.id +
                  ' (floor: ' + floor + ') — not in current settings');
                staleFound = true;
              }
            });
            // Keep only valid tables in this floor
            cachedState[floor] = arr.filter(function (t) {
              return t && t.id && validTableIds.has(t.id);
            });
            // Remove floor entirely if it now has no tables
            if (cachedState[floor].length === 0) delete cachedState[floor];
          });
          if (staleFound) {
            localStorage.setItem(_stateKey(), JSON.stringify(cachedState));
            console.log('[RUNTIME STATE SYNCED] tf_tables_state cleaned — stale tables removed');
          }
        }
      } catch (cleanErr) {
        console.warn('[TableManager] Could not clean tf_tables_state:', cleanErr);
      }

      // ── Clean stale _statusOverrides (Step 2) ───────────────────────────────
      // If a table was deleted from settings, its in-memory override must go too
      // so it never gets re-applied during a load() cycle.
      Object.keys(_statusOverrides).forEach(function (id) {
        if (!validTableIds.has(id)) {
          delete _statusOverrides[id];
          console.log('[STALE TABLE REMOVED] Override purged for removed table: ' + id);
        }
      });

      // ── Group by floor, preserving insertion order ───────────────────────
      // RENDER SOURCE = SETTINGS (Step 3) — ONLY tables from tf_restaurant_settings
      // are included. No stale memory, no old floors, no cached mock tables.
      console.log('[RENDER SOURCE = SETTINGS] Building table layout from tf_restaurant_settings.tables only');
      const byFloor = {};
      settings.tables.forEach(function (t) {
        if (!t || !t.id) return;         // skip malformed entries
        if (t.active === false) return;  // skip disabled tables
        const floor = t.floor || 'Ground Floor';
        if (!byFloor[floor]) byFloor[floor] = [];
        byFloor[floor].push({
          id    : t.id,
          label : t.name || t.id,
          status: 'available',           // runtime status always starts fresh
          floor : floor,
        });
      });

      const floorNames  = Object.keys(byFloor);
      const activeCount = settings.tables.filter(function (t) { return t.active !== false; }).length;

      // ── Step 5: Hard reset safety — detect mismatch and log ────────────────
      try {
        const rawState = localStorage.getItem(_stateKey());
        if (rawState) {
          const cachedState   = JSON.parse(rawState);
          const cachedIds     = new Set();
          Object.values(cachedState).forEach(function (arr) {
            if (Array.isArray(arr)) arr.forEach(function (t) { if (t && t.id) cachedIds.add(t.id); });
          });
          const mismatch = Array.from(cachedIds).filter(function (id) { return !validTableIds.has(id); });
          if (mismatch.length > 0) {
            // Should not happen at this point (already cleaned above), but act as a
            // final safety net: nuke tf_tables_state entirely and let it rebuild.
            console.warn('[TableManager] MISMATCH detected — stale IDs still found after cleanup: ' +
              mismatch.join(', ') + '. Performing hard reset of runtime state.');
            localStorage.removeItem('tf_tables_state');
            console.log('[RUNTIME STATE SYNCED] tf_tables_state hard-reset — will rebuild from settings');
          }
        }
      } catch (_) {}

      console.log('[DYNAMIC TABLE SYSTEM ACTIVE]');
      console.log('[SETTINGS TABLES LOADED] ' + activeCount + ' active tables across ' +
        floorNames.length + ' floor(s): ' + floorNames.join(', '));

      return floorNames.length > 0 ? byFloor : null;

    } catch (err) {
      console.warn('[TableManager] _loadDynamicConfig failed — writing safe defaults:', err);
      // Last-resort: return in-memory defaults without touching storage
      const byFloor = {};
      DEFAULT_TABLES.forEach(function (t) {
        const floor = t.floor || 'Ground Floor';
        if (!byFloor[floor]) byFloor[floor] = [];
        byFloor[floor].push({ id: t.id, label: t.name || t.id, status: 'available', floor: floor });
      });
      console.log('[DEFAULT TABLES CREATED] In-memory fallback — ' + DEFAULT_TABLES.length + ' tables');
      return byFloor;
    }
  }

  // ── Core API ───────────────────────────────────────────────
  const TableManager = {

    STATUS,

    /** Subscribe to state events: 'tables:loaded' | 'tables:refreshed' */
    on(fn) { _listeners.push(fn); },
    off(fn) { _listeners = _listeners.filter(f => f !== fn); },

    /** Load tables (auto-detects backend; falls back to mock) */
    async load() {
      // ── First call: probe real backend ────────────────────────
      if (!_backendChecked) {
        _backendChecked = true;
        try {
          const token  = localStorage.getItem('tf_token') || '';
          const origin = (typeof tfApiBase === 'function') ? tfApiBase()
            : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
                ? 'http://localhost:3000' : window.location.origin);
          const probe = await fetch(origin + API_ENDPOINT, {
            headers: { 'Authorization': `Bearer ${token}` }
          });
          if (probe.ok) {
            _useMock = false;
            console.log('[TableManager] Real /api/tables backend detected ✅');
          } else {
            console.info('[TableManager] /api/tables returned', probe.status, '— using mock data');
          }
        } catch (_) {
          console.info('[TableManager] Backend unreachable — using mock data');
        }
      }

      if (_useMock) {
        // ── Dynamic table config — sole source of truth ──────────────────────
        // _loadDynamicConfig() reads tf_restaurant_settings.tables (managed by
        // the Settings → Tables UI). If the key is absent it self-bootstraps
        // DEFAULT_TABLES so the system never needs a migration layer.
        const dynamicConfig = _loadDynamicConfig();
        _tables = JSON.parse(JSON.stringify(dynamicConfig || {}));
        // Bug 1/3 Fix: re-apply in-memory overrides so cleared/updated tables
        // don't snap back to stale values on every 15 s auto-refresh.
        // NOTE: _statusOverrides was already pruned inside _loadDynamicConfig()
        // so only valid (settings-backed) overrides survive to this point.
        Object.entries(_statusOverrides).forEach(([id, override]) => {
          Object.values(_tables).forEach(arr => {
            const t = arr.find(x => x.id === id);
            if (t) Object.assign(t, override);
          });
        });

        // Step 2: Strict render source verification — log final live IDs
        const _liveIds = new Set();
        Object.values(_tables).forEach(function (arr) {
          arr.forEach(function (t) { if (t && t.id) _liveIds.add(t.id); });
        });
        console.log('[RENDER SOURCE = SETTINGS] In-memory table IDs after load: ' +
          Array.from(_liveIds).join(', '));

        _emit('tables:loaded', { tables: _tables });
        return _tables;
      }

      // ── Real backend path ──────────────────────────────────────
      try {
        const token  = localStorage.getItem('tf_token') || '';
        const origin = (typeof tfApiBase === 'function') ? tfApiBase()
          : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
              ? 'http://localhost:3000' : window.location.origin);
        const res = await fetch(origin + API_ENDPOINT, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        _tables = await res.json();
        _emit('tables:loaded', { tables: _tables });
        return _tables;
      } catch (err) {
        console.error('[TableManager] API load failed, using dynamic config:', err.message);
        _useMock = true;
        _backendChecked = false; // allow re-probe next time
        const dynamicFallback = _loadDynamicConfig();
        _tables = JSON.parse(JSON.stringify(dynamicFallback || {}));
        _emit('tables:loaded', { tables: _tables });
        return _tables;
      }
    },

    /** Get current tables (flat array or by floor), overlaying live session data */
    getTables(floor) {
      if (floor) return (_tables[floor] || []).map(t => this._enrich(t));
      const all = [];
      Object.values(_tables).forEach(arr => arr.forEach(t => all.push(this._enrich(t))));
      return all;
    },

    getFloors() { return Object.keys(_tables); },

    /**
     * Enrich a table with live-computed fields.
     * Phase 7C: overlays real TableSessionManager data when available so
     * table cards always reflect the live cart — even when using mock data.
     *
     * O4 FIX: If the in-memory record was explicitly set to 'available'
     * by setStatus() (i.e. after Clear Table), honour that and skip the
     * session overlay entirely. This prevents _enrich() from reading a
     * stale mock status back out of _tables[] after the session was removed
     * from localStorage but before the next full load() call.
     */
    _enrich(t) {
      // ── Phase 34 FIX: Session takes priority over in-memory/override status ──
      // Always check the live session FIRST. A session with an active status
      // (running, kot_sent, printed, paid, on_hold) must always win — even when
      // the API reload or a setStatus() override has marked the table 'available'
      // in memory. This prevents payment settlement from flipping a PAID table
      // back to AVAILABLE on the next 15-second auto-refresh cycle.

      // Pull live session from TableSessionManager if loaded
      let session = null;
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        session = global.TableSessionManager.get(t.id);
      }

      // FIX: Ignore ghost sessions whose status is 'available' — left behind when a
      // user opened the counter without adding any items.
      if (session && session.status === 'available') {
        session = null;
      }

      // If a live active session exists, ALWAYS return its status — ignore the
      // in-memory/override status entirely. This is the Phase 34 core fix:
      // a PAID session must show PAID, even if the backend reload returned 'available'.
      if (session && session.status !== 'available') {
        return {
          ...t,
          status:      session.status,
          // Phase 7E.6 FIX: prefer finalTotal (discount-aware) over amount (pre-order-discount)
          amount:      session.finalTotal || session.amount || 0,
          startedAt:   session.startedAt,
          elapsed:     _elapsed(session.startedAt),
          elapsedMins: _elapsedMins(session.startedAt),
          waiter:      session.waiter || t.waiter || '',
          covers:      session.covers || t.covers || 0,
          cartCount:   (session.cart || []).length,   // FIX 2: carry through for buildTableCard
          _liveSession: true,
        };
      }

      // ── Phase 53.1 FIX: NO LOCAL SESSION — authority depends on data source ──────
      //
      // MOCK MODE  (_useMock === true):
      //   No session means no local activity → table is available.
      //   Session state IS the sole source of truth in mock mode.
      //
      // REAL BACKEND MODE (_useMock === false):
      //   The server derives occupancy from MongoDB orders (GET /api/tables).
      //   The absence of a LOCAL session on this device is irrelevant — the order
      //   may have been placed from a different device.
      //   MongoDB-derived server status is the authority; preserve it as-is.
      //   Only fall back to 'available' when the server itself said 'available'.
      //
      // Exception: 'reserved' tables intentionally have no session in either mode.

      if (!_useMock) {
        // Real-backend path: trust the server-returned status unconditionally.
        // Local session absence must NOT override an occupied server status.
        return {
          ...t,
          // t.status already reflects what GET /api/tables returned from MongoDB.
          elapsed:     t.startedAt ? _elapsed(t.startedAt) : null,
          elapsedMins: t.startedAt ? _elapsedMins(t.startedAt) : 0,
          cartCount:   0,   // no local session → no local cart count
        };
      }

      // Mock-mode fallback below (local-session authority preserved for single-device):

      if (t.status === STATUS.RESERVED) {
        return {
          ...t,
          elapsed:     null,
          elapsedMins: 0,
          cartCount:   0,
        };
      }

      // Mock mode + no session → AVAILABLE
      return {
        ...t,
        status:      STATUS.AVAILABLE,
        amount:      0,
        startedAt:   null,
        elapsed:     null,
        elapsedMins: 0,
        cartCount:   0,
      };
    },

    /** Update a single table's status locally (optimistic) */
    setStatus(tableId, status, extra = {}) {
      // Bug 1/3 Fix: record the override so it survives mock reloads.
      _statusOverrides[tableId] = { status, ...extra };
      Object.values(_tables).forEach(arr => {
        const t = arr.find(x => x.id === tableId);
        if (t) Object.assign(t, { status, ...extra });
      });
      _emit('tables:updated', { tableId, status });
    },

    /**
     * Open the counter for a table.
     * Phase 7C: opens (or resumes) a TableSession, then navigates to
     * counter.html?table=T5
     * counter.js always checks TableSessionManager on load and restores automatically.
     */
    openTable(tableId) {
      const all = this.getTables();
      const tbl = all.find(t => t.id === tableId);
      if (!tbl) return;

      // Do NOT open/create a session here — that would flip the table to
      // RUNNING before any items are added. counter.js creates the session
      // lazily via saveCart() → open() only when the first item is added.

      // counter.js will auto-restore from TableSessionManager on load — no ?restore flag needed
      const url = `../counter/counter.html?table=${encodeURIComponent(tableId)}`;
      window.location.href = url;
    },

    /**
     * Phase 7E.3.1 — Transfer a table's session to an available table.
     * Delegates to TableSessionManager.transfer(), then updates in-memory
     * state for both tables so the UI reflects the change immediately
     * without waiting for the next load() cycle.
     *
     * @param {string} sourceTableId
     * @param {string} targetTableId
     * @param {Object} [opts]  { by: staffName }
     * @returns {{ ok:boolean, session?:Object, error?:string }}
     */
    transferTable(sourceTableId, targetTableId, opts) {
      // ── Delegate session migration to TableSessionManager ──────────────────
      if (!global.TableSessionManager || typeof global.TableSessionManager.transfer !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.transfer(sourceTableId, targetTableId, opts);
      if (!result.ok) return result;

      const session = result.session;

      // ── Update in-memory TableManager state immediately ───────────────────
      // Source → available
      this.setStatus(sourceTableId, STATUS.AVAILABLE, {
        amount: 0, startedAt: null, waiter: '', covers: 0,
      });

      // Target → inherit session state
      this.setStatus(targetTableId, session.status, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : (session.meta && session.meta.covers) || session.covers || 0,
      });

      _emit('tables:transferred', {
        fromTableId : sourceTableId,
        toTableId   : targetTableId,
        sessionId   : session.sessionId,
      });

      return result;
    },

    /**
     * Phase 7E.3.2 — Merge one or more table sessions into a primary table.
     * Delegates to TableSessionManager.merge(), then updates in-memory state
     * for all affected tables so the UI reflects the change immediately.
     *
     * @param {string}   primaryTableId
     * @param {string[]} secondaryTableIds
     * @param {Object}   [opts]  { by: staffName }
     * @returns {{ ok:boolean, session?:Object, mergedIds?:string[], error?:string }}
     */
    mergeTable(primaryTableId, secondaryTableIds, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.merge !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.merge(primaryTableId, secondaryTableIds, opts);
      if (!result.ok) return result;

      const session = result.session;

      // ── Update in-memory state for all affected tables ─────────────────────
      // Secondaries → available
      (result.mergedIds || secondaryTableIds).forEach(secId => {
        this.setStatus(secId, STATUS.AVAILABLE, {
          amount: 0, startedAt: null, waiter: '', covers: 0,
        });
      });

      // Primary → enriched merged state
      this.setStatus(primaryTableId, session.status, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : session.covers || (session.meta && session.meta.covers) || 0,
      });

      _emit('tables:merged', {
        primaryTableId,
        mergedTableIds : result.mergedIds || secondaryTableIds,
        sessionId      : session.sessionId,
        amount         : session.amount,
      });

      return result;
    },

    /**
     * Phase 7E.3.3.3 — Split a table session to an available target table.
     * Delegates to TableSessionManager.split(), then updates in-memory state
     * for both tables so the UI reflects the change immediately.
     *
     * @param {string} sourceTableId
     * @param {string} targetTableId
     * @param {Array}  splitItems   — [{ key, qty }, …]
     * @param {Object} [opts]       — { by: staffName }
     * @returns {{ ok:boolean, sourceSession?:Object, targetSession?:Object, error?:string }}
     */
    splitTable(sourceTableId, targetTableId, splitItems, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.split !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.split(sourceTableId, targetTableId, splitItems, opts);
      if (!result.ok) return result;

      const { sourceSession, targetSession } = result;

      // ── Update in-memory state for source (reduced cart) ──────────────────
      this.setStatus(sourceTableId, sourceSession.status, {
        amount    : sourceSession.amount    || 0,
        startedAt : sourceSession.startedAt || null,
        waiter    : (sourceSession.meta && sourceSession.meta.waiter && sourceSession.meta.waiter.name)
                    || sourceSession.waiter || '',
        covers    : (sourceSession.meta && sourceSession.meta.covers) || sourceSession.covers || 0,
      });

      // ── Update in-memory state for target (new running session) ───────────
      this.setStatus(targetTableId, STATUS.RUNNING, {
        amount    : targetSession.amount    || 0,
        startedAt : targetSession.startedAt || null,
        waiter    : targetSession.waiter || '',
        covers    : 0,
      });

      _emit('tables:split', {
        sourceTableId,
        targetTableId,
        splitItems,
        sourceAmount : sourceSession.amount,
        targetAmount : targetSession.amount,
      });

      return result;
    },

    /**
     * Phase 7E.4 — Place a table's order on hold.
     * Delegates to TableSessionManager.holdOrder(), then updates in-memory
     * state so the UI reflects ON_HOLD immediately without a load() cycle.
     *
     * @param {string} tableId
     * @param {Object} [opts]  { reason: string, by: string }
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    holdTable(tableId, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.holdOrder !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.holdOrder(tableId, opts);
      if (!result.ok) return result;

      const session = result.session;

      // Optimistic in-memory update
      this.setStatus(tableId, STATUS.ON_HOLD, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : (session.meta && session.meta.covers) || session.covers || 0,
      });

      _emit('tables:held', {
        tableId   : tableId,
        sessionId : session.sessionId,
        reason    : (opts && opts.reason) || '',
      });

      return result;
    },

    /**
     * Phase 7E.4 — Resume a held order.
     * Delegates to TableSessionManager.resumeOrder(), then updates in-memory
     * state so the UI reflects the restored status immediately.
     *
     * @param {string} tableId
     * @param {Object} [opts]  { by: string }
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    resumeTable(tableId, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.resumeOrder !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.resumeOrder(tableId, opts);
      if (!result.ok) return result;

      const session = result.session;

      // Optimistic in-memory update — restore to the pre-hold status
      this.setStatus(tableId, session.status, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : (session.meta && session.meta.covers) || session.covers || 0,
      });

      _emit('tables:resumed', {
        tableId     : tableId,
        sessionId   : session.sessionId,
        restoredTo  : session.status,
        resumeCount : session.resumeCount,
      });

      return result;
    },

    /** Start auto-refresh */
    startRefresh(callback) {
      this.stopRefresh();
      _refreshTimer = setInterval(async () => {
        await this.load();
        _emit('tables:refreshed', { tables: _tables });
        if (callback) callback(_tables);
      }, REFRESH_INTERVAL_MS);
    },

    stopRefresh() {
      if (_refreshTimer) { clearInterval(_refreshTimer); _refreshTimer = null; }
    },

    /** Persist state to localStorage (for crash recovery) */
    persist() {
      try { localStorage.setItem(_stateKey(), JSON.stringify(_tables)); } catch(e){}
    },

    restore() {
      try {
        const raw = localStorage.getItem(_stateKey());
        if (!raw) return;
        const cached = JSON.parse(raw);

        // ── Step 1/5: Strip stale IDs before restoring ─────────────────────────
        // Prevents deleted tables (T5/T6/T7/T8 etc.) from being resurrected via
        // a crash-recovery restore. Build valid ID set from current settings.
        let validIds = null;
        try {
          const sRaw = localStorage.getItem(_rsKey());
          if (sRaw) {
            const sObj = JSON.parse(sRaw);
            if (Array.isArray(sObj.tables) && sObj.tables.length > 0) {
              validIds = new Set(
                sObj.tables
                  .filter(function (t) { return t && t.id && t.active !== false; })
                  .map(function (t) { return t.id; })
              );
            }
          }
        } catch (_) {}

        if (validIds) {
          Object.keys(cached).forEach(function (floor) {
            const arr = cached[floor];
            if (!Array.isArray(arr)) { delete cached[floor]; return; }
            cached[floor] = arr.filter(function (t) {
              if (!t || !t.id) return false;
              if (!validIds.has(t.id)) {
                console.log('[STALE TABLE REMOVED] restore() skipping ' + t.id +
                  ' — not in current settings');
                return false;
              }
              return true;
            });
            if (cached[floor].length === 0) delete cached[floor];
          });
          console.log('[RUNTIME STATE SYNCED] restore() applied with stale-table filter');
        }

        _tables = cached;
      } catch(e){}
    },

    /** Stats helpers */
    stats() {
      const all = this.getTables();
      return {
        total:     all.length,
        available: all.filter(t => t.status === STATUS.AVAILABLE).length,
        running:   all.filter(t => t.status === STATUS.RUNNING).length,
        kot_sent:  all.filter(t => t.status === STATUS.KOT_SENT).length,
        printed:   all.filter(t => t.status === STATUS.PRINTED).length,
        paid:      all.filter(t => t.status === STATUS.PAID).length,
        pending:   all.filter(t => t.status === STATUS.PENDING).length,
        reserved:  all.filter(t => t.status === STATUS.RESERVED).length,
        on_hold:   all.filter(t => t.status === STATUS.ON_HOLD).length,   // Phase 7E.4
        revenue:   all.reduce((s, t) => s + (t.amount || 0), 0),
      };
    },
  };

  // ── Export ─────────────────────────────────────────────────
  global.TableManager = TableManager;

})(window);