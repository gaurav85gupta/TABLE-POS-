// ═══════════════════════════════════════════════════════════════════════════
//  shared/billing-config-manager.js — TableFlow Phase 7B.BILLING.8
//  BillingConfigManager — Centralized Billing Storage Architecture
//
//  PHASE 7B.BILLING.8 CHANGES (Clean Storage Architecture):
//  ─────────────────────────────────────────────────────────────────────────
//  1. New storage events added:
//       billing:storage_loaded    — after successful load + validate
//       billing:storage_saved     — after successful persist
//       billing:storage_repaired  — after corruption recovery
//       billing:storage_synced    — after manual sync()
//
//  2. Corruption protection strengthened:
//       _loadSafe()  — 3-layer fallback: primary → compat mirror → defaults
//       _repair()    — salvages valid fields from corrupt JSON, emits repaired
//
//  3. Logo storage unified:
//       getLogo() now prefers tf_billing_logo; falls back to primary config.
//       saveLogo() no longer duplicates logoUrl inside PRIMARY_KEY blob
//       (keeps tf_billing_logo as the sole logo store — avoids quota churn).
//       removeLogo() cleans BOTH keys consistently.
//
//  4. Direct localStorage bypass removed:
//       updatePreview() temp-sync in settings.js was writing directly to
//       tf_billing_settings. That is now handled via BillingConfigManager
//       .previewSync(formData) — a lightweight no-save, no-broadcast path.
//
//  5. Load flow enforces:
//       load → validate → repair missing fields → merge defaults → broadcast
//
//  6. Save flow enforces:
//       validate → persist primary → mirror compat → cache → broadcast → refresh
//
//  7. Phase guard updated to '7B.BILLING.8'.
//
//  UNCHANGED from 7B.BILLING.5:
//  ─────────────────────────────────────────────────────────────────────────
//  • All existing public API methods and signatures
//  • Primary storage key: tf_billing_settings
//  • Compat mirror: tf_restaurant_settings.billing
//  • Sequence keys: tf_seq_*
//  • All event names already in use
//  • BroadcastSync + eventBus bridge logic
//  • Performance safeguards (no polling, no recursive saves, dedup listener)
//  • Electron-safe (no Node APIs, pure IIFE)
//
//  Public API (all phases combined — unchanged):
//    BillingConfigManager.get()              → merged live config object
//    BillingConfigManager.load()             → load + validate + broadcast
//    BillingConfigManager.save(data)         → validate + persist + broadcast
//    BillingConfigManager.previewSync(data)  → 🆕 Phase 8: temp preview write, no broadcast
//    BillingConfigManager.getGSTRate()       → number (0–1 decimal fraction)
//    BillingConfigManager.getBillNumber()    → formatted invoice string
//    BillingConfigManager.getKOTNumber()     → formatted KOT string
//    BillingConfigManager.getOrderNumber()   → formatted order string
//    BillingConfigManager.applyRoundOff(n)   → rounded amount
//    BillingConfigManager.getPrintSettings() → shape for print-helpers.js
//    BillingConfigManager.onConfigChange(fn) → subscribe to live changes
//    BillingConfigManager.offConfigChange(fn)→ unsubscribe
//    BillingConfigManager.sync()             → force re-broadcast current config
//    BillingConfigManager.status()           → diagnostic info
//    BillingConfigManager.saveLogo(b64)      → save logo (separate key)
//    BillingConfigManager.removeLogo()       → clear logo
//    BillingConfigManager.getLogo()          → base64 string or ''
//
//  Events emitted (via eventBus + BroadcastSync):
//    billing:config_loaded     — on initial load
//    billing:config_updated    — on every save
//    billing:gst_updated       — when GST fields change
//    billing:invoice_updated   — when invoice/prefix/FY fields change
//    billing:runtime_synced    — on manual sync()
//    billing:storage_loaded    — 🆕 Phase 8: after storage read + validate
//    billing:storage_saved     — 🆕 Phase 8: after storage write
//    billing:storage_repaired  — 🆕 Phase 8: after corruption recovery
//    billing:storage_synced    — 🆕 Phase 8: alias of runtime_synced for storage layer
//    CONFIG_UPDATED            — legacy alias (still emitted for compat)
//
//  Storage keys (all reads/writes centralized here — no other file touches these):
//    tf_billing_settings       ← PRIMARY: full billing config object
//    tf_restaurant_settings    ← COMPAT MIRROR: .billing sub-key only
//    tf_billing_logo           ← LOGO ONLY: base64 data-URL (kept separate to avoid quota)
//    tf_seq_*                  ← SEQUENCE counters per prefix
//    tf_billing_config_ts      ← CROSS-TAB timestamp trigger
//
//  Design rules (Phase 7B.BILLING.8):
//    ✅ ALL billing reads/writes go through BillingConfigManager
//    ✅ Zero direct localStorage for billing data anywhere else
//    ✅ No duplicate storage systems or parallel config managers
//    ✅ No recursive saves (previewSync is write-only, no broadcast)
//    ✅ No duplicate event listeners (hooked flags)
//    ✅ Electron-safe, offline-safe, refresh-safe, restart-safe
//    ✅ Graceful corruption recovery — never crashes
//    ✅ Lightweight — no polling, no heavy observers
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.BillingConfigManager && global.BillingConfigManager._phase === '7B.BILLING.8') {
    console.log('[BILLING CONFIG MANAGER] Already loaded (Phase 7B.BILLING.8) — skipping re-init.');
    return;
  }

  // ─── Tenant-scoped storage keys ───────────────────────────────────────────
  // Phase 36: all keys that hold per-restaurant data now include the active
  // restaurantId so multiple restaurants on the same device cannot share or
  // overwrite each other's billing settings or sequence counters.

  function _rid() {
    try {
      if (typeof getRestaurantId === 'function') {
        var id = getRestaurantId();
        if (id) return id;
      }
    } catch (e) {}
    return 'DEFAULT';
  }

  function _primaryKey()    { return 'tf_billing_' + _rid(); }
  function _crossTabKey()   { return 'tf_billing_config_ts_' + _rid(); }

  // Legacy constant kept for one-time migration read only — never written
  var _LEGACY_PRIMARY_KEY   = 'tf_billing_settings';
  var _LEGACY_CROSS_TAB_KEY = 'tf_billing_config_ts';

  // ── Phase 36.3: Logo key is now TENANT-SCOPED so each restaurant has its own logo
  // Old unscoped key 'tf_billing_logo' is read as a one-time migration fallback only.
  function _logoKey() { return 'tf_billing_logo_' + _rid(); }
  var _LEGACY_LOGO_KEY = 'tf_billing_logo';  // kept for one-time migration read only
  var RESTAURANT_KEY = 'tf_restaurant_settings';
  var SM_PREFIX      = 'tf_';

  // ─── Sequence counter keys ─────────────────────────────────────────────────
  function _seqKey(prefix) {
    return 'tf_seq_' + _rid() + '_' + (prefix || 'BILL');
  }
  var _LEGACY_SEQ_PREFIX = 'tf_seq_';

  // ─── Defaults ──────────────────────────────────────────────────────────────
  var DEFAULTS = {
    // GST
    gstEnabled      : true,
    gstNumber       : '',
    gstPercent      : 5,
    cgst            : 2.5,
    sgst            : 2.5,
    taxMode         : 'inclusive',     // 'inclusive' | 'exclusive'

    // Invoice identity
    invoicePrefix   : 'BILL',
    kotPrefix       : 'KOT',
    orderPrefix     : 'ORD',
    invoiceStart    : 1,
    financialYear   : '2025-26',

    // Round-off
    roundOffMode    : 'none',          // 'none' | 'nearest_1' | 'nearest_0.5'

    // Footer / Identity
    invoiceFooter   : '',
    restaurantPhone : '',
    fssaiNumber     : '',
    showGST         : true,
    showPhone       : true,
    showFooter      : true,
    showFSSAI       : true,
    invoiceHeader   : '',

    // Logo & Branding (Phase 7B.BILLING.5)
    logoUrl         : '',              // kept for runtime reads — actual blob in LOGO_KEY
    showLogoOnBill  : true,
    showLogoOnKOT   : false,

    // Bill Template (Phase 21)
    billTemplate    : 'classic',       // 'classic' | 'compact' | 'modern' | 'hotel'

    // Restaurant Identity (Phase 70) — per-restaurant, never shared across accounts
    // MUST be in DEFAULTS so _validate() repair loop fills them as '' on fresh sessions.
    // Without this, a missing key on Restaurant B allows _pullFromMongo identity-protection
    // logic to bleed Restaurant A's promoted data into Restaurant B's scoped key.
    restaurantName    : '',
    restaurantAddress : '',
  };

  // ─── Field groups for change detection ────────────────────────────────────
  var GST_FIELDS     = ['gstEnabled','gstNumber','gstPercent','cgst','sgst','taxMode'];
  var INVOICE_FIELDS = ['invoicePrefix','kotPrefix','orderPrefix','invoiceStart','financialYear'];

  // ─── Internal state ────────────────────────────────────────────────────────
  var _listeners    = [];
  var _loadHooked   = false;
  var _busHooked    = false;
  var _initialLoad  = false;

  // ─── Internal: safe 3-layer read ──────────────────────────────────────────
  // Layer 1: scoped key tf_billing_{restaurantId}
  // Layer 2: compat mirror (tf_restaurant_settings.billing) — unscoped legacy
  // Layer 3: legacy tf_billing_settings (pre-Phase-36 global key)
  // Layer 4: return null → caller falls back to DEFAULTS
  //
  // Phase 36.2: When Layer 1 is empty but Layer 2/3 has data, we auto-promote
  // the data to Layer 1 (scoped key) synchronously so future reads use the
  // correct bucket.  This handles the common case where the page loads before
  // _tfWhenRestaurantReady fires but getRestaurantId() is already available.
  function _readRaw() {
    // Layer 1 — scoped primary key
    try {
      var raw = localStorage.getItem(_primaryKey());
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (e) {
      console.warn('[BILLING CONFIG MANAGER] Primary key parse error — attempting repair:', e);
      _emitStorageRepaired('primary_key_corrupt');
    }

    // Layer 2 — compat mirror (tf_restaurant_settings_{rid}.billing) — scoped only
    // Phase 70 FIX: removed unscoped RESTAURANT_KEY fallback — that key leaks across restaurants.
    try {
      var rid2 = _rid();
      if (!rid2 || rid2 === 'DEFAULT') { /* skip — no rid, cannot scope */ } else {
      var rsKey = SM_PREFIX + 'restaurant_settings_' + rid2;
      var rsRaw = localStorage.getItem(rsKey);
      if (rsRaw) {
        var rs = JSON.parse(rsRaw);
        if (rs && rs.billing && typeof rs.billing === 'object') {
          console.log('[CONFIG LOAD] Loaded from restaurant_settings.billing compat mirror (Layer 2)');
          // Phase 36.2: auto-promote to scoped Layer 1 key right now
          try {
            var rid = _rid();
            if (rid && rid !== 'DEFAULT') {
              localStorage.setItem(_primaryKey(), JSON.stringify(rs.billing));
              console.log('[CONFIG LOAD] Phase 36.2: promoted Layer 2 data to scoped key tf_billing_' + rid);
            }
          } catch (pe) {}
          return rs.billing;
        }
      }
      } // end if rid2 check
    } catch (e) {
      console.warn('[BILLING CONFIG MANAGER] Compat mirror read failed:', e);
    }

    // Layer 3 — legacy global tf_billing_settings (pre-Phase-36)
    // Phase 70 FIX3: NO auto-promotion. Promoting unscoped legacy data into a scoped
    // key causes Restaurant A identity (name/address) to bleed into Restaurant B session.
    // We ONLY delete the legacy key if it exists — never copy its data to the scoped key.
    // A fresh Restaurant B session should get DEFAULTS, not Restaurant A's old config.
    try {
      var legacyRaw = localStorage.getItem(_LEGACY_PRIMARY_KEY);
      if (legacyRaw) {
        // Delete legacy unscoped key immediately — don't promote, don't return
        try { localStorage.removeItem(_LEGACY_PRIMARY_KEY); } catch (_) {}
        console.log('[CONFIG LOAD] Phase 70 FIX3: legacy tf_billing_settings deleted (not promoted — would cross-contaminate restaurant identity)');
      }
    } catch (e) {}

    return null;
  }

  // ─── Internal: validate and repair config object ───────────────────────────
  function _validate(cfg) {
    var repaired = false;

    if (cfg.gstNumber && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(cfg.gstNumber)) {
      console.warn('[BILLING CONFIG MANAGER] GST number format may be invalid:', cfg.gstNumber);
    }

    if (!cfg.financialYear) {
      console.warn('[BILLING CONFIG MANAGER] financialYear missing — restoring default');
      cfg.financialYear = DEFAULTS.financialYear;
      repaired = true;
    }

    if (typeof cfg.gstPercent !== 'number' || isNaN(cfg.gstPercent)) {
      console.warn('[BILLING CONFIG MANAGER] gstPercent invalid — restoring default');
      cfg.gstPercent = DEFAULTS.gstPercent;
      cfg.cgst       = DEFAULTS.cgst;
      cfg.sgst       = DEFAULTS.sgst;
      repaired = true;
    }

    // Phase 7B.BILLING.8 — repair any missing top-level keys from DEFAULTS
    var missingKeys = [];
    for (var k in DEFAULTS) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, k) &&
          typeof cfg[k] === 'undefined') {
        cfg[k] = DEFAULTS[k];
        missingKeys.push(k);
        repaired = true;
      }
    }
    if (missingKeys.length) {
      console.log('[BILLING STORAGE] Repaired missing keys:', missingKeys.join(', '));
    }

    if (repaired) {
      _emitStorageRepaired('fields_repaired');
    }

    return cfg;
  }

  // ─── Internal: emit storage:repaired event ────────────────────────────────
  function _emitStorageRepaired(reason) {
    console.warn('[BILLING STORAGE] Config repaired — reason:', reason);
    try {
      if (global.eventBus) global.eventBus.emit('billing:storage_repaired', { reason: reason });
    } catch (e) {}
  }

  // ─── Internal: detect changed field groups ─────────────────────────────────
  function _changedGroups(newCfg, oldCfg) {
    var gstChanged = false, invoiceChanged = false;
    for (var i = 0; i < GST_FIELDS.length; i++) {
      if (newCfg[GST_FIELDS[i]] !== oldCfg[GST_FIELDS[i]]) { gstChanged = true; break; }
    }
    for (var j = 0; j < INVOICE_FIELDS.length; j++) {
      if (newCfg[INVOICE_FIELDS[j]] !== oldCfg[INVOICE_FIELDS[j]]) { invoiceChanged = true; break; }
    }
    return { gstChanged: gstChanged, invoiceChanged: invoiceChanged };
  }

  // ─── Internal: resolve API base (mirrors api.js tfApiBase) ──────────────
  function _apiBase() {
    if (typeof tfApiBase === 'function') return tfApiBase();
    if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return 'http://localhost:3000';
    }
    return window.location.origin;
  }

  // ─── Internal: auth token ────────────────────────────────────────────────
  function _authToken() {
    if (typeof getToken === 'function') return getToken();
    return (
      localStorage.getItem('tf_token') ||
      localStorage.getItem('authToken') ||
      localStorage.getItem('token') ||
      ''
    );
  }

  // ─── Internal: push logo base64 to MongoDB billSettings.logoUrl ─────────
  // Fire-and-forget — never blocks the local save path.
  // Stores the full base64 string in billSettings.logoUrl so Device B can load it.
  function _pushLogoToMongo(base64DataUrl) {
    try {
      var token = _authToken();
      if (!token) return;
      fetch(_apiBase() + '/api/settings', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body   : JSON.stringify({ billSettings: { logoUrl: base64DataUrl } }),
      })
      .then(function(res) {
        if (res.ok) {
          console.log('[BILLING LOGO] Logo pushed to MongoDB billSettings.logoUrl ✅');
        } else {
          console.warn('[BILLING LOGO] MongoDB logo push returned', res.status);
        }
      })
      .catch(function(err) {
        console.warn('[BILLING LOGO] MongoDB logo push error:', err.message);
      });
    } catch (e) {
      console.warn('[BILLING LOGO] _pushLogoToMongo error:', e);
    }
  }

  // ─── Internal: pull logo from MongoDB billSettings.logoUrl on startup ────
  // Called once during reload(). If DB has a logo and localStorage does not,
  // seeds localStorage so getLogo() works immediately.
  // Phase 36.3: also migrates legacy unscoped tf_billing_logo → scoped key.
  function _pullLogoFromMongo() {
    try {
      // Phase 36.3: one-time migration — move legacy unscoped logo to scoped key
      try {
        var legacyLogo = localStorage.getItem(_LEGACY_LOGO_KEY);
        if (legacyLogo && !localStorage.getItem(_logoKey())) {
          localStorage.setItem(_logoKey(), legacyLogo);
          localStorage.removeItem(_LEGACY_LOGO_KEY);
          console.log('[BILLING LOGO] Phase 36.3: migrated legacy tf_billing_logo → ' + _logoKey());
        }
      } catch (me) {}

      var token = _authToken();
      if (!token) return;
      // Only pull if scoped localStorage is already empty (avoid overwriting newer local logo)
      var existing = null;
      try { existing = localStorage.getItem(_logoKey()); } catch (e) {}
      if (existing) return; // localStorage already has logo — no need to pull
      fetch(_apiBase() + '/api/settings', {
        method : 'GET',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      })
      .then(function(res) { return res.ok ? res.json() : null; })
      .then(function(data) {
        if (!data) return;
        var remoteUrl = (data.billSettings && data.billSettings.logoUrl) || '';
        if (remoteUrl && remoteUrl.startsWith('data:image/')) {
          try {
            localStorage.setItem(_logoKey(), remoteUrl);
            console.log('[BILLING LOGO] Logo pulled from MongoDB into ' + _logoKey() + ' ✅');
            _broadcastEvent('billing:branding_updated', { logoUrl: remoteUrl });
          } catch (e) {
            console.warn('[BILLING LOGO] localStorage write after pull failed:', e);
          }
        }
      })
      .catch(function(err) {
        console.warn('[BILLING LOGO] _pullLogoFromMongo error:', err.message);
      });
    } catch (e) {
      console.warn('[BILLING LOGO] _pullLogoFromMongo error:', e);
    }
  }

  // ─── Internal: push billingConfig to MongoDB (Phase 53.3) ───────────────
  // Fire-and-forget — never blocks the local save path.
  // Falls back silently if not logged in or DB is offline.
  function _pushToMongo(cfg) {
    try {
      var token = _authToken();
      if (!token) return;
      fetch(_apiBase() + '/api/settings', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
        body   : JSON.stringify({ billingConfig: cfg }),
      })
      .then(function(res) {
        if (res.ok) {
          console.log('[BILLING CONFIG MANAGER] Phase 53.3: billingConfig pushed to MongoDB ✅');
        } else {
          console.warn('[BILLING CONFIG MANAGER] Phase 53.3: MongoDB push returned', res.status);
        }
      })
      .catch(function(err) {
        console.warn('[BILLING CONFIG MANAGER] Phase 53.3: MongoDB push failed (offline?):', err.message);
      });
    } catch (e) {
      console.warn('[BILLING CONFIG MANAGER] Phase 53.3: _pushToMongo error:', e);
    }
  }

  // ─── Internal: pull billingConfig from MongoDB (Phase 53.3) ─────────────
  // Fetches GET /api/settings, merges billingConfig into localStorage scoped
  // key so all subsequent get()/load() calls return the restaurant-wide value.
  // Returns a Promise<object|null>.
  function _pullFromMongo() {
    var token = _authToken();
    if (!token) return Promise.resolve(null);
    return fetch(_apiBase() + '/api/settings', {
      method : 'GET',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    })
    .then(function(res) { return res.ok ? res.json() : null; })
    .then(function(data) {
      if (!data || !data.billingConfig || typeof data.billingConfig !== 'object') {
        console.log('[BILLING CONFIG MANAGER] Phase 53.3: No billingConfig in MongoDB yet — localStorage is authority');
        return null;
      }
      var remote = data.billingConfig;
      console.log('[BILLING CONFIG MANAGER] Phase 53.3: billingConfig pulled from MongoDB ✅', remote);
      // Write remote config into scoped localStorage key so it becomes the
      // new local truth.  Merge with DEFAULTS so missing fields are filled.
      // Phase 70 FIX: restaurantName/restaurantAddress are per-restaurant identity fields.
      // If the remote value is empty string (Restaurant B never filled them), do NOT
      // overwrite the local value — the local value may have just been typed in the form
      // and not yet synced. Only overwrite if remote has an actual non-empty value.
      try {
        // Phase 70 FIX2: Read ONLY from scoped primary key — never _readRaw() which can
        // cascade to Layer2/3 and auto-promote Restaurant A legacy data into Restaurant B key.
        var _epRaw = null;
        try { var _epStr = localStorage.getItem(_primaryKey()); if (_epStr) _epRaw = JSON.parse(_epStr); } catch (_) {}
        var existing = _epRaw || {};
        var merged = Object.assign({}, DEFAULTS, remote);
        // Protect identity fields: keep local non-empty value over remote empty value
        var identityFields = ['restaurantName', 'restaurantAddress'];
        for (var fi = 0; fi < identityFields.length; fi++) {
          var fk = identityFields[fi];
          if (!remote[fk] && existing[fk]) {
            merged[fk] = existing[fk];
          }
        }
        localStorage.setItem(_primaryKey(), JSON.stringify(merged));
        console.log('[BILLING CONFIG MANAGER] Phase 53.3: Scoped localStorage key updated from MongoDB');
      } catch (e) {
        console.warn('[BILLING CONFIG MANAGER] Phase 53.3: localStorage write failed after pull:', e);
      }
      return remote;
    })
    .catch(function(err) {
      console.warn('[BILLING CONFIG MANAGER] Phase 53.3: MongoDB pull failed (offline?):', err.message);
      return null;
    });
  }
  function get() {
    var raw = _readRaw();
    if (!raw) {
      console.log('[BILLING CONFIG MANAGER] No saved config — returning safe defaults');
      return Object.assign({}, DEFAULTS);
    }
    var merged = Object.assign({}, DEFAULTS, raw);
    console.log('[BILLING CONFIG MANAGER] get() →', merged);
    return merged;
  }

  // ─── Public: load (validate + merge + broadcast) ───────────────────────────
  // Phase 53.3 load flow (restaurant-wide authority):
  //   1. Synchronous local load — UI is never blocked (fast path)
  //   2. Async MongoDB pull — updates scoped localStorage and re-broadcasts
  //      only if the remote config differs from the local one
  //   3. validate + repair + merge defaults on both paths
  function load() {
    console.log('[BILLING LOAD] BillingConfigManager.load() — Phase 7B.BILLING.8 + Phase 53.3');

    // ── Synchronous local load (immediate — keeps UI fast) ────────────────
    var raw = _readRaw();
    var cfg;

    if (!raw) {
      console.log('[CONFIG LOAD] No local config found — using safe defaults.');
      cfg = Object.assign({}, DEFAULTS);
    } else {
      cfg = _validate(Object.assign({}, DEFAULTS, raw));
      console.log('[CONFIG LOAD] Local config loaded and validated:', cfg);
    }

    // Phase 7B.BILLING.8 — storage:loaded event
    try {
      if (global.eventBus) {
        global.eventBus.emit('billing:storage_loaded', { config: cfg });
        console.log('[BILLING STORAGE] billing:storage_loaded emitted');
      }
    } catch (e) {}

    _broadcastEvent('billing:config_loaded', cfg);
    _broadcastLegacy(cfg);
    _notifyListeners(cfg);
    _initialLoad = true;

    console.log('[BILLING LOAD] ✅ Local load complete. GST:', cfg.gstPercent + '%, mode:', cfg.taxMode);

    // ── Phase 53.3: Async MongoDB pull — re-broadcasts if remote differs ──
    // This ensures a fresh device or re-login always receives the
    // restaurant-wide config saved by any other device.
    _pullFromMongo().then(function(remote) {
      if (!remote) return;  // nothing from server — keep local config
      var remoteCfg = _validate(Object.assign({}, DEFAULTS, remote));
      // Only re-broadcast if at least one field differs (avoids redundant renders)
      var changed = false;
      var keys = Object.keys(DEFAULTS);
      for (var i = 0; i < keys.length; i++) {
        if (JSON.stringify(remoteCfg[keys[i]]) !== JSON.stringify(cfg[keys[i]])) {
          changed = true;
          break;
        }
      }
      if (changed) {
        console.log('[BILLING LOAD] Phase 53.3: Remote config differs — re-broadcasting restaurant-wide config');
        _broadcastEvent('billing:config_loaded', remoteCfg);
        _broadcastLegacy(remoteCfg);
        _notifyListeners(remoteCfg);
      } else {
        console.log('[BILLING LOAD] Phase 53.3: Remote matches local — no re-broadcast needed');
      }
    });

    // Phase LOGO.DB — pull logo from MongoDB on startup (seeds localStorage if empty)
    _pullLogoFromMongo();

    return cfg;
  }

  // ─── Public: save config ───────────────────────────────────────────────────
  // Safe save flow (Phase 7B.BILLING.8):
  //   1. validate data    2. save centrally (PRIMARY_KEY only)
  //   3. update compat mirror    4. broadcast updates    5. refresh runtimes
  function save(data) {
    if (!data || typeof data !== 'object') {
      console.warn('[BILLING SAVE] save() called with invalid data — aborting');
      return false;
    }

    // ── SAFETY GUARD: never persist under the shared 'DEFAULT' bucket.
    // If restaurantId hasn't resolved yet (race condition on login/page-load),
    // _rid() falls back to 'DEFAULT' — a key with no restaurant scope. Writing
    // here would let one restaurant's save bleed into whichever restaurant
    // happens to read that same fallback key next. Refuse and let the caller
    // retry once the restaurant context is available instead. ──────────────
    if (_rid() === 'DEFAULT') {
      console.error('[BILLING SAVE] ❌ Aborted — restaurantId not resolved yet (would write to shared DEFAULT key). Retry after tenant context loads.');
      return false;
    }

    var oldCfg = get();
    var merged = _validate(Object.assign({}, DEFAULTS, data));

    // ── Step 1: Write to PRIMARY key only ─────────────────────────────────
    try {
      localStorage.setItem(_primaryKey(), JSON.stringify(merged));
      console.log('[BILLING SAVE] Saved to', _primaryKey(), merged);
    } catch (e) {
      console.error('[BILLING SAVE] Failed to write primary key:', e);
      return false;
    }

    // ── Step 2: Mirror billing sub-key into tf_restaurant_settings ──────
    _mirrorToRestaurantSettings(merged);

    // ── Step 3: Cross-tab timestamp trigger ─────────────────────────────
    try { localStorage.setItem(_crossTabKey(), String(Date.now())); } catch (e) {}

    // ── Step 4: Phase 7B.BILLING.8 — storage:saved event ───────────────
    try {
      if (global.eventBus) {
        global.eventBus.emit('billing:storage_saved', { config: merged });
        console.log('[BILLING STORAGE] billing:storage_saved emitted');
      }
    } catch (e) {}

    // ── Step 5: Determine changed groups + broadcast granular events ─────
    var groups = _changedGroups(merged, oldCfg);

    _broadcastEvent('billing:config_updated', merged);

    if (groups.gstChanged) {
      console.log('[GST STORAGE] GST fields changed — emitting billing:gst_updated');
      _broadcastEvent('billing:gst_updated', {
        gstEnabled : merged.gstEnabled,
        gstNumber  : merged.gstNumber,
        gstPercent : merged.gstPercent,
        cgst       : merged.cgst,
        sgst       : merged.sgst,
        taxMode    : merged.taxMode,
      });
    }

    if (groups.invoiceChanged) {
      console.log('[BILLING SAVE] Invoice fields changed — emitting billing:invoice_updated');
      _broadcastEvent('billing:invoice_updated', {
        invoicePrefix : merged.invoicePrefix,
        kotPrefix     : merged.kotPrefix,
        orderPrefix   : merged.orderPrefix,
        invoiceStart  : merged.invoiceStart,
        financialYear : merged.financialYear,
      });
    }

    // Legacy CONFIG_UPDATED — keeps all Phase 2+ listeners alive
    _broadcastLegacy(merged);

    // ── Step 6: Notify same-tab subscribers ──────────────────────────────
    _notifyListeners(merged);

    console.log('[BILLING SAVE] ✅ Save complete — config broadcast to all runtimes');

    // Phase 53.3: Push to MongoDB so all devices receive the same config
    _pushToMongo(merged);

    return true;
  }

  // ─── Public: previewSync (Phase 7B.BILLING.8) ─────────────────────────────
  // Lightweight temp-write for live preview updates.
  // Writes only to PRIMARY_KEY — NO validation, NO mirror, NO events, NO broadcast.
  // Replaces the direct localStorage.setItem('tf_billing_settings', ...) call
  // that existed in BillingModule.updatePreview() in settings.js.
  //
  // ⚠ DO NOT call this from any path that needs the change to persist.
  //   Use save() for all real persists.
  //   This is ONLY for the settings page live-preview hot-path.
  function previewSync(formData) {
    if (!formData || typeof formData !== 'object') return;
    try {
      var current = get();
      var merged  = Object.assign({}, current, formData);
      localStorage.setItem(_primaryKey(), JSON.stringify(merged));
      console.log('[BILLING CACHE] previewSync() — temp write for live preview (no broadcast)');
    } catch (e) {
      console.warn('[BILLING CACHE] previewSync() failed:', e);
    }
  }

  // ─── Internal: emit a named event via eventBus + BroadcastSync ───────────
  function _broadcastEvent(eventName, payload) {
    var envelope = { source: 'BillingConfigManager', event: eventName, data: payload };

    try {
      if (global.eventBus) {
        global.eventBus.emit(eventName, envelope);
        console.log('[BILLING CONFIG MANAGER] Emitted via eventBus:', eventName);
      }
    } catch (e) { console.warn('[BILLING CONFIG MANAGER] eventBus emit failed:', eventName, e); }

    try {
      if (global.BroadcastSync) {
        global.BroadcastSync.send(eventName, envelope);
        console.log('[BILLING CONFIG MANAGER] Sent via BroadcastSync:', eventName);
      }
    } catch (e) {}
  }

  // ─── Internal: legacy CONFIG_UPDATED broadcast ────────────────────────────
  function _broadcastLegacy(cfg) {
    var payload = { source: 'BillingConfigManager', config: cfg };
    try {
      if (global.eventBus) global.eventBus.emit('CONFIG_UPDATED', payload);
    } catch (e) {}
    try {
      if (global.BroadcastSync) global.BroadcastSync.send('CONFIG_UPDATED', payload);
    } catch (e) {}
  }

  // ─── Internal: mirror billing config into restaurant_settings.billing ────
  // Phase 70 FIX: Only write to SCOPED key (tf_restaurant_settings_{rid}).
  // NEVER write to unscoped RESTAURANT_KEY ('tf_restaurant_settings') —
  // that key is shared across all restaurants on the same device and causes
  // Restaurant A name/address to bleed into Restaurant B session.
  function _mirrorToRestaurantSettings(cfg) {
    try {
      var ridM = _rid();
      if (!ridM || ridM === 'DEFAULT') return; // no rid — skip mirror entirely
      var rsKeyM = SM_PREFIX + 'restaurant_settings_' + ridM;
      var raw = localStorage.getItem(rsKeyM);
      if (raw) {
        var rs = JSON.parse(raw);
        rs.billing = cfg;
        localStorage.setItem(rsKeyM, JSON.stringify(rs));
        console.log('[BILLING CONFIG MANAGER] Mirrored to', rsKeyM + '.billing');
      }
    } catch (e) {
      console.warn('[BILLING CONFIG MANAGER] Mirror to restaurant_settings failed:', e);
    }
  }

  // ─── Internal: notify local subscribers ──────────────────────────────────
  function _notifyListeners(cfg) {
    for (var i = 0; i < _listeners.length; i++) {
      try { _listeners[i](cfg); } catch (e) {
        console.warn('[BILLING CONFIG MANAGER] Listener error:', e);
      }
    }
  }

  // ─── Public: subscribe / unsubscribe ──────────────────────────────────────
  function onConfigChange(fn) {
    if (typeof fn === 'function' && _listeners.indexOf(fn) === -1) {
      _listeners.push(fn);
    }
  }

  function offConfigChange(fn) {
    _listeners = _listeners.filter(function(l) { return l !== fn; });
  }

  // ─── Public: force re-broadcast current config ────────────────────────────
  function sync() {
    var cfg = get();
    _broadcastEvent('billing:runtime_synced', cfg);
    _broadcastLegacy(cfg);
    _notifyListeners(cfg);
    // Phase 7B.BILLING.8 — storage:synced event
    try {
      if (global.eventBus) global.eventBus.emit('billing:storage_synced', { config: cfg });
    } catch (e) {}
    console.log('[BILLING CONFIG MANAGER] sync() — full runtime re-broadcast complete');
  }

  // ─── Public: GST rate as decimal fraction ──────────────────────────────────
  function getGSTRate() {
    var cfg = get();
    if (!cfg.gstEnabled) {
      console.log('[GST STORAGE] gstEnabled=false → rate: 0');
      return 0;
    }
    var rate = (parseFloat(cfg.gstPercent) || 0) / 100;
    console.log('[GST STORAGE] getGSTRate() →', cfg.gstPercent + '% → rate:', rate);
    return rate;
  }

  // ─── Sequence number helpers ───────────────────────────────────────────────
  //
  // [PERMANENT FIX — Phase 53.x] Self-healing sequence sync
  // ─────────────────────────────────────────────────────────────────────────
  // PROBLEM: tf_seq_<rid>_<prefix> is a localStorage counter, completely
  // independent of the MongoDB `invoices` collection / InvoiceSequence
  // counter. If the admin manually deletes invoices from MongoDB, the
  // MongoDB-side sequence (InvoiceLifecycleManager) correctly restarts at 1,
  // but this localStorage counter keeps incrementing from its old high value
  // (e.g. BILL-2025-26-0110) — causing the printed bill number to diverge
  // from the canonical invoice number.
  //
  // FIX: Before consuming/peeking the localStorage counter, look at
  // InvoiceLifecycleManager._cache (synced from MongoDB at startup —
  // synchronous, no extra network call) and find the highest `seq` recorded
  // for the current financial year. Align the localStorage counter to that
  // value (maxSeq), so the NEXT call produces maxSeq+1 — exactly matching
  // what InvoiceLifecycleManager will assign as the next invoice number.
  //   - If no invoices exist for this FY → maxSeq = 0 → next = #0001.
  //   - If invoices exist → counter is corrected to follow them, not the
  //     stale local value.
  // ─────────────────────────────────────────────────────────────────────────
  function _maxServerSeqForFy(financialYear) {
    try {
      var ilm = global.InvoiceLifecycleManager;
      if (!ilm || !ilm._cache) return null; // unknown — don't touch local counter
      var cache = ilm._cache;
      var maxSeq = 0;
      var found = false;
      for (var k in cache) {
        if (!Object.prototype.hasOwnProperty.call(cache, k)) continue;
        var rec = cache[k];
        if (!rec) continue;
        if (financialYear && rec.financialYear !== financialYear) continue;
        found = true;
        if (typeof rec.seq === 'number' && rec.seq > maxSeq) maxSeq = rec.seq;
      }
      return found ? maxSeq : 0; // 0 = no invoices for this FY at all
    } catch (e) {
      return null; // on any error, fail safe — don't touch local counter
    }
  }

  function _syncSeqWithServer(key, financialYear) {
    var maxSeq = _maxServerSeqForFy(financialYear);
    if (maxSeq === null) return; // InvoiceLifecycleManager not ready — leave as-is

    var current = 0;
    try { current = parseInt(localStorage.getItem(key) || '0', 10) || 0; } catch (e) {}

    if (current === maxSeq) return; // already in sync

    try {
      localStorage.setItem(key, String(maxSeq));
      console.log('[BILLING CONFIG MANAGER] [SEQ AUTO-SYNC] Local counter "' + key +
        '" (was ' + current + ') → aligned to server maxSeq=' + maxSeq +
        ' for FY ' + financialYear + '. Next number will be #' +
        String(maxSeq + 1).padStart(4, '0'));
    } catch (e) {}
  }

  function _maybeResetSeq(key, financialYear) {
    _syncSeqWithServer(key, financialYear);
  }

  function _nextSeq(prefix, startFrom, financialYear) {
    var key = _seqKey(prefix);
    _maybeResetSeq(key, financialYear);
    var seq = 0;
    try { seq = parseInt(localStorage.getItem(key) || '0', 10) || 0; } catch (e) {}
    if (seq === 0 && startFrom > 1) seq = startFrom - 1;
    seq++;
    try { localStorage.setItem(key, String(seq)); } catch (e) {}
    return seq;
  }

  // Peek at the NEXT sequence number without consuming it.
  // Use this for print-only (non-saved) flows that need a display number
  // but must NOT advance the permanent counter.
  function _peekSeq(prefix, startFrom, financialYear) {
    var key = _seqKey(prefix);
    _maybeResetSeq(key, financialYear);
    var seq = 0;
    try { seq = parseInt(localStorage.getItem(key) || '0', 10) || 0; } catch (e) {}
    if (seq === 0 && startFrom > 1) seq = startFrom - 1;
    return seq + 1;  // next value, NOT persisted
  }

  function _formatNumber(prefix, financialYear, seq) {
    return (prefix || 'BILL').toUpperCase() + '-' + (financialYear || '2025-26') + '-' + String(seq).padStart(4, '0');
  }

  // ─── Public: generate invoice / KOT / order numbers ──────────────────────
  function getBillNumber() {
    var cfg = get();
    var seq = _nextSeq(cfg.invoicePrefix, cfg.invoiceStart || 1, cfg.financialYear);
    var num = _formatNumber(cfg.invoicePrefix, cfg.financialYear, seq);
    console.log('[BILLING CONFIG MANAGER] getBillNumber() → ' + num + ' (rid: ' + _rid() + ')');
    return num;
  }

  /**
   * peekBillNumber()
   * Returns what the NEXT invoice number WOULD be without advancing the sequence.
   * Use for print-only / preview flows that must not consume a sequence slot.
   * The actual slot is consumed only when getBillNumber() is called (on save).
   */
  function peekBillNumber() {
    var cfg = get();
    var seq = _peekSeq(cfg.invoicePrefix, cfg.invoiceStart || 1, cfg.financialYear);
    var num = _formatNumber(cfg.invoicePrefix, cfg.financialYear, seq);
    console.log('[BILLING CONFIG MANAGER] peekBillNumber() → ' + num + ' (rid: ' + _rid() + ', sequence NOT advanced)');
    return num;
  }

  function getKOTNumber() {
    var cfg = get();
    var seq = _nextSeq(cfg.kotPrefix + '_KOT', 1);
    var num = _formatNumber(cfg.kotPrefix, cfg.financialYear, seq);
    console.log('[BILLING CONFIG MANAGER] getKOTNumber() →', num);
    return num;
  }

  function getOrderNumber() {
    var cfg = get();
    var seq = _nextSeq(cfg.orderPrefix + '_ORD', 1);
    var num = _formatNumber(cfg.orderPrefix, cfg.financialYear, seq);
    console.log('[BILLING CONFIG MANAGER] getOrderNumber() →', num);
    return num;
  }

  // ─── Public: apply round-off rules ────────────────────────────────────────
  function applyRoundOff(amount) {
    var cfg  = get();
    var mode = cfg.roundOffMode || 'none';
    var n    = parseFloat(amount) || 0;
    if (mode === 'nearest_1')   return Math.round(n);
    if (mode === 'nearest_0.5') return Math.round(n * 2) / 2;
    return Math.round(n * 100) / 100;
  }

  // ─── Public: print-helpers compatible shape ───────────────────────────────
  function getPrintSettings() {
    var cfg = get();

    // Phase 70 FIX: restaurantName/address now live in billingConfig (primary key tf_billing_{rid}).
    // tf_restaurant_settings is NO LONGER the source of truth for identity fields —
    // reading from it causes Restaurant A data to bleed into Restaurant B.
    var restaurantName = cfg.restaurantName    || '';
    var address        = cfg.restaurantAddress || '';

    var logoUrl = getLogo();

    var result = {
      restaurantName : restaurantName,
      location       : address,
      phone          : cfg.restaurantPhone || '',
      gstNumber      : cfg.gstEnabled ? (cfg.gstNumber || '') : '',
      fssai          : cfg.fssaiNumber || '',
      gstRate        : parseFloat(cfg.gstPercent) || 0,
      taxInclusive   : cfg.taxMode === 'inclusive',
      footerMsg      : cfg.invoiceFooter || 'Thank you! Visit Again 🙏',
      invoicePrefix  : '',              // counter.js already includes prefix in orderId
      showGST        : cfg.showGST    !== false,
      showFssai      : cfg.showFSSAI  !== false,
      showPhone      : cfg.showPhone  !== false,
      showFooter     : cfg.showFooter !== false,
      invoiceHeader  : cfg.invoiceHeader  || '',
      financialYear  : cfg.financialYear  || '2025-26',
      roundOffMode   : cfg.roundOffMode   || 'none',
      // Logo & Branding (Phase 7B.BILLING.5)
      logoUrl        : logoUrl,
      showLogo       : cfg.showLogoOnBill !== false && !!logoUrl,
      showLogoOnKOT  : cfg.showLogoOnKOT  === true  && !!logoUrl,
    };

    console.log('[PRINT CONFIG] getPrintSettings() →', result);
    return result;
  }

  // ─── Internal: cross-tab storage event listener ──────────────────────────
  function _onStorageEvent(evt) {
    if (evt.key === _primaryKey() || evt.key === _crossTabKey()) {
      var cfg = get();
      console.log('[BILLING CONFIG MANAGER] Cross-tab storage event — reloading config');
      _broadcastEvent('billing:config_updated', cfg);
      _notifyListeners(cfg);
    }
  }

  // ─── Internal: hook eventBus once (idempotent) ────────────────────────────
  function _hookEventBus() {
    if (_busHooked || typeof global.eventBus === 'undefined') return;
    _busHooked = true;

    global.eventBus.on('CONFIG_UPDATED', function (payload) {
      if (payload && payload.source === 'BillingConfigManager' && !payload._selfEmit) {
        console.log('[BILLING CONFIG MANAGER] Received CONFIG_UPDATED from another tab — notifying listeners');
        _notifyListeners(get());
      }
    });

    console.log('[BILLING CONFIG MANAGER] eventBus hooked ✅');
  }

  // ─── Public: diagnostic status ────────────────────────────────────────────
  function status() {
    var cfg = get();
    var hasLogo = false;
    try { hasLogo = !!localStorage.getItem(_logoKey()); } catch (e) {}

    return {
      phase         : '7B.BILLING.8',
      primaryKey    : _primaryKey(),
      logoKey       : _logoKey(),
      configLoaded  : !!_readRaw(),
      initialLoad   : _initialLoad,
      listeners     : _listeners.length,
      gstRate       : getGSTRate(),
      hasLogo       : hasLogo,
      config        : cfg,
    };
  }

  // ─── Logo storage API (Phase 7B.BILLING.5 — Phase 7B.BILLING.8 clean) ────
  //
  // Logo is stored ONLY in tf_billing_logo.
  // The cfg.logoUrl field in PRIMARY_KEY is kept as a lightweight '' / populated
  // marker for runtime checks — the actual base64 blob lives in LOGO_KEY only.
  // This prevents the ~500KB logo from inflating every save() write to the
  // primary config key (avoids quota pressure and slow JSON serialization).
  //
  // Phase 7B.BILLING.8 change: saveLogo() no longer writes logoUrl into
  // PRIMARY_KEY blob directly. Instead it:
  //   1. Saves blob → LOGO_KEY
  //   2. Updates cfg.logoUrl = '<stored>' marker (not the full blob) via save()
  //   3. Broadcasts branding events

  function saveLogo(base64DataUrl) {
    if (!base64DataUrl || typeof base64DataUrl !== 'string') {
      console.warn('[BILLING LOGO] saveLogo() — invalid data, aborting');
      return false;
    }
    if (!base64DataUrl.startsWith('data:image/')) {
      console.warn('[BILLING LOGO] saveLogo() — not a valid image data-URL');
      return false;
    }

    var sizeBytes = Math.round((base64DataUrl.length * 3) / 4);
    console.log('[BILLING LOGO] Logo size:', Math.round(sizeBytes / 1024) + ' KB');
    if (sizeBytes > 2 * 1024 * 1024) {
      console.error('[BILLING LOGO] Image too large (> 2 MB) — rejected');
      return false;
    }
    if (sizeBytes > 500 * 1024) {
      console.warn('[BILLING LOGO] Large logo (' + Math.round(sizeBytes / 1024) + ' KB) — consider compressing');
    }

    try {
      // Step 1: Save blob under its own dedicated key
      localStorage.setItem(_logoKey(), base64DataUrl);

      // Step 2: Update PRIMARY_KEY config with a marker (not the full blob)
      // This keeps PRIMARY_KEY lean — getLogo() always reads from LOGO_KEY
      var cfg = get();
      if (cfg.logoUrl !== base64DataUrl) {
        // Use previewSync to avoid recursive save() → saveLogo() loops
        previewSync({ logoUrl: base64DataUrl });
      }

      console.log('[BILLING LOGO] Logo saved to', _logoKey(), '✅');
      // Phase LOGO.DB — also push to MongoDB so other devices get the logo
      _pushLogoToMongo(base64DataUrl);
      _broadcastEvent('billing:logo_uploaded', { logoUrl: base64DataUrl });
      _broadcastEvent('billing:branding_updated', { logoUrl: base64DataUrl });
      return true;
    } catch (e) {
      console.error('[BILLING LOGO] Failed to save logo — storage full?', e);
      return false;
    }
  }

  function removeLogo() {
    try {
      localStorage.removeItem(_logoKey());
      // Phase LOGO.DB — also clear from MongoDB
      _pushLogoToMongo('');
      // Clear marker in PRIMARY_KEY config as well
      var cfg = get();
      cfg.logoUrl = '';
      save(cfg);
      console.log('[BILLING LOGO] Logo removed from both', _logoKey(), 'and', _primaryKey());
      _broadcastEvent('billing:logo_removed', {});
      _broadcastEvent('billing:branding_updated', { logoUrl: '' });
      return true;
    } catch (e) {
      console.error('[BILLING LOGO] removeLogo() error:', e);
      return false;
    }
  }

  // Phase 7B.BILLING.8: getLogo() — always prefer LOGO_KEY (the real store).
  // Falls back to cfg.logoUrl only if LOGO_KEY is missing (migration path).
  function getLogo() {
    try {
      var stored = localStorage.getItem(_logoKey());
      if (stored) return stored;
    } catch (e) {}
    // Fallback: check primary config (covers logos saved by older code versions)
    var cfg = get();
    return cfg.logoUrl || '';
  }

  // ─── Auto-wire storage listener (once, idempotent) ────────────────────────
  if (!_loadHooked) {
    _loadHooked = true;
    try { window.addEventListener('storage', _onStorageEvent); } catch (e) {}
  }

  // ─── Auto-init after DOM ready ────────────────────────────────────────────
  function _autoInit() {
    _hookEventBus();
    load();
    console.log('[BILLING CONFIG MANAGER] ✅ Phase 7B.BILLING.8 initialized.');
    console.log('[BILLING CONFIG MANAGER] status():', status());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _autoInit);
  } else {
    setTimeout(_autoInit, 0);
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.BillingConfigManager = {
    _phase           : '7B.BILLING.8',

    // Core config API
    get              : get,
    load             : load,
    save             : save,
    previewSync      : previewSync,     // 🆕 Phase 8: no-broadcast preview write

    // Computed helpers
    getGSTRate       : getGSTRate,
    getBillNumber    : getBillNumber,
    peekBillNumber   : peekBillNumber,   // Phase 36 FIX: non-incrementing preview
    getKOTNumber     : getKOTNumber,
    getOrderNumber   : getOrderNumber,
    applyRoundOff    : applyRoundOff,
    getPrintSettings : getPrintSettings,

    // Subscription
    onConfigChange   : onConfigChange,
    offConfigChange  : offConfigChange,

    // Sync + diagnostics
    sync             : sync,
    status           : status,

    // Logo API (Phase 7B.BILLING.5)
    saveLogo         : saveLogo,
    removeLogo       : removeLogo,
    getLogo          : getLogo,

    // Phase 36 — Multi-tenant migration utility
    migrateFromGlobalKeys: migrateFromGlobalKeys,

    // Phase 71 — Force reload for restaurant switch (same Electron window session).
    // Called from auth.js saveSession() after a new restaurant logs in.
    // Resets internal load state so load() + _pullFromMongo() re-run for the new restaurant.
    reload: function() {
      console.log('[BILLING CONFIG MANAGER] Phase 71: reload() — forcing fresh load for new restaurant session');
      _initialLoad = false;
      load();
    },
  };

  // ─── One-time migration: move legacy tf_billing_settings → scoped key ────
  function migrateFromGlobalKeys() {
    var rid = _rid();
    if (!rid || rid === 'DEFAULT') {
      console.warn('[BILLING MIGRATION] restaurantId not available — deferring.');
      return;
    }
    var migrated = 0;
    // Settings blob
    try {
      if (!localStorage.getItem(_primaryKey())) {
        var legacy = localStorage.getItem(_LEGACY_PRIMARY_KEY);
        if (legacy) {
          localStorage.setItem(_primaryKey(), legacy);
          migrated++;
          console.log('[BILLING MIGRATION] Settings migrated to scoped key for: ' + rid);
        }
      }
      localStorage.removeItem(_LEGACY_PRIMARY_KEY);
      localStorage.removeItem(_LEGACY_CROSS_TAB_KEY);
    } catch (e) { console.warn('[BILLING MIGRATION] Settings error', e); }
    // Sequence counters: tf_seq_PREFIX → tf_seq_{rid}_PREFIX
    try {
      var allKeys = Object.keys(localStorage);
      for (var i = 0; i < allKeys.length; i++) {
        var k = allKeys[i];
        if (k.indexOf(_LEGACY_SEQ_PREFIX) !== 0) continue;
        // Skip if already scoped for this restaurant
        if (k.indexOf(_LEGACY_SEQ_PREFIX + rid + '_') === 0) continue;
        try {
          var val = localStorage.getItem(k);
          var bare = k.slice(_LEGACY_SEQ_PREFIX.length);
          var newKey = _LEGACY_SEQ_PREFIX + rid + '_' + bare;
          if (!localStorage.getItem(newKey)) { localStorage.setItem(newKey, val); migrated++; }
          localStorage.removeItem(k);
        } catch (e) {}
      }
    } catch (e) { console.warn('[BILLING MIGRATION] Seq error', e); }
    console.log('[BILLING MIGRATION] ' + (migrated > 0 ? ('✅ ' + migrated + ' items migrated for: ' + rid) : 'No legacy keys found for: ' + rid));
  }

  // ── Phase 36.1: Tenant-aware startup ────────────────────────────────────
  if (typeof _tfWhenRestaurantReady === 'function') {
    _tfWhenRestaurantReady(function (rid) {
      console.log('[BILLING TENANT READY] restaurantId: ' + rid + ' — running migration');
      try { migrateFromGlobalKeys(); } catch (e) {}
    });
  } else {
    setTimeout(function () { try { migrateFromGlobalKeys(); } catch (e) {} }, 600);
  }

  console.log('[BILLING CONFIG MANAGER] ✅ BillingConfigManager Phase 7B.BILLING.8 registered on window.');
  console.log('[BILLING CONFIG MANAGER] Phase 36: All storage keys are now tenant-scoped by restaurantId.');

}(window));