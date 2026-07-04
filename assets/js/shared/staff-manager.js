/**
 * staff-manager.js — Centralized Staff Data Provider
 * NextGenAutomations POS — Phase 7E.1.1
 *
 * ARCHITECTURE:
 *   This is the SINGLE SOURCE OF TRUTH for all staff data.
 *   No other file should hardcode staff names or maintain its own staff arrays.
 *
 * FUTURE INTEGRATION:
 *   When Settings → Staff Management is built, replace the _loadFromSettings()
 *   method body to read from the settings API/localStorage instead of the
 *   default seed data. All consumers (counter, table view, reports) will
 *   automatically pick up the real data without any changes.
 *
 * CONSUMER INTERFACE (stable — do not change method signatures):
 *   StaffManager.getActiveWaiters()     → [{id, name, role, active}]
 *   StaffManager.getAll()               → all staff regardless of role/status
 *   StaffManager.getById(id)            → single staff object or null
 *   StaffManager.isReady()              → boolean
 *   StaffManager.onReady(fn)            → call fn when data is available
 *   StaffManager.reload()               → force reload from settings store
 */

'use strict';

(function (global) {

  /* ── Storage key ───────────────────────────────────────────────────────── */
  var STORAGE_KEY = 'tf_staff_list';

  /* ── Role constants ────────────────────────────────────────────────────── */
  var ROLES = {
    WAITER   : 'waiter',
    CAPTAIN  : 'captain',
    CASHIER  : 'cashier',
    MANAGER  : 'manager',
  };

  /* ── Internal state ────────────────────────────────────────────────────── */
  var _staff    = [];       // full staff list
  var _ready    = false;    // true once first load completes
  var _callbacks = [];      // queued onReady callbacks

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PRIVATE: Load from Settings store (or seed defaults)                   */
  /* ──────────────────────────────────────────────────────────────────────── */

  /**
   * _loadFromSettings()
   *
   * Primary data source for Phase 7E.1.1.
   *
   * UPGRADE PATH:
   *   When Settings → Staff Management ships, this function will call the
   *   settings API (e.g. GET /api/staff?active=true) and return real data.
   *   Until then it reads from localStorage['tf_staff_list'] which the
   *   Settings UI will write to.
   *
   *   If no settings data exists yet, we return an EMPTY array (not hardcoded
   *   names) so the UI shows a "No staff configured" empty state instead of
   *   fake data in production.
   *
   *   DURING DEVELOPMENT / DEMO: populate via the browser console:
   *     StaffManager.seedDemo()
   */
  function _loadFromSettings() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch (e) {
      console.warn('[StaffManager] Failed to parse localStorage staff list:', e);
    }
    // No settings data yet — return empty. Staff must be configured via
    // Settings → Staff Management (or StaffManager.seedDemo() in dev).
    return [];
  }

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PRIVATE: Normalise a staff record                                       */
  /* ──────────────────────────────────────────────────────────────────────── */

  function _normalise(record) {
    return {
      id     : String(record.id   || record.staffId || ''),
      name   : String(record.name || ''),
      role   : String(record.role || ROLES.WAITER).toLowerCase(),
      active : record.active !== false, // default true
      phone  : record.phone  || '',
      avatar : record.avatar || '',     // future: profile image URL
    };
  }

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PRIVATE: Resolve ready state and flush callbacks                        */
  /* ──────────────────────────────────────────────────────────────────────── */

  function _markReady() {
    _ready = true;
    _callbacks.forEach(function (fn) {
      try { fn(_staff); } catch (e) {}
    });
    _callbacks = [];
  }

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PUBLIC API                                                               */
  /* ──────────────────────────────────────────────────────────────────────── */

  var StaffManager = {

    ROLES: ROLES,

    /**
     * reload()
     * Re-reads staff from the settings store.
     * Call this after the Settings → Staff Management page saves new data.
     */
    reload: function () {
      var raw = _loadFromSettings();
      _staff  = raw.map(_normalise);
      _markReady();
      console.log('[StaffManager] Loaded', _staff.length, 'staff records.');
      return _staff;
    },

    /**
     * isReady()
     * Returns true once the first load has completed.
     */
    isReady: function () { return _ready; },

    /**
     * onReady(fn)
     * Calls fn immediately if already ready, otherwise queues it.
     */
    onReady: function (fn) {
      if (_ready) { try { fn(_staff); } catch (e) {} }
      else         { _callbacks.push(fn); }
    },

    /**
     * getAll()
     * Returns every staff record regardless of role or active status.
     */
    getAll: function () { return _staff.slice(); },

    /**
     * getActiveWaiters()
     * Returns staff who are active AND have a waiter-compatible role.
     * Waiter-compatible = waiter | captain (captains can take tables too).
     *
     * This is the primary method used by the counter waiter selector.
     */
    getActiveWaiters: function () {
      return _staff.filter(function (s) {
        return s.active && (s.role === ROLES.WAITER || s.role === ROLES.CAPTAIN);
      });
    },

    /**
     * getById(id)
     * Looks up a single staff member by id. Returns null if not found.
     */
    getById: function (id) {
      return _staff.find(function (s) { return s.id === String(id); }) || null;
    },

    /* ── Settings Integration Helpers ─────────────────────────────────── */

    /**
     * save(staffArray)
     * Writes a full staff list to the settings store.
     * Called by Settings → Staff Management when saving.
     */
    save: function (staffArray) {
      try {
        var normalised = staffArray.map(_normalise);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(normalised));
        _staff = normalised;
        console.log('[StaffManager] Saved', _staff.length, 'staff records to settings store.');
        // Broadcast so any open counter/table tab picks up the update
        try {
          if (typeof eventBus !== 'undefined' && eventBus.emit) {
            eventBus.emit('STAFF_UPDATED', { count: _staff.length });
          }
        } catch (e) {}
        return true;
      } catch (e) {
        console.error('[StaffManager] save() failed:', e);
        return false;
      }
    },

    /**
     * seedDemo()
     * DEVELOPMENT / DEMO USE ONLY.
     * Populates the settings store with example staff so the waiter
     * selector is usable before Settings → Staff Management is built.
     *
     * Usage from browser console:
     *   StaffManager.seedDemo()
     *
     * To clear and start fresh:
     *   StaffManager.clear()
     */
    seedDemo: function () {
      console.warn('[StaffManager] seedDemo() called — FOR DEVELOPMENT USE ONLY.');
      var demo = [
        { id: 'w1', name: 'Waiter 1', role: 'waiter',  active: true },
        { id: 'w2', name: 'Waiter 2', role: 'waiter',  active: true },
        { id: 'w3', name: 'Waiter 3', role: 'waiter',  active: true },
        { id: 'c1', name: 'Captain 1', role: 'captain', active: true },
      ];
      this.save(demo);
      this.reload();
      console.log('[StaffManager] Demo data seeded. Call StaffManager.getActiveWaiters() to verify.');
    },

    /**
     * clear()
     * Removes all staff data from the settings store.
     * Useful during development / testing.
     */
    clear: function () {
      localStorage.removeItem(STORAGE_KEY);
      _staff = [];
      _ready = true;
      console.log('[StaffManager] Staff list cleared.');
    },

  };

  /* ── Auto-init on script load ─────────────────────────────────────────── */
  StaffManager.reload();

  /* ── Listen for cross-tab settings updates ────────────────────────────── */
  window.addEventListener('storage', function (e) {
    if (e.key === STORAGE_KEY) {
      console.log('[StaffManager] Settings store updated from another tab — reloading.');
      StaffManager.reload();
    }
  });

  /* ── Expose globally ──────────────────────────────────────────────────── */
  global.StaffManager = StaffManager;

})(window);
