// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/printer-config.js
//  TableFlow Native POS Printing — Phase 6: Printer Settings Authority
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Centralized printer configuration authority.
//  Single source of truth for printer role assignments (bill/kot/receipt/counter).
//  Loads from and saves to MongoDB via /api/settings.
//
//  RESPONSIBILITIES
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Load config from /api/settings (MongoDB authority)
//  ✅ Save config to /api/settings (MongoDB authority)
//  ✅ Validate config (printer must exist in discovered list, or empty)
//  ✅ Resolve printer by role (getBillPrinter, getKOTPrinter, etc.)
//  ✅ In-memory cache for fast synchronous reads
//  ✅ Never crashes UI — all errors caught and logged
//
//  AUTHORITY HIERARCHY
//  ─────────────────────────────────────────────────────────────────────────
//  MongoDB (via /api/settings)
//    ↓  loaded by loadFromAPI()
//  In-memory _config (this module)
//    ↓  read by getBillPrinter() / getKOTPrinter() / etc.
//  PrintService (Phase 7+)
//    ↓  passes printerName to window.printerAPI
//  PrinterEngine
//
//  DOES NOT:
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ Print bills or KOTs
//  ✘ Manage the print queue
//  ✘ Dispatch print jobs
//  ✘ Use localStorage as primary authority
//  ✘ Modify print-helpers.js, ThermalPrintRuntime, or billing logic
//
//  PHASE 7 READINESS
//  ─────────────────────────────────────────────────────────────────────────
//  PrintService.printBill()  → PrinterConfig.getBillPrinter()
//  PrintService.printKOT()   → PrinterConfig.getKOTPrinter()
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.PrinterConfig && global.PrinterConfig._phase === '15') {
    console.log('[PrinterConfig] Already loaded (Phase 15) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIGURATION STRUCTURE
  //
  //  printerConfig shape (mirrors MongoDB SettingsSchema.printerConfig):
  //  {
  //    billPrinter:         string,  // OS printer name assigned to bill role
  //    billWidthProfile:    string,  // WidthProfiles id for bill printer (Phase 15)
  //    kotPrinter:          string,  // OS printer name assigned to KOT role
  //    kotWidthProfile:     string,  // WidthProfiles id for KOT printer (Phase 15)
  //    receiptPrinter:      string,  // OS printer name assigned to receipt role
  //    receiptWidthProfile: string,  // WidthProfiles id for receipt printer (Phase 15)
  //    counterPrinter:      string,  // OS printer name assigned to counter role
  //    counterWidthProfile: string,  // WidthProfiles id for counter printer (Phase 15)
  //    routingRules:        []       // Reserved for future conditional routing
  //  }
  //
  //  Empty string '' means "unassigned" — not an error.
  //  Empty width profile '' means "use WidthProfiles.getDefault()" — not an error.
  // ══════════════════════════════════════════════════════════════════════════

  // ── Width profile default helper ─────────────────────────────────────────
  // Returns the id of the default width profile ('w80') without crashing if
  // WidthProfiles is not yet loaded. Used only in _defaults initialisation.
  function _defaultWidthId() {
    try {
      if (global.WidthProfiles && typeof global.WidthProfiles.getDefault === 'function') {
        var def = global.WidthProfiles.getDefault();
        return (def && def.id) ? def.id : 'w80';
      }
    } catch (e) { /* non-fatal */ }
    return 'w80';
  }

  var _defaults = {
    billPrinter:         '',
    billWidthProfile:    '',  // '' → resolved to WidthProfiles.getDefault() at runtime
    kotPrinter:          '',
    kotWidthProfile:     '',
    receiptPrinter:      '',
    receiptWidthProfile: '',
    counterPrinter:      '',
    counterWidthProfile: '',
    routingRules:        [],
  };

  // In-memory cache — populated by loadFromAPI()
  var _config  = JSON.parse(JSON.stringify(_defaults));
  var _loaded  = false;   // true after first successful API load
  var _loading = false;   // guard against concurrent loads

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _origin() {
    return (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    ) ? 'http://localhost:3000' : window.location.origin;
  }

  function _token() {
    try { return localStorage.getItem('tf_token') || ''; } catch(e) { return ''; }
  }

  function _merge(remote) {
    return {
      billPrinter:         typeof remote.billPrinter         === 'string' ? remote.billPrinter         : '',
      billWidthProfile:    typeof remote.billWidthProfile    === 'string' ? remote.billWidthProfile    : '',
      kotPrinter:          typeof remote.kotPrinter          === 'string' ? remote.kotPrinter          : '',
      kotWidthProfile:     typeof remote.kotWidthProfile     === 'string' ? remote.kotWidthProfile     : '',
      receiptPrinter:      typeof remote.receiptPrinter      === 'string' ? remote.receiptPrinter      : '',
      receiptWidthProfile: typeof remote.receiptWidthProfile === 'string' ? remote.receiptWidthProfile : '',
      counterPrinter:      typeof remote.counterPrinter      === 'string' ? remote.counterPrinter      : '',
      counterWidthProfile: typeof remote.counterWidthProfile === 'string' ? remote.counterWidthProfile : '',
      routingRules:        Array.isArray(remote.routingRules) ? remote.routingRules : [],
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOAD FROM API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * loadFromAPI()
   *
   * Fetches printerConfig from MongoDB via GET /api/settings.
   * Updates the in-memory cache on success.
   * Silently falls back to existing cache on failure — never crashes.
   *
   * Phase 7+: PrintService will call this on startup before dispatching jobs.
   *
   * @returns {Promise<object>}  — resolved with the loaded config
   */
  function loadFromAPI() {
    if (_loading) {
      console.log('[PrinterConfig] loadFromAPI() — already in progress, skipping.');
      return Promise.resolve(getAll());
    }

    const token = _token();
    if (!token) {
      console.warn('[PrinterConfig] loadFromAPI() — no auth token. Using in-memory cache.');
      return Promise.resolve(getAll());
    }

    _loading = true;

    return fetch(_origin() + '/api/settings', {
      headers: { 'Authorization': 'Bearer ' + token },
    })
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(data) {
      if (data && data.printerConfig) {
        _config = _merge(data.printerConfig);
        _loaded = true;
        console.log('[PrinterConfig] ✅ loadFromAPI() — config loaded from MongoDB:',
          'bill:', _config.billPrinter    || '(none)', '/', _config.billWidthProfile    || 'default',
          'kot:',  _config.kotPrinter     || '(none)', '/', _config.kotWidthProfile     || 'default',
          'rcpt:', _config.receiptPrinter || '(none)', '/', _config.receiptWidthProfile || 'default',
          'ctr:',  _config.counterPrinter || '(none)', '/', _config.counterWidthProfile || 'default');

        // ── THERMAL PRINTER FIX (Phase 26A.3) ──────────────────────────────
        // Sync MongoDB values back into the window-level globals that
        // print-helpers.js, counter.js, and PrintService all read.
        // This closes the race condition where PrinterConfig loads AFTER
        // loadSettings() has already run — the globals would otherwise
        // keep stale empty-string values.
        if (_config.billPrinter)    { window.BILL_PRINTER    = _config.billPrinter;    }
        if (_config.kotPrinter)     { window.KITCHEN_PRINTER = _config.kotPrinter;     }
        console.log('[THERMAL PRINTER FIX] PrinterConfig hydrated globals:',
          'BILL_PRINTER =', JSON.stringify(window.BILL_PRINTER || ''),
          '| KITCHEN_PRINTER =', JSON.stringify(window.KITCHEN_PRINTER || ''));
        // ── END THERMAL PRINTER FIX ─────────────────────────────────────────
      } else {
        console.log('[PrinterConfig] loadFromAPI() — no printerConfig in response; using defaults.');
      }
      return getAll();
    })
    .catch(function(err) {
      console.warn('[PrinterConfig] loadFromAPI() error (non-fatal):', err && err.message);
      return getAll();
    })
    .finally(function() {
      _loading = false;
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SAVE TO API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * saveToAPI(updates)
   *
   * Persists a printerConfig update to MongoDB via POST /api/settings.
   * Merges updates into the in-memory cache optimistically before the call.
   * Rolls back on API failure.
   *
   * @param {object} updates  — partial printerConfig fields to update
   * @returns {Promise<{ success: boolean, message: string }>}
   */
  function saveToAPI(updates) {
    if (!updates || typeof updates !== 'object') {
      return Promise.resolve({ success: false, message: 'No updates provided.' });
    }

    const token = _token();
    if (!token) {
      return Promise.resolve({ success: false, message: 'Not authenticated. Cannot save.' });
    }

    // Validate: each field must be a string (empty is fine)
    var validation = _validate(updates);
    if (!validation.valid) {
      return Promise.resolve({ success: false, message: validation.message });
    }

    // Optimistic update
    var rollback = JSON.parse(JSON.stringify(_config));
    _config = _merge(Object.assign({}, _config, updates));

    var payload = { printerConfig: getAll() };

    return fetch(_origin() + '/api/settings', {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify(payload),
    })
    .then(function(r) {
      if (!r.ok) return r.json().then(function(d) { throw new Error(d.message || 'HTTP ' + r.status); });
      return r.json();
    })
    .then(function(data) {
      console.log('[PrinterConfig] ✅ saveToAPI() — printer config saved to MongoDB.');
      return { success: true, message: data.message || 'Printer config saved.' };
    })
    .catch(function(err) {
      // Roll back optimistic update
      _config = rollback;
      var msg = (err && err.message) || 'Failed to save printer config.';
      console.error('[PrinterConfig] saveToAPI() error:', msg);
      return { success: false, message: msg };
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _validate(updates)
   *
   * Validates a printerConfig update object.
   * Rules:
   *  - Each known field must be a string if present (empty string is valid)
   *  - routingRules must be an array if present
   *  - Unknown fields are ignored (not an error)
   *  - No printer existence check here — PrinterDiscovery handles that
   *
   * @param {object} updates
   * @returns {{ valid: boolean, message: string }}
   */
  function _validate(updates) {
    var stringFields = [
      'billPrinter',    'billWidthProfile',
      'kotPrinter',     'kotWidthProfile',
      'receiptPrinter', 'receiptWidthProfile',
      'counterPrinter', 'counterWidthProfile',
    ];
    for (var i = 0; i < stringFields.length; i++) {
      var k = stringFields[i];
      if (updates[k] !== undefined && typeof updates[k] !== 'string') {
        return { valid: false, message: k + ' must be a string.' };
      }
    }
    if (updates.routingRules !== undefined && !Array.isArray(updates.routingRules)) {
      return { valid: false, message: 'routingRules must be an array.' };
    }
    return { valid: true, message: '' };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ROLE RESOLUTION  (Phase 7 readiness)
  //  These methods are the primary API for PrintService in Phase 7+.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * getBillPrinter()
   * Returns the OS printer name assigned to the bill role.
   * Returns '' if unassigned.
   * Phase 7+: PrintService.printBill() calls this to resolve the target printer.
   * @returns {string}
   */
  function getBillPrinter()    { return _config.billPrinter    || ''; }

  /**
   * getKOTPrinter()
   * Returns the OS printer name assigned to the KOT role.
   * Returns '' if unassigned.
   * Phase 7+: PrintService.printKOT() calls this to resolve the target printer.
   * @returns {string}
   */
  function getKOTPrinter()     { return _config.kotPrinter     || ''; }

  /**
   * getReceiptPrinter()
   * @returns {string}
   */
  function getReceiptPrinter() { return _config.receiptPrinter || ''; }

  /**
   * getCounterPrinter()
   * @returns {string}
   */
  function getCounterPrinter() { return _config.counterPrinter || ''; }

  // ── Phase 15: Width profile resolution ────────────────────────────────────
  // Each getter returns the configured width profile id for the role.
  // If empty (not configured), falls back to WidthProfiles.getDefault().id.
  // If WidthProfiles is not loaded, falls back to the hardcoded literal 'w80'.

  function _resolveWidth(storedId) {
    if (storedId) return storedId;
    try {
      if (global.WidthProfiles && typeof global.WidthProfiles.getDefault === 'function') {
        var def = global.WidthProfiles.getDefault();
        return (def && def.id) ? def.id : 'w80';
      }
    } catch (e) { /* non-fatal */ }
    return 'w80';
  }

  /**
   * getBillWidthProfile()
   * Returns the resolved width profile id for the bill printer.
   * Falls back to WidthProfiles.getDefault() if not configured.
   * @returns {string}
   */
  function getBillWidthProfile()    { return _resolveWidth(_config.billWidthProfile);    }

  /**
   * getKOTWidthProfile()
   * Returns the resolved width profile id for the KOT printer.
   * @returns {string}
   */
  function getKOTWidthProfile()     { return _resolveWidth(_config.kotWidthProfile);     }

  /**
   * getReceiptWidthProfile()
   * Returns the resolved width profile id for the receipt printer.
   * @returns {string}
   */
  function getReceiptWidthProfile() { return _resolveWidth(_config.receiptWidthProfile); }

  /**
   * getCounterWidthProfile()
   * Returns the resolved width profile id for the counter printer.
   * @returns {string}
   */
  function getCounterWidthProfile() { return _resolveWidth(_config.counterWidthProfile); }

  /**
   * getPrinterForRole(role)
   * Generic role resolver. Returns '' for unknown roles.
   * @param {string} role  — 'bill' | 'kot' | 'receipt' | 'counter'
   * @returns {string}
   */
  function getPrinterForRole(role) {
    switch (role) {
      case 'bill':    return getBillPrinter();
      case 'kot':     return getKOTPrinter();
      case 'receipt': return getReceiptPrinter();
      case 'counter': return getCounterPrinter();
      default:
        console.warn('[PrinterConfig] getPrinterForRole() — unknown role:', role);
        return '';
    }
  }

  /**
   * getWidthProfileForRole(role)
   * Returns the resolved width profile id for the given role.
   * Falls back to WidthProfiles.getDefault() if not configured.
   * @param {string} role  — 'bill' | 'kot' | 'receipt' | 'counter'
   * @returns {string}
   */
  function getWidthProfileForRole(role) {
    switch (role) {
      case 'bill':    return getBillWidthProfile();
      case 'kot':     return getKOTWidthProfile();
      case 'receipt': return getReceiptWidthProfile();
      case 'counter': return getCounterWidthProfile();
      default:
        console.warn('[PrinterConfig] getWidthProfileForRole() — unknown role:', role);
        return _resolveWidth('');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIG ACCESS
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * getAll()
   * Returns a deep copy of the current in-memory config.
   * @returns {object}
   */
  function getAll() {
    return JSON.parse(JSON.stringify(_config));
  }

  /**
   * isLoaded()
   * Returns true if the config has been successfully loaded from MongoDB at least once.
   * @returns {boolean}
   */
  function isLoaded() {
    return _loaded;
  }

  /**
   * reset()
   * Resets the in-memory config to defaults.
   * Does NOT persist to MongoDB — call saveToAPI(_defaults) explicitly if needed.
   */
  function reset() {
    _config = JSON.parse(JSON.stringify(_defaults));
    _loaded = false;
    console.log('[PrinterConfig] reset() — in-memory config reset to defaults.');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    return {
      phase:   '15',
      module:  'printer-config',
      loaded:  _loaded,
      loading: _loading,
      config:  getAll(),
      assigned: {
        bill:    !!_config.billPrinter,
        kot:     !!_config.kotPrinter,
        receipt: !!_config.receiptPrinter,
        counter: !!_config.counterPrinter,
      },
      widthProfiles: {
        bill:    getBillWidthProfile(),
        kot:     getKOTWidthProfile(),
        receipt: getReceiptWidthProfile(),
        counter: getCounterWidthProfile(),
      },
      note: _loaded
        ? 'Config loaded from MongoDB.'
        : 'Config not yet loaded from MongoDB — using defaults.',
    };
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.PrinterConfig = {
    _phase:   '15',
    _module:  'printer-config',

    // Authority: load / save
    loadFromAPI:  loadFromAPI,
    saveToAPI:    saveToAPI,

    // Role resolution (Phase 7 readiness)
    getBillPrinter:    getBillPrinter,
    getKOTPrinter:     getKOTPrinter,
    getReceiptPrinter: getReceiptPrinter,
    getCounterPrinter: getCounterPrinter,
    getPrinterForRole: getPrinterForRole,

    // Width profile resolution (Phase 15)
    getBillWidthProfile:    getBillWidthProfile,
    getKOTWidthProfile:     getKOTWidthProfile,
    getReceiptWidthProfile: getReceiptWidthProfile,
    getCounterWidthProfile: getCounterWidthProfile,
    getWidthProfileForRole: getWidthProfileForRole,

    // Config access
    getAll:   getAll,
    isLoaded: isLoaded,
    reset:    reset,

    // Diagnostics
    status: status,
  };

  console.log('[PrinterConfig] ✅ Phase 15 loaded — Width Profile integration active. Call loadFromAPI() to hydrate from MongoDB.');

}(window));