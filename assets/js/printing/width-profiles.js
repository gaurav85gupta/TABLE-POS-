// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/width-profiles.js
//  TableFlow Native POS Printing — Phase 14: Width Profile Registry
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Single source of truth for all receipt/bill printer paper widths.
//  This registry defines physical widths, character layouts, column layouts,
//  HTML rendering parameters, page sizes, and wrapping rules for every
//  supported paper width.
//
//  PHASE STATUS
//  ─────────────────────────────────────────────────────────────────────────
//  Phase 14: Registry created. Foundation only. NOT consumed by any module.
//  Phase 15+: Bill generation, KOT generation, HTML rendering, and page
//             size handling will import from this registry.
//
//  SAFETY GUARANTEE
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ This file does NOT modify print-service.js
//  ✘ This file does NOT modify printer-engine.js
//  ✘ This file does NOT modify print-helpers.js
//  ✘ This file does NOT modify printer-config.js
//  ✘ This file does NOT modify print-queue.js or any queue logic
//  ✘ This file does NOT modify printer-discovery.js
//  ✘ This file does NOT change runtime printing behavior in any way
//  ✅ This file exists in memory only — no module imports it yet
//
//  LOAD ORDER (Future — Phase 15+)
//  ─────────────────────────────────────────────────────────────────────────
//    1. print-constants.js    (Phase 2)
//    2. width-profiles.js     ← this file (load after print-constants)
//    3. printer-config.js     (Phase 6)
//    4. print-service.js      (Phase 11)
//    5. print-helpers.js
//
//  NO CIRCULAR DEPENDENCIES
//  ─────────────────────────────────────────────────────────────────────────
//  This file has zero imports/requires. It depends on nothing.
//  All future phases import FROM this file; this file imports from no one.
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ─────────────────────────────────────────
  if (global.WidthProfiles && global.WidthProfiles._phase === '14') {
    console.log('[WidthProfiles] Already loaded (Phase 14) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INDUSTRY RESEARCH SUMMARY
  //  (Embedded as authoritative reference for future phase developers)
  //
  //  Widths confirmed in real-world POS deployments (India + Global):
  //
  //  ┌──────────┬──────────────────────────────────────────────────────────┐
  //  │  Width   │  Usage Context                                           │
  //  ├──────────┼──────────────────────────────────────────────────────────┤
  //  │  44mm    │  Niche — taxi meters, compact handhelds (Rongta RP326)   │
  //  │  48mm    │  Very rare — some label / pharmacy printers              │
  //  │  57mm    │  Functional alias for 58mm in some OEM specs             │
  //  │  58mm    │  ★★★★★  Most common in India: cafes, QSRs, small retail  │
  //  │          │  TVS RP3200, Rongta RP58, Xprinter XP-58, Sunmi T2      │
  //  │  72mm    │  Rare — some older Epson TM-T88 configurations           │
  //  │  76mm    │  ★★★  Impact/dot-matrix restaurants: Epson LX-300,       │
  //  │          │  TVS MSP 245, kitchen impact printers                    │
  //  │  80mm    │  ★★★★★  Industry standard: Epson TM-T82/T88, TVS RP3250  │
  //  │          │  Xprinter XP-80C, Rongta RP80, Sunmi NT311              │
  //  │  82.5mm  │  Uncommon — some Bixolon SRP-350 models                 │
  //  │  110mm   │  Occasional — wide-format label/pharmacy/logistics       │
  //  │  112mm   │  ★★  Wide-format billing: Epson TM-T70, Citizen CT-S801 │
  //  │  A4      │  ★★★  Laser/inkjet bill printing, desktop POS           │
  //  │  Letter  │  Negligible in India; used in US/Canada deployments      │
  //  └──────────┴──────────────────────────────────────────────────────────┘
  //
  //  BUILT-IN PROFILE SELECTION RATIONALE:
  //
  //  57mm  — Included: functionally indistinguishable from 58mm to most
  //          printers; some Sunmi/Rongta models specify 57mm in their docs.
  //          Separate profile prevents layout errors at the margin.
  //
  //  58mm  — MANDATORY: dominant width in Indian F&B POS market.
  //
  //  76mm  — Included: impact/dot-matrix printers are still widely deployed
  //          in Indian restaurant kitchens for KOTs (heat-resistant, no ribbon
  //          degradation under high temp). Epson LX-300/310, TVS MSP 245.
  //
  //  80mm  — MANDATORY: global thermal receipt standard.
  //
  //  112mm — Included: used in upscale/hotel billing and Epson TM-T70 wide.
  //
  //  A4    — Included: common for desktop/laser bill printing via Windows
  //          default printer. HTML page-size must be set correctly.
  //
  //  44mm, 48mm, 72mm, 82.5mm, 110mm, Letter:
  //          NOT built-in. Covered by the custom profile mechanism.
  //          Rare enough that bundling them adds noise without value.
  //
  // ══════════════════════════════════════════════════════════════════════════

  // ══════════════════════════════════════════════════════════════════════════
  //  PROFILE STRUCTURE REFERENCE
  //
  //  Each profile contains:
  //
  //  Identity ──────────────────────────────────────────────────────────────
  //    id               {string}  — unique stable key ('w58', 'w80', 'a4', ...)
  //    label            {string}  — human label for Settings UI ('58mm', 'A4')
  //    physicalWidthMm  {number}  — physical paper roll width in millimetres
  //    isBuiltIn        {boolean} — true for factory profiles; false for user-defined
  //
  //  Character Layout ──────────────────────────────────────────────────────
  //    charWidth        {number}  — printable characters per line (monospace)
  //    printableChars   {number}  — alias; same as charWidth (for clarity)
  //    leftMarginChars  {number}  — recommended left pad in characters
  //    rightMarginChars {number}  — recommended right pad in characters
  //
  //  Column Layout ─────────────────────────────────────────────────────────
  //    colItem          {number}  — character width of item name column
  //    colQty           {number}  — character width of quantity column
  //    colAmt           {number}  — character width of amount column
  //                               colItem + colQty + colAmt === charWidth
  //
  //  HTML Rendering ────────────────────────────────────────────────────────
  //    fontSizePx       {number}  — CSS font-size in px for thermal output
  //    lineHeightEm     {number}  — CSS line-height in em
  //    bodyMarginPx     {number}  — CSS body margin in px (all sides)
  //    fontFamily       {string}  — CSS font stack
  //
  //  Page Size ──────────────────────────────────────────────────────────────
  //    pageWidthMicrons  {number|null}  — @page size width in microns;
  //                                       null for A4/Letter (use named size)
  //    pageHeightMicrons {number|null}  — @page size height; null = auto
  //    pageNamedSize     {string|null}  — 'A4' | 'Letter' | null
  //
  //  Wrapping ───────────────────────────────────────────────────────────────
  //    wrapLongItemNames  {boolean} — wrap item names longer than maxItemNameChars
  //    maxItemNameChars   {number}  — truncate/wrap item names beyond this
  //
  // ══════════════════════════════════════════════════════════════════════════

  // ══════════════════════════════════════════════════════════════════════════
  //  BUILT-IN PROFILE CATALOG
  // ══════════════════════════════════════════════════════════════════════════

  //
  // ── 57mm ─────────────────────────────────────────────────────────────────
  //  Physical: 57mm roll (effective print width ~48mm after margins)
  //  Chars:    30 — slightly less than 58mm; some Sunmi/Rongta OEM docs
  //            specify 57mm paper for what are functionally 58mm printers.
  //            A dedicated profile prevents 2-char overflow at the margins.
  //  Devices:  Sunmi T2 (some SKUs), Rongta RP57, generic handheld printers
  //
  var _profile_w57 = {
    id:               'w57',
    label:            '57mm',
    physicalWidthMm:  57,
    isBuiltIn:        true,

    charWidth:        30,
    printableChars:   30,
    leftMarginChars:  0,
    rightMarginChars: 0,

    colItem:          18,
    colQty:           4,
    colAmt:           8,

    fontSizePx:       12,
    lineHeightEm:     1.3,
    bodyMarginPx:     2,
    fontFamily:       'Arial, \'Liberation Sans\', sans-serif',

    pageWidthMicrons:  57000,
    pageHeightMicrons: null,
    pageNamedSize:     null,

    wrapLongItemNames: true,
    maxItemNameChars:  16,
  };

  //
  // ── 58mm ─────────────────────────────────────────────────────────────────
  //  Physical: 58mm roll (effective print width ~48mm after margins)
  //  Chars:    32 — industry standard for Indian F&B POS
  //  Devices:  TVS RP3200, Rongta RP58, Xprinter XP-58, Sunmi T2/V2s,
  //            Vega 58, iDPRT SP450, HOIN HOP-E200
  //
  var _profile_w58 = {
    id:               'w58',
    label:            '58mm',
    physicalWidthMm:  58,
    isBuiltIn:        true,

    charWidth:        32,
    printableChars:   32,
    leftMarginChars:  0,
    rightMarginChars: 0,

    colItem:          20,
    colQty:           4,
    colAmt:           8,

    fontSizePx:       11,
    lineHeightEm:     1.2,
    bodyMarginPx:     3,
    fontFamily:       '"Courier New", Courier, monospace',

    pageWidthMicrons:  58000,
    pageHeightMicrons: null,
    pageNamedSize:     null,

    wrapLongItemNames: true,
    maxItemNameChars:  18,
  };

  //
  // ── 76mm ─────────────────────────────────────────────────────────────────
  //  Physical: 76mm roll — impact/dot-matrix standard
  //  Chars:    40 — confirmed for Epson LX-300/310, TVS MSP 245
  //  Devices:  Epson LX-300+II, LX-310, TVS MSP 245, Star SP700 series
  //            Widely used in Indian restaurant kitchens for heat-proof KOTs
  //  Note:     Some 76mm impact printers support 2-ply/3-ply carbon paper.
  //            Character width of 40 holds with standard 10cpi setting.
  //
  var _profile_w76 = {
    id:               'w76',
    label:            '76mm',
    physicalWidthMm:  76,
    isBuiltIn:        true,

    charWidth:        40,
    printableChars:   40,
    leftMarginChars:  0,
    rightMarginChars: 0,

    colItem:          24,
    colQty:           5,
    colAmt:           11,

    fontSizePx:       12,
    lineHeightEm:     1.2,
    bodyMarginPx:     4,
    fontFamily:       '"Courier New", Courier, monospace',

    pageWidthMicrons:  76000,
    pageHeightMicrons: null,
    pageNamedSize:     null,

    wrapLongItemNames: true,
    maxItemNameChars:  22,
  };

  //
  // ── 80mm ─────────────────────────────────────────────────────────────────
  //  Physical: 80mm roll (effective print width ~72mm after margins)
  //  Chars:    42 — widely accepted global standard for Epson TM series
  //            Some sources cite 40 chars for older heads; 42 is the
  //            Epson TM-T82III/T88VI confirmed default at 12cpi.
  //  Devices:  Epson TM-T82, TM-T88, TVS RP3250, Xprinter XP-80C,
  //            Rongta RP80, Citizen CT-S310II, Star TSP700II,
  //            Bixolon SRP-350III, Sewoo LK-T300, Posiflex PP-8000
  //
  var _profile_w80 = {
    id:               'w80',
    label:            '80mm',
    physicalWidthMm:  80,
    isBuiltIn:        true,

    charWidth:        42,
    printableChars:   42,
    leftMarginChars:  0,
    rightMarginChars: 0,

    colItem:          26,
    colQty:           5,
    colAmt:           11,

    fontSizePx:       12,
    lineHeightEm:     1.2,
    bodyMarginPx:     4,
    fontFamily:       '"Courier New", Courier, monospace',

    pageWidthMicrons:  80000,
    pageHeightMicrons: null,
    pageNamedSize:     null,

    wrapLongItemNames: true,
    maxItemNameChars:  24,
  };

  //
  // ── 112mm ────────────────────────────────────────────────────────────────
  //  Physical: 112mm roll (effective print width ~104mm after margins)
  //  Chars:    56 — confirmed for Epson TM-T70, Citizen CT-S801
  //  Devices:  Epson TM-T70, Citizen CT-S801/S310II wide, Sewoo LK-D30W
  //            Used in hotel/fine-dining billing, full invoice printing
  //
  var _profile_w112 = {
    id:               'w112',
    label:            '112mm',
    physicalWidthMm:  112,
    isBuiltIn:        true,

    charWidth:        56,
    printableChars:   56,
    leftMarginChars:  0,
    rightMarginChars: 0,

    colItem:          34,
    colQty:           6,
    colAmt:           16,

    fontSizePx:       12,
    lineHeightEm:     1.2,
    bodyMarginPx:     4,
    fontFamily:       '"Courier New", Courier, monospace',

    pageWidthMicrons:  112000,
    pageHeightMicrons: null,
    pageNamedSize:     null,

    wrapLongItemNames: false,
    maxItemNameChars:  32,
  };

  //
  // ── A4 ───────────────────────────────────────────────────────────────────
  //  Physical: ISO A4 (210mm × 297mm)
  //  Chars:    80 — standard A4 at 10pt Courier, 1-inch margins
  //            Reduced to 72 with bodyMarginPx:16 to avoid edge clipping
  //  Devices:  Any laser/inkjet/PDF printer — desktop POS, cloud printing
  //  Note:     pageNamedSize: 'A4' — Electron uses the named size for
  //            @page CSS; pageWidthMicrons is informational only here.
  //            Height is fixed 297mm — use page breaks for long bills.
  //
  var _profile_a4 = {
    id:               'a4',
    label:            'A4',
    physicalWidthMm:  210,
    isBuiltIn:        true,

    charWidth:        72,
    printableChars:   72,
    leftMarginChars:  4,
    rightMarginChars: 4,

    colItem:          44,
    colQty:           8,
    colAmt:           20,

    fontSizePx:       13,
    lineHeightEm:     1.4,
    bodyMarginPx:     16,
    fontFamily:       '"Courier New", Courier, monospace',

    pageWidthMicrons:  210000,
    pageHeightMicrons: 297000,
    pageNamedSize:     'A4',

    wrapLongItemNames: false,
    maxItemNameChars:  44,
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL REGISTRY MAP
  //  Keyed by profile id for O(1) lookup.
  // ══════════════════════════════════════════════════════════════════════════

  var _registry = {
    w57:  _profile_w57,
    w58:  _profile_w58,
    w76:  _profile_w76,
    w80:  _profile_w80,
    w112: _profile_w112,
    a4:   _profile_a4,
  };

  // Custom user-defined profiles are stored here at runtime.
  // Keyed by a user-assigned id (must not collide with built-in ids).
  var _customProfiles = {};

  // ══════════════════════════════════════════════════════════════════════════
  //  DEFAULT PROFILE
  //  80mm is the global thermal receipt standard and the safe fallback.
  //  Indian deployments skewing 58mm can override via PrinterConfig in
  //  a future phase — but the registry default must be 80mm.
  // ══════════════════════════════════════════════════════════════════════════

  var _defaultId = 'w80';

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC REGISTRY METHODS
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * getById(id)
   *
   * Returns a frozen copy of the profile with the given id.
   * Searches built-in profiles first, then custom profiles.
   * Returns null if no profile matches.
   *
   * @param  {string} id  — profile id: 'w57' | 'w58' | 'w76' | 'w80' | 'w112' | 'a4'
   *                        or a custom user-defined id
   * @returns {object|null}
   */
  function getById(id) {
    if (!id || typeof id !== 'string') {
      console.warn('[WidthProfiles] getById() — invalid id:', id);
      return null;
    }
    var profile = _registry[id] || _customProfiles[id] || null;
    if (!profile) {
      console.warn('[WidthProfiles] getById() — no profile found for id:', id);
      return null;
    }
    // Return a shallow frozen copy — callers must not mutate registry entries
    return Object.freeze(Object.assign({}, profile));
  }

  /**
   * getDefault()
   *
   * Returns the default profile (80mm).
   * The default is the safe fallback when no profile is configured.
   *
   * @returns {object}  — frozen profile object
   */
  function getDefault() {
    return getById(_defaultId);
  }

  /**
   * getAll()
   *
   * Returns an array of all profiles (built-in + custom), each as a frozen
   * shallow copy. Useful for populating a Settings UI dropdown.
   *
   * Built-in profiles are returned first, in ascending physical width order.
   * Custom profiles follow.
   *
   * @returns {Array<object>}
   */
  function getAll() {
    var builtIn = Object.keys(_registry).map(function(id) {
      return Object.freeze(Object.assign({}, _registry[id]));
    });
    var custom = Object.keys(_customProfiles).map(function(id) {
      return Object.freeze(Object.assign({}, _customProfiles[id]));
    });
    return builtIn.concat(custom);
  }

  /**
   * getAllBuiltIn()
   *
   * Returns only the built-in profiles as frozen copies.
   * Convenience method for UI renderers that distinguish built-in vs custom.
   *
   * @returns {Array<object>}
   */
  function getAllBuiltIn() {
    return Object.keys(_registry).map(function(id) {
      return Object.freeze(Object.assign({}, _registry[id]));
    });
  }

  /**
   * getAllCustom()
   *
   * Returns only custom (user-defined) profiles.
   *
   * @returns {Array<object>}
   */
  function getAllCustom() {
    return Object.keys(_customProfiles).map(function(id) {
      return Object.freeze(Object.assign({}, _customProfiles[id]));
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CUSTOM PROFILE MANAGEMENT
  //  Supports Option B: Built-In Profiles + Custom User Profiles.
  //  Custom profiles are stored in-memory this session.
  //  Persistence (MongoDB) will be implemented in a future phase.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _validateCustomProfile(profile)
   *
   * Validates required fields before registering a custom profile.
   * Required: id, physicalWidthMm, charWidth, colItem, colQty, colAmt.
   * colItem + colQty + colAmt must equal charWidth.
   *
   * @param  {object} profile
   * @returns {{ valid: boolean, message: string }}
   */
  function _validateCustomProfile(profile) {
    if (!profile || typeof profile !== 'object') {
      return { valid: false, message: 'Profile must be an object.' };
    }
    if (!profile.id || typeof profile.id !== 'string') {
      return { valid: false, message: 'Profile must have a string id.' };
    }
    if (_registry[profile.id]) {
      return { valid: false, message: 'id "' + profile.id + '" is reserved for a built-in profile.' };
    }
    if (typeof profile.physicalWidthMm !== 'number' || profile.physicalWidthMm <= 0) {
      return { valid: false, message: 'physicalWidthMm must be a positive number.' };
    }
    if (typeof profile.charWidth !== 'number' || profile.charWidth <= 0) {
      return { valid: false, message: 'charWidth must be a positive number.' };
    }
    var colSum = (profile.colItem || 0) + (profile.colQty || 0) + (profile.colAmt || 0);
    if (colSum !== profile.charWidth) {
      return {
        valid: false,
        message: 'colItem + colQty + colAmt (' + colSum + ') must equal charWidth (' + profile.charWidth + ').',
      };
    }
    return { valid: true, message: '' };
  }

  /**
   * registerCustom(profile)
   *
   * Registers a custom (user-defined) width profile.
   * The profile must pass _validateCustomProfile() before being stored.
   * Custom profiles cannot override built-in ids.
   *
   * SaaS scalability note: At 10,000 restaurant scale, custom profile data
   * will be fetched from MongoDB per-tenant on login and loaded here via
   * registerCustom() calls. This function is the single injection point
   * for that flow — no other code change will be needed in this file.
   *
   * @param  {object} profile  — partial or full profile object; missing
   *                             optional fields fall back to w80 defaults
   * @returns {{ success: boolean, message: string }}
   */
  function registerCustom(profile) {
    var validation = _validateCustomProfile(profile);
    if (!validation.valid) {
      console.warn('[WidthProfiles] registerCustom() — validation failed:', validation.message);
      return { success: false, message: validation.message };
    }

    // Merge with w80 defaults so optional fields are always present
    var base = Object.assign({}, _registry['w80']);
    var merged = Object.assign(base, profile, { isBuiltIn: false });

    _customProfiles[merged.id] = merged;
    console.log('[WidthProfiles] registerCustom() — registered custom profile:', merged.id,
      '(' + merged.physicalWidthMm + 'mm, ' + merged.charWidth + ' chars)');
    return { success: true, message: 'Custom profile "' + merged.id + '" registered.' };
  }

  /**
   * removeCustom(id)
   *
   * Removes a custom profile by id.
   * Cannot remove built-in profiles.
   *
   * @param  {string} id
   * @returns {{ success: boolean, message: string }}
   */
  function removeCustom(id) {
    if (_registry[id]) {
      return { success: false, message: 'Cannot remove built-in profile "' + id + '".' };
    }
    if (!_customProfiles[id]) {
      return { success: false, message: 'Custom profile "' + id + '" not found.' };
    }
    delete _customProfiles[id];
    console.log('[WidthProfiles] removeCustom() — removed custom profile:', id);
    return { success: true, message: 'Custom profile "' + id + '" removed.' };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  UTILITY HELPERS
  //  Convenience lookups for future phase consumers.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * getByPhysicalWidth(mm)
   *
   * Returns the best-matching built-in profile for a given physical width.
   * Finds the profile whose physicalWidthMm is closest to the supplied value.
   * Useful when a printer reports its paper width as a raw millimetre number
   * rather than a canonical id.
   *
   * @param  {number} mm
   * @returns {object|null}
   */
  function getByPhysicalWidth(mm) {
    if (typeof mm !== 'number' || mm <= 0) return null;
    var ids = Object.keys(_registry);
    var best = null;
    var bestDiff = Infinity;
    for (var i = 0; i < ids.length; i++) {
      var p = _registry[ids[i]];
      var diff = Math.abs(p.physicalWidthMm - mm);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = p;
      }
    }
    return best ? Object.freeze(Object.assign({}, best)) : null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    return {
      phase:          '14',
      module:         'width-profiles',
      defaultId:      _defaultId,
      builtInCount:   Object.keys(_registry).length,
      customCount:    Object.keys(_customProfiles).length,
      builtInIds:     Object.keys(_registry),
      customIds:      Object.keys(_customProfiles),
      note:           'Registry loaded. No module consumes it yet — Phase 14 only.',
    };
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.WidthProfiles = {
    _phase:   '14',
    _module:  'width-profiles',

    // Core registry methods
    getById:            getById,
    getDefault:         getDefault,
    getAll:             getAll,
    getAllBuiltIn:       getAllBuiltIn,
    getAllCustom:        getAllCustom,

    // Custom profile management
    registerCustom:     registerCustom,
    removeCustom:       removeCustom,

    // Utility
    getByPhysicalWidth: getByPhysicalWidth,

    // Diagnostics
    status: status,
  };

  console.log('[WidthProfiles] ✅ Phase 14 loaded — Width Profile Registry active.',
    Object.keys(_registry).length + ' built-in profiles registered.',
    'Registry is passive — no module consumes it yet.');

}(window));