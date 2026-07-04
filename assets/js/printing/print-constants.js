// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/print-constants.js
//  TableFlow Native POS Printing — Phase 2 Foundation
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Centralized constant definitions for the new Native POS Printing System.
//  All print-related string keys, event names, queue states, and printer
//  type identifiers are defined here — single source of truth.
//
//  PHASE STATUS
//  ─────────────────────────────────────────────────────────────────────────
//  Phase 2: Foundation only. Defines constants. No integration, no execution.
//  Phase 3+: PrintService, PrinterEngine, and other modules will import from here.
//
//  CRITICAL RULES
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ This file must NOT integrate with localhost:5001
//  ✘ This file must NOT integrate with the Print Agent
//  ✘ This file must NOT be loaded by counter.html or dashboard.html yet
//  ✘ This file must NOT modify any existing printing behavior
//
//  LOAD ORDER (Future — Phase 3+)
//  ─────────────────────────────────────────────────────────────────────────
//    1. print-constants.js   ← this file (load first)
//    2. printer-config.js
//    3. print-service.js
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ─────────────────────────────────────────
  if (global.PRINT_CONSTANTS && global.PRINT_CONSTANTS._phase === '2') {
    console.log('[PrintConstants] Already loaded (Phase 2) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PRINTER TYPES
  //  Identifies the role / destination of a printer.
  //  Used by PrinterConfig and routing rules.
  // ══════════════════════════════════════════════════════════════════════════
  var PRINTER_TYPES = {
    BILL:     'bill',       // Customer-facing bill / receipt printer
    KOT:      'kot',        // Kitchen Order Ticket printer
    RECEIPT:  'receipt',    // General receipt printer (alternate billing)
    COUNTER:  'counter',    // Counter / POS-side duplicate printer
    LABEL:    'label',      // Label printer (future use)
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PRINT JOB TYPES
  //  Identifies the content type being sent to the printer.
  // ══════════════════════════════════════════════════════════════════════════
  var PRINT_JOB_TYPES = {
    BILL:         'bill',         // Standard customer bill
    KOT:          'kot',          // Kitchen order ticket
    REPRINT_BILL: 'reprint_bill', // Reprint of a previously printed bill
    REPRINT_KOT:  'reprint_kot',  // Reprint of a previously printed KOT
    TEST:         'test',         // Test page / printer health check
    REPORT:       'report',       // End-of-day or shift report (future)
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PRINT QUEUE STATES
  //  Lifecycle states for a job inside PrintQueue.
  // ══════════════════════════════════════════════════════════════════════════
  var QUEUE_STATES = {
    PENDING:    'pending',    // Job created, awaiting dispatch
    PROCESSING: 'processing', // Job handed to PrinterEngine
    SUCCESS:    'success',    // Job completed successfully
    FAILED:     'failed',     // Job failed; may be retried in a future phase
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PRINT EVENTS
  //  Canonical event name strings for the printer event system.
  //  These mirror the event architecture in printer-events.js (Electron side).
  //  Frontend emits/listens over eventBus using these keys.
  // ══════════════════════════════════════════════════════════════════════════
  var PRINT_EVENTS = {
    // Job lifecycle
    PRINT_REQUESTED:        'print:requested',
    PRINT_STARTED:          'print:started',
    PRINT_COMPLETED:        'print:completed',
    PRINT_FAILED:           'print:failed',
    PRINT_RENDERED:         'print:rendered',   // Content built, about to send
    PRINT_REPRINT:          'print:reprint',

    // Printer hardware lifecycle
    PRINTER_CONNECTED:      'printer:connected',
    PRINTER_DISCONNECTED:   'printer:disconnected',
    PRINTER_DISCOVERED:     'printer:discovered',
    PRINTER_LIST_UPDATED:   'printer:list_updated',
    PRINTER_ERROR:          'printer:error',

    // Queue events (Phase 3+)
    QUEUE_JOB_ADDED:        'print:queue:job_added',
    QUEUE_JOB_COMPLETED:    'print:queue:job_completed',
    QUEUE_JOB_FAILED:       'print:queue:job_failed',
    QUEUE_DRAINED:          'print:queue:drained',
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PRINTER PAPER WIDTHS
  //  Character widths for thermal receipt printers.
  //  Used by content generators to format output correctly.
  // ══════════════════════════════════════════════════════════════════════════
  var PAPER_WIDTHS = {
    W58:  32,   // 58mm thermal — 32 char width (KOT)
    W80:  40,   // 80mm thermal — 40 char width (Bill / Receipt)
    W112: 56,   // 112mm thermal — 56 char width (wide-format, future)
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PRINT ROUTING STRATEGIES
  //  How a print job is routed to a printer when multiple printers exist.
  // ══════════════════════════════════════════════════════════════════════════
  var ROUTING_STRATEGIES = {
    DIRECT:   'direct',   // Send to a specific named printer
    DEFAULT:  'default',  // Send to the OS default printer
    ROLE:     'role',     // Send to the printer assigned to a role (bill/kot/etc.)
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  ELECTRON IPC CHANNELS
  //  IPC channel names used between the frontend renderer and the Electron
  //  main process. Defined here so both sides use the same strings.
  //  (Phase 3+ will wire these into preload.js and main.js.)
  // ══════════════════════════════════════════════════════════════════════════
  var IPC_CHANNELS = {
    PRINT_BILL:              'print:bill',
    PRINT_KOT:               'print:kot',
    DISCOVER_PRINTERS:       'printer:discover',
    GET_PRINTER_LIST:        'printer:list',
    PRINT_TEST:              'print:test',
    PRINT_RESULT:            'print:result',        // Main → Renderer result
    PRINTER_STATUS_CHANGE:   'printer:status',      // Main → Renderer notification
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PHASE METADATA
  // ══════════════════════════════════════════════════════════════════════════
  var META = {
    phase:    '2',
    module:   'print-constants',
    version:  '2.0.0',
    loadedAt: null,   // Set at runtime below
  };

  META.loadedAt = Date.now();

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.PRINT_CONSTANTS = {
    _phase:            META.phase,
    _module:           META.module,
    _version:          META.version,
    _loadedAt:         META.loadedAt,

    PRINTER_TYPES:     PRINTER_TYPES,
    PRINT_JOB_TYPES:   PRINT_JOB_TYPES,
    QUEUE_STATES:      QUEUE_STATES,
    PRINT_EVENTS:      PRINT_EVENTS,
    PAPER_WIDTHS:      PAPER_WIDTHS,
    ROUTING_STRATEGIES: ROUTING_STRATEGIES,
    IPC_CHANNELS:      IPC_CHANNELS,
  };

  console.log('[PrintConstants] ✅ Phase 2 foundation loaded — constants defined, no integration active.');

}(window));
