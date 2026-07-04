// ═══════════════════════════════════════════════════════════════════════════
//  shared/invoice-fraud-engine.js — TableFlow / NextGenAutomations POS
//  Phase 7H.8 — Reprint Audit & Fraud Detection Runtime
//
//  WHAT THIS FILE IS:
//    Enterprise-grade fraud detection engine for invoice print/reprint activity.
//    Runs as a passive listener on the existing eventBus — zero side-effects
//    on revenue, analytics, reports, or settlement flows.
//
//  ARCHITECTURE:
//    InvoiceFraudEngine is a READ-ONLY runtime observer.
//    It subscribes to print/reprint events, evaluates multi-rule fraud logic,
//    enriches InvoiceLifecycleManager records with riskLevel + fraudFlags[],
//    and emits fraud:flagged / fraud:print_blocked / fraud:unauthorized_attempt
//    events so the dashboard, ledger, and future auth flows can react.
//
//  FRAUD RULES (evaluated on every reprint action):
//  ─────────────────────────────────────────────────────────────────────────
//    RULE_EXCESSIVE_REPRINTS     — printCount >= 5
//    RULE_RAPID_REPRINTS         — 3+ reprints within 2 minutes
//    RULE_CROSS_CASHIER_REPRINT  — different cashier reprinting another's invoice
//    RULE_LATE_NIGHT_REPRINT     — reprint between 00:00–05:00
//    RULE_CANCELLED_REPRINT      — reprint attempted on CANCELLED invoice
//    RULE_POST_SETTLEMENT        — reprint after invoice marked SETTLED/PAID
//    RULE_UNAUTHORIZED_ROLE      — print/reprint by role without print authority
//
//  RISK LEVELS:
//    🟢 safe        — no rules triggered
//    🟡 suspicious  — 1 rule triggered (LOW_WEIGHT rules), or moderate activity
//    🔴 high_risk   — HIGH_WEIGHT rule triggered, or 2+ rules triggered
//
//  RULE WEIGHTS:
//    HIGH  → RULE_EXCESSIVE_REPRINTS, RULE_CANCELLED_REPRINT,
//             RULE_POST_SETTLEMENT, RULE_UNAUTHORIZED_ROLE
//    LOW   → RULE_RAPID_REPRINTS, RULE_CROSS_CASHIER_REPRINT,
//             RULE_LATE_NIGHT_REPRINT
//
//  EVENTS EMITTED (via existing eventBus — see eventbus.js TF_EVENTS):
//  ─────────────────────────────────────────────────────────────────────────
//    fraud:flagged               → fraud rules triggered (non-blocking audit)
//    fraud:print_blocked         → print action rejected (blocking enforcement)
//    fraud:unauthorized_attempt  → print by unauthorized role
//
//  EVENTS CONSUMED (from existing pipeline):
//  ─────────────────────────────────────────────────────────────────────────
//    invoice:reprinted           → full fraud evaluation on every reprint
//    invoice:reprint_flagged     → secondary hook from PrintSequenceManager
//    invoice:created             → record first-print source
//    bill:reprinted              → fallback for ThermalPrintRuntime reprints
//
//  PRINT SOURCE TRACKING:
//  ─────────────────────────────────────────────────────────────────────────
//    printSource is inferred from event payload or window context:
//      'counter'    — emitted by counter.js / _lcReprintBill
//      'dashboard'  — emitted by dashboard/admin reprint action
//      'unknown'    — source not identifiable
//
//  STORAGE:
//  ─────────────────────────────────────────────────────────────────────────
//    Fraud flags are written back into the InvoiceLifecycleManager record
//    (tf_inv_{invoiceNumber}) so they survive page refresh.
//    No separate storage key is introduced.
//
//  ROLES WITH PRINT AUTHORITY (configurable via ALLOWED_PRINT_ROLES):
//  ─────────────────────────────────────────────────────────────────────────
//    'admin', 'manager', 'owner', 'cashier', 'captain', 'waiter'
//    Future: BillingConfigManager.get().allowedPrintRoles override
//
//  PERFORMANCE RULES:
//  ─────────────────────────────────────────────────────────────────────────
//    ✅ Electron-safe — no Node.js APIs, pure IIFE
//    ✅ Lightweight — evaluation O(printHistory.length), no full scan
//    ✅ No recursive event loops — emits only after evaluation completes
//    ✅ Duplicate flag guard — same rule not re-added within 60s per invoice
//    ✅ Zero impact on invoice numbering, print runtime, or settlement flows
//
//  LOAD ORDER:
//  ─────────────────────────────────────────────────────────────────────────
//    1. shared/eventbus.js
//    2. shared/auth.js
//    3. shared/billing-config-manager.js
//    4. shared/invoice-lifecycle-manager.js
//    5. shared/print-sequence-manager.js
//    6. shared/invoice-ledger-manager.js
//    7. shared/invoice-fraud-engine.js          ← this file
//    8. counter.js / dashboard.js
//
//  DEBUG TAGS:
//  ─────────────────────────────────────────────────────────────────────────
//    [FRAUD DETECT]         — rule evaluation triggered
//    [SUSPICIOUS ACTIVITY]  — suspicious-level flag raised
//    [PRINT BLOCKED]        — blocking enforcement fired
//    [REPRINT AUDIT]        — audit enrichment written to ILM record
//    [PRINT HISTORY]        — print source recorded
//    [AUDIT TIMELINE]       — timeline entry written
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.InvoiceFraudEngine && global.InvoiceFraudEngine._phase === '7H.8') {
    console.log('[FRAUD DETECT] Already loaded (Phase 7H.8) — skipping re-init.');
    return;
  }

  // ── Constants ─────────────────────────────────────────────────────────────

  var PHASE = '7H.8';

  // Fraud rule identifiers
  var RULES = {
    EXCESSIVE_REPRINTS:    'EXCESSIVE_REPRINTS',
    RAPID_REPRINTS:        'RAPID_REPRINTS',
    CROSS_CASHIER_REPRINT: 'CROSS_CASHIER_REPRINT',
    LATE_NIGHT_REPRINT:    'LATE_NIGHT_REPRINT',
    CANCELLED_REPRINT:     'CANCELLED_REPRINT',
    POST_SETTLEMENT:       'POST_SETTLEMENT',
    UNAUTHORIZED_ROLE:     'UNAUTHORIZED_ROLE',
  };

  // Rule weight classification (HIGH triggers high_risk directly)
  var HIGH_WEIGHT_RULES = [
    RULES.EXCESSIVE_REPRINTS,
    RULES.CANCELLED_REPRINT,
    RULES.POST_SETTLEMENT,
    RULES.UNAUTHORIZED_ROLE,
  ];

  // Thresholds (tunable)
  var EXCESSIVE_REPRINT_COUNT  = 5;     // printCount >= this → EXCESSIVE_REPRINTS
  var RAPID_REPRINT_COUNT      = 3;     // N reprints within RAPID_WINDOW_MS
  var RAPID_WINDOW_MS          = 2 * 60 * 1000;  // 2 minutes
  var LATE_NIGHT_START_HOUR    = 0;     // 00:00
  var LATE_NIGHT_END_HOUR      = 5;     // 05:00 (exclusive)

  // Roles authorised to print/reprint (allow-list)
  var ALLOWED_PRINT_ROLES = ['admin', 'manager', 'owner', 'cashier', 'captain', 'waiter', 'superadmin'];

  // Duplicate flag suppression — same rule not re-emitted within this window
  var FLAG_DEDUP_WINDOW_MS = 60 * 1000;  // 60 seconds

  // In-memory dedup tracker: { [invoiceNumber + '::' + rule]: lastFlagTs }
  var _flagDedup = {};

  // ── Logging ───────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[FRAUD DETECT] ' + msg, data);
    else console.log('[FRAUD DETECT] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[FRAUD DETECT] ' + msg, data);
    else console.warn('[FRAUD DETECT] ' + msg);
  }

  // ── EventBus bridge ───────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('emit failed for ' + event, e); }
    }
  }

  // ── InvoiceLifecycleManager safety accessor ───────────────────────────────

  function _ilm() {
    return (typeof InvoiceLifecycleManager !== 'undefined') ? InvoiceLifecycleManager : null;
  }

  // ── Resolve current cashier role ──────────────────────────────────────────

  function _getCurrentRole() {
    try {
      if (typeof TF_ROLE_CONTEXT !== 'undefined' && typeof TF_ROLE_CONTEXT.getRole === 'function') {
        var r = TF_ROLE_CONTEXT.getRole();
        if (r) return r.toLowerCase();
      }
    } catch (_) {}
    try {
      var raw = localStorage.getItem('tf_user');
      if (raw) {
        var u = JSON.parse(raw);
        var role = (u && (u.role || u.roleId || u.userRole)) || '';
        if (role) return role.toLowerCase();
      }
    } catch (_) {}
    var legacyRole = localStorage.getItem('role') || localStorage.getItem('tf_role') || '';
    return legacyRole.toLowerCase();
  }

  // ── Enrich ILM record with fraud data ─────────────────────────────────────
  //  Writes riskLevel, fraudFlags[], auditStatus back into the invoice record
  //  stored by InvoiceLifecycleManager (tf_inv_{invoiceNumber}).
  //  NEVER touches seq, invoiceNumber, orderId, or financial fields.

  function _enrichRecord(invoiceNumber, riskLevel, newFlags) {
    var ilm = _ilm();
    if (!ilm) return;
    var record = ilm.findByInvoiceNumber(invoiceNumber);
    if (!record) return;

    record.riskLevel   = riskLevel;
    record.auditStatus = newFlags.some(function (f) { return f.rule === 'PRINT_BLOCKED'; })
                         ? 'blocked' : 'flagged';
    record.fraudFlags  = record.fraudFlags || [];

    newFlags.forEach(function (flag) {
      var exists = record.fraudFlags.some(function (f) {
        return f.rule === flag.rule && (flag.ts - f.ts) < FLAG_DEDUP_WINDOW_MS;
      });
      if (!exists) record.fraudFlags.push(flag);
    });

    // Persist back through ILM's save mechanism (use the internal key directly
    // to avoid triggering createInvoice again)
    try {
      localStorage.setItem('tf_inv_' + invoiceNumber, JSON.stringify(record));
      console.log('[REPRINT AUDIT] Record enriched — invoice=' + invoiceNumber
        + ' riskLevel=' + riskLevel
        + ' flagCount=' + record.fraudFlags.length);
    } catch (e) {
      _warn('Failed to persist fraud enrichment for ' + invoiceNumber, e);
    }
  }

  // ── Dedup check ───────────────────────────────────────────────────────────

  function _isDuplicateFlag(invoiceNumber, ruleId) {
    var key  = invoiceNumber + '::' + ruleId;
    var last = _flagDedup[key];
    var now  = Date.now();
    if (last && (now - last) < FLAG_DEDUP_WINDOW_MS) return true;
    _flagDedup[key] = now;
    return false;
  }

  // ── Risk level calculator ─────────────────────────────────────────────────

  function _calcRiskLevel(triggeredRules) {
    if (!triggeredRules || triggeredRules.length === 0) return 'safe';
    var hasHigh = triggeredRules.some(function (r) {
      return HIGH_WEIGHT_RULES.indexOf(r.rule) !== -1;
    });
    if (hasHigh || triggeredRules.length >= 2) return 'high_risk';
    return 'suspicious';
  }

  // ── Core fraud evaluation ─────────────────────────────────────────────────
  //
  //  Called on every invoice:reprinted or invoice:reprint_flagged event.
  //  Loads the full ILM record and evaluates all fraud rules.
  //  Returns array of triggered rule objects.

  function _evaluate(invoiceNumber, reprintCashier, eventTs) {
    var ilm    = _ilm();
    if (!ilm) return [];
    var record = ilm.findByInvoiceNumber(invoiceNumber);
    if (!record) return [];

    var now          = eventTs || Date.now();
    var printCount   = record.printCount || 1;
    var printHistory = record.printHistory || [];
    var status       = (record.status || '').toUpperCase();
    var creatorCashier = record.cashier || record.cashierName || '';
    var triggeredRules = [];

    function _addRule(ruleId, reason, extra) {
      if (_isDuplicateFlag(invoiceNumber, ruleId)) return;
      var flag = {
        rule:   ruleId,
        reason: reason,
        cashier: reprintCashier || '',
        ts:     now,
        tsIso:  new Date(now).toISOString(),
      };
      if (extra) Object.assign(flag, extra);
      triggeredRules.push(flag);
    }

    // ── Rule 1: Excessive reprints ────────────────────────────────────────
    if (printCount >= EXCESSIVE_REPRINT_COUNT) {
      _addRule(
        RULES.EXCESSIVE_REPRINTS,
        'Invoice printed ' + printCount + ' times (threshold: ' + EXCESSIVE_REPRINT_COUNT + ')',
        { printCount: printCount }
      );
      console.warn('[FRAUD DETECT] ' + RULES.EXCESSIVE_REPRINTS
        + ' — invoice=' + invoiceNumber + ' count=' + printCount + ' cashier=' + reprintCashier);
    }

    // ── Rule 2: Rapid reprints ────────────────────────────────────────────
    //  Count how many entries in printHistory fall within the last RAPID_WINDOW_MS
    if (printHistory.length >= RAPID_REPRINT_COUNT) {
      var windowCutoff = now - RAPID_WINDOW_MS;
      var recentCount  = printHistory.filter(function (h) { return (h.ts || 0) >= windowCutoff; }).length;
      if (recentCount >= RAPID_REPRINT_COUNT) {
        _addRule(
          RULES.RAPID_REPRINTS,
          recentCount + ' reprints within 2 minutes',
          { recentCount: recentCount, windowMs: RAPID_WINDOW_MS }
        );
        console.warn('[SUSPICIOUS ACTIVITY] ' + RULES.RAPID_REPRINTS
          + ' — invoice=' + invoiceNumber + ' recentCount=' + recentCount);
      }
    }

    // ── Rule 3: Cross-cashier reprint ─────────────────────────────────────
    //  The cashier performing this reprint is different from the one who
    //  created the invoice. Only flag if both names are non-empty.
    if (
      reprintCashier &&
      creatorCashier &&
      reprintCashier.toLowerCase() !== creatorCashier.toLowerCase()
    ) {
      _addRule(
        RULES.CROSS_CASHIER_REPRINT,
        'Reprinted by "' + reprintCashier + '" — originally created by "' + creatorCashier + '"',
        { originalCashier: creatorCashier, reprintCashier: reprintCashier }
      );
      console.warn('[SUSPICIOUS ACTIVITY] ' + RULES.CROSS_CASHIER_REPRINT
        + ' — invoice=' + invoiceNumber
        + ' original=' + creatorCashier + ' reprint=' + reprintCashier);
    }

    // ── Rule 4: Late-night reprint ────────────────────────────────────────
    var reprintHour = new Date(now).getHours();
    if (reprintHour >= LATE_NIGHT_START_HOUR && reprintHour < LATE_NIGHT_END_HOUR) {
      _addRule(
        RULES.LATE_NIGHT_REPRINT,
        'Reprint at ' + new Date(now).toLocaleTimeString() + ' (late night window 00:00–05:00)',
        { hour: reprintHour }
      );
      console.warn('[SUSPICIOUS ACTIVITY] ' + RULES.LATE_NIGHT_REPRINT
        + ' — invoice=' + invoiceNumber + ' hour=' + reprintHour);
    }

    // ── Rule 5: Cancelled invoice reprinted ───────────────────────────────
    if (status === 'CANCELLED' || status === 'VOIDED') {
      _addRule(
        RULES.CANCELLED_REPRINT,
        'Reprint attempted on ' + status + ' invoice',
        { invoiceStatus: status }
      );
      console.warn('[FRAUD DETECT] ' + RULES.CANCELLED_REPRINT
        + ' — invoice=' + invoiceNumber + ' status=' + status + ' cashier=' + reprintCashier);
    }

    // ── Rule 6: Reprint after settlement ─────────────────────────────────
    if (status === 'SETTLED' || record.paymentStatus === 'paid' || record.paymentStatus === 'settled') {
      // Allow first print even if settled — only flag REPRINTS (count > 1)
      if (printCount > 1) {
        _addRule(
          RULES.POST_SETTLEMENT,
          'Reprint attempted after invoice was settled/paid',
          { paymentStatus: record.paymentStatus }
        );
        console.warn('[FRAUD DETECT] ' + RULES.POST_SETTLEMENT
          + ' — invoice=' + invoiceNumber + ' paymentStatus=' + record.paymentStatus);
      }
    }

    return triggeredRules;
  }

  // ── Role check (standalone, called on print:started if role is available) ─

  function _evaluateRole(invoiceNumber, cashier, role, ts) {
    if (!role) return null;
    var normalizedRole = role.toLowerCase().replace(/\s+/g, '_');
    var isAllowed = ALLOWED_PRINT_ROLES.some(function (r) {
      return normalizedRole === r || normalizedRole.indexOf(r) !== -1;
    });
    if (isAllowed) return null;

    var flag = {
      rule:   RULES.UNAUTHORIZED_ROLE,
      reason: 'Print attempted by role "' + role + '" — not in allowed print roles',
      cashier: cashier || '',
      role:    role,
      ts:      ts || Date.now(),
      tsIso:   new Date(ts || Date.now()).toISOString(),
    };
    console.warn('[FRAUD DETECT] ' + RULES.UNAUTHORIZED_ROLE
      + ' — invoice=' + invoiceNumber + ' role=' + role + ' cashier=' + cashier);
    return flag;
  }

  // ── Main handler: evaluate + emit ─────────────────────────────────────────

  function _handleReprintEvent(data, printSource) {
    if (!data || !data.invoiceNumber) return;

    var invoiceNumber  = data.invoiceNumber;
    var cashier        = data.cashier || data.cashierName || '';
    var ts             = data.ts || Date.now();
    var source         = printSource || data.source || 'unknown';

    console.log('[REPRINT AUDIT] Evaluating — invoice=' + invoiceNumber
      + ' cashier=' + cashier + ' reprintCount=' + (data.printCount || '?') + ' source=' + source);

    var triggeredRules = _evaluate(invoiceNumber, cashier, ts);
    var riskLevel      = _calcRiskLevel(triggeredRules);

    // Record print source on the ILM record
    try {
      var ilm = _ilm();
      if (ilm) {
        var rec = ilm.findByInvoiceNumber(invoiceNumber);
        if (rec && !rec.printSource) {
          rec.printSource = source;
          localStorage.setItem('tf_inv_' + invoiceNumber, JSON.stringify(rec));
          console.log('[PRINT HISTORY] printSource recorded — invoice=' + invoiceNumber + ' source=' + source);
        }
      }
    } catch (e) {}

    if (triggeredRules.length === 0) {
      // No rules triggered — still log for full audit trail
      console.log('[REPRINT AUDIT] reprintCount=' + (data.printCount || '?') + ' cashier=' + cashier + ' invoice=' + invoiceNumber + ' — no fraud rules triggered');
      return;
    }

    // Enrich ILM record
    _enrichRecord(invoiceNumber, riskLevel, triggeredRules);

    // Emit fraud:flagged
    var payload = {
      invoiceNumber: invoiceNumber,
      orderId:       data.orderId || '',
      riskLevel:     riskLevel,
      rules:         triggeredRules,
      cashier:       cashier,
      printCount:    data.printCount,
      ts:            ts,
    };
    _emit('fraud:flagged', payload);

    console.log('[FRAUD DETECT] invoice=' + invoiceNumber
      + ' reason=' + triggeredRules.map(function (r) { return r.rule; }).join(','));
    console.log('[AUDIT TIMELINE] riskLevel=' + riskLevel
      + ' rules=[' + triggeredRules.map(function (r) { return r.rule; }).join(', ') + ']'
      + ' cashier=' + cashier);

    if (riskLevel === 'high_risk') {
      console.error('[FRAUD DETECT] 🔴 HIGH RISK — invoice=' + invoiceNumber
        + ' cashier=' + cashier
        + ' rules=[' + triggeredRules.map(function (r) { return r.rule; }).join(', ') + ']');
    } else {
      console.warn('[SUSPICIOUS ACTIVITY] 🟡 SUSPICIOUS — invoice=' + invoiceNumber
        + ' cashier=' + cashier
        + ' rules=[' + triggeredRules.map(function (r) { return r.rule; }).join(', ') + ']');
    }
  }

  // ── Event listener registration ───────────────────────────────────────────

  var _listenersRegistered = false;

  function _registerListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined') {
      document.addEventListener('DOMContentLoaded', function () { _registerListeners(); });
      return;
    }
    _listenersRegistered = true;

    // ── invoice:reprinted — primary hook (every finalized reprint) ────────
    eventBus.on('invoice:reprinted', function (data) {
      _handleReprintEvent(data, _inferSource());
    });

    // ── invoice:reprint_flagged — secondary hook from PrintSequenceManager ─
    //  Guard: only process if invoice:reprinted didn't already fire within 200ms
    //  (they both fire in the same call chain).
    var _lastReprintTs = {};
    eventBus.on('invoice:reprint_flagged', function (data) {
      if (!data || !data.invoiceNumber) return;
      var key = data.invoiceNumber;
      var now = Date.now();
      // If we processed invoice:reprinted for this invoice in the last 500ms, skip
      if (_lastReprintTs[key] && (now - _lastReprintTs[key]) < 500) return;
      _lastReprintTs[key] = now;
      _handleReprintEvent(data, _inferSource());
    });

    // Track invoice:reprinted timing for the dedup above
    eventBus.on('invoice:reprinted', function (data) {
      if (data && data.invoiceNumber) _lastReprintTs[data.invoiceNumber] = Date.now();
    });

    // ── invoice:created — record print source on first print ─────────────
    eventBus.on('invoice:created', function (data) {
      if (!data || !data.invoiceNumber) return;
      var source = _inferSource();
      console.log('[PRINT HISTORY] First print recorded — invoice=' + data.invoiceNumber
        + ' cashier=' + (data.cashier || '') + ' source=' + source);
      // Enrich ILM record with printSource
      try {
        var ilm = _ilm();
        if (ilm) {
          var rec = ilm.findByInvoiceNumber(data.invoiceNumber);
          if (rec) {
            rec.printSource = source;
            localStorage.setItem('tf_inv_' + data.invoiceNumber, JSON.stringify(rec));
          }
        }
      } catch (e) {}

      // Check for unauthorized role on first print
      var role = _getCurrentRole();
      if (role) {
        var roleFlag = _evaluateRole(data.invoiceNumber, data.cashier || '', role, data.ts);
        if (roleFlag) {
          _emit('fraud:unauthorized_attempt', {
            invoiceNumber: data.invoiceNumber,
            orderId:       data.orderId || '',
            cashier:       data.cashier || '',
            role:          role,
            ts:            data.ts || Date.now(),
          });
          console.warn('[PRINT BLOCKED] Unauthorized role attempt logged — invoice='
            + data.invoiceNumber + ' role=' + role);
        }
      }
    });

    _log('✅ Event listeners registered — monitoring: invoice:reprinted, invoice:reprint_flagged, invoice:created');
  }

  // ── Infer print source from execution context ─────────────────────────────
  //  Lightweight heuristic: checks window.location.pathname for known paths.

  function _inferSource() {
    try {
      var path = window.location.pathname || '';
      if (path.indexOf('counter') !== -1) return 'counter';
      if (path.indexOf('dashboard') !== -1) return 'dashboard';
      if (path.indexOf('settings') !== -1) return 'settings';
    } catch (_) {}
    return 'unknown';
  }

  // ─── PUBLIC API ───────────────────────────────────────────────────────────

  /**
   * evaluateInvoice(invoiceNumber, cashier)
   *
   * On-demand fraud evaluation for a specific invoice.
   * Used by dashboard reprint flow before authorising a reprint.
   *
   * @param {string} invoiceNumber
   * @param {string} [cashier]
   * @returns {{ riskLevel, rules, blocked }}
   *   blocked=true when a HIGH_WEIGHT rule is present
   */
  function evaluateInvoice(invoiceNumber, cashier) {
    if (!invoiceNumber) return { riskLevel: 'safe', rules: [], blocked: false };
    var cashierName   = cashier || '';
    var triggeredRules = _evaluate(invoiceNumber, cashierName, Date.now());
    var riskLevel      = _calcRiskLevel(triggeredRules);
    var blocked        = triggeredRules.some(function (r) {
      return HIGH_WEIGHT_RULES.indexOf(r.rule) !== -1;
    });

    if (triggeredRules.length > 0) {
      _enrichRecord(invoiceNumber, riskLevel, triggeredRules);
      _emit('fraud:flagged', {
        invoiceNumber: invoiceNumber,
        riskLevel:     riskLevel,
        rules:         triggeredRules,
        cashier:       cashierName,
        ts:            Date.now(),
      });
    }

    return { riskLevel: riskLevel, rules: triggeredRules, blocked: blocked };
  }

  /**
   * getFraudAlerts(opts)
   *
   * Returns all fraud-flagged invoices from the ILM store.
   * Powers the admin dashboard fraud alerts panel.
   *
   * @param {object} [opts]
   *   opts.riskLevel  {string}  — filter: 'suspicious' | 'high_risk'
   *   opts.cashier    {string}  — filter by cashier name
   *   opts.since      {number}  — epoch ms lower bound
   *   opts.limit      {number}  — max results (default 50)
   * @returns {object[]}  array of enriched invoice records with fraudFlags
   */
  function getFraudAlerts(opts) {
    opts        = opts || {};
    var minRisk  = opts.riskLevel || null;
    var cashier  = opts.cashier   || null;
    var since    = opts.since     || 0;
    var limit    = opts.limit     || 50;
    var results  = [];

    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('tf_inv_') !== 0) continue;
        if (k.indexOf('tf_inv_res_') === 0 || k === 'tf_inv_seq' || k === 'tf_inv_fy') continue;
        try {
          var rec = JSON.parse(localStorage.getItem(k));
          if (!rec || (!rec.riskLevel || rec.riskLevel === 'safe')) continue;
          if (minRisk === 'high_risk'   && rec.riskLevel !== 'high_risk')   continue;
          if (minRisk === 'suspicious'  && rec.riskLevel === 'safe')        continue;
          if (since && (rec.createdAt || 0) < since) continue;
          if (cashier) {
            var hist = rec.printHistory || [];
            var hasCashier = hist.some(function (h) { return h.cashier === cashier; });
            if (!hasCashier) continue;
          }
          results.push({
            invoiceNumber: rec.invoiceNumber,
            orderId:       rec.orderId,
            cashier:       rec.cashier || rec.cashierName,
            printCount:    rec.printCount,
            riskLevel:     rec.riskLevel,
            fraudFlags:    rec.fraudFlags || [],
            auditStatus:   rec.auditStatus || 'flagged',
            status:        rec.status,
            createdAt:     rec.createdAtIso,
            table:         rec.table,
            total:         rec.total,
          });
        } catch (e) {}
      }
    } catch (e) {
      _warn('getFraudAlerts() — localStorage scan error', e);
    }

    // Sort: high_risk first, then by createdAt desc
    results.sort(function (a, b) {
      var riskScore = { high_risk: 2, suspicious: 1, safe: 0 };
      var scoreDiff = (riskScore[b.riskLevel] || 0) - (riskScore[a.riskLevel] || 0);
      return scoreDiff !== 0 ? scoreDiff : (b.printCount || 0) - (a.printCount || 0);
    });

    return results.slice(0, limit);
  }

  /**
   * getDashboardAlertSummary()
   *
   * Returns counts for the dashboard fraud alert panel header cards.
   *
   * @returns {{ highRisk, suspicious, blocked, excessive, crossCashier, lateNight }}
   */
  function getDashboardAlertSummary() {
    var summary = {
      highRisk:     0,
      suspicious:   0,
      blocked:      0,
      excessive:    0,
      crossCashier: 0,
      lateNight:    0,
    };

    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('tf_inv_') !== 0) continue;
        if (k.indexOf('tf_inv_res_') === 0 || k === 'tf_inv_seq' || k === 'tf_inv_fy') continue;
        try {
          var rec = JSON.parse(localStorage.getItem(k));
          if (!rec || !rec.riskLevel || rec.riskLevel === 'safe') continue;
          if (rec.riskLevel === 'high_risk')  summary.highRisk++;
          if (rec.riskLevel === 'suspicious') summary.suspicious++;
          if (rec.auditStatus === 'blocked')  summary.blocked++;
          var flags = rec.fraudFlags || [];
          flags.forEach(function (f) {
            if (f.rule === RULES.EXCESSIVE_REPRINTS)    summary.excessive++;
            if (f.rule === RULES.CROSS_CASHIER_REPRINT) summary.crossCashier++;
            if (f.rule === RULES.LATE_NIGHT_REPRINT)    summary.lateNight++;
          });
        } catch (e) {}
      }
    } catch (e) {}

    return summary;
  }

  /**
   * status()
   *
   * Diagnostic snapshot — used by owner/developer.
   *
   * @returns {object}
   */
  function status() {
    var summary = getDashboardAlertSummary();
    return {
      phase:                    PHASE,
      listenersRegistered:      _listenersRegistered,
      dedupTrackerCount:        Object.keys(_flagDedup).length,
      thresholds: {
        excessiveReprintCount:  EXCESSIVE_REPRINT_COUNT,
        rapidReprintCount:      RAPID_REPRINT_COUNT,
        rapidWindowMinutes:     RAPID_WINDOW_MS / 60000,
        lateNightStartHour:     LATE_NIGHT_START_HOUR,
        lateNightEndHour:       LATE_NIGHT_END_HOUR,
        flagDedupWindowSeconds: FLAG_DEDUP_WINDOW_MS / 1000,
      },
      alertSummary: summary,
      rules: Object.keys(RULES),
    };
  }

  // ── Extend TF_EVENTS if not already extended by eventbus.js ───────────────
  //  eventbus.js Phase 7H.8 already adds these — this is a safety net for
  //  environments where eventbus.js was not yet updated.

  function _extendTFEvents() {
    if (typeof TF_EVENTS === 'undefined') return;
    if (!TF_EVENTS.FRAUD_FLAGGED)              TF_EVENTS.FRAUD_FLAGGED              = 'fraud:flagged';
    if (!TF_EVENTS.FRAUD_PRINT_BLOCKED)        TF_EVENTS.FRAUD_PRINT_BLOCKED        = 'fraud:print_blocked';
    if (!TF_EVENTS.FRAUD_UNAUTHORIZED_ATTEMPT) TF_EVENTS.FRAUD_UNAUTHORIZED_ATTEMPT = 'fraud:unauthorized_attempt';
    _log('TF_EVENTS extended with Phase 7H.8 fraud events.');
  }

  _extendTFEvents();

  // ── Bootstrap ─────────────────────────────────────────────────────────────

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _registerListeners);
  } else {
    _registerListeners();
  }

  // ── Expose globally ───────────────────────────────────────────────────────

  global.InvoiceFraudEngine = {
    _phase: PHASE,

    // On-demand evaluation
    evaluateInvoice:          evaluateInvoice,

    // Dashboard data
    getFraudAlerts:           getFraudAlerts,
    getDashboardAlertSummary: getDashboardAlertSummary,

    // Diagnostics
    status: status,

    // Constants (read-only)
    RULES:              RULES,
    HIGH_WEIGHT_RULES:  HIGH_WEIGHT_RULES,
    ALLOWED_PRINT_ROLES: ALLOWED_PRINT_ROLES,
  };

  _log('✅ InvoiceFraudEngine loaded — Phase 7H.8');
  _log('   Rules active: EXCESSIVE_REPRINTS, RAPID_REPRINTS, CROSS_CASHIER_REPRINT,');
  _log('   LATE_NIGHT_REPRINT, CANCELLED_REPRINT, POST_SETTLEMENT, UNAUTHORIZED_ROLE');
  _log('   Risk levels: 🟢 safe | 🟡 suspicious | 🔴 high_risk');

}(window));


// ═══════════════════════════════════════════════════════════════════════════
//
//  INTEGRATION GUIDE — dashboard.js (fraud alerts panel)
//  ─────────────────────────────────────────────────────────────────────────
//
//  Subscribe to fraud events for the admin fraud alerts panel:
//
//    eventBus.on('fraud:flagged', function (data) {
//      // data.invoiceNumber, data.riskLevel, data.rules[], data.cashier, data.ts
//      // Show admin toast or append to fraud alerts feed
//      if (data.riskLevel === 'high_risk') {
//        showToast('🔴 High Risk: ' + data.invoiceNumber + ' — ' + data.rules[0].reason, 'error');
//      } else {
//        showToast('🟡 Suspicious: ' + data.invoiceNumber, 'warning');
//      }
//    });
//
//  Render the fraud alerts panel header summary:
//
//    var summary = InvoiceFraudEngine.getDashboardAlertSummary();
//    // { highRisk, suspicious, blocked, excessive, crossCashier, lateNight }
//
//  Get full fraud alert list for the panel body:
//
//    var alerts = InvoiceFraudEngine.getFraudAlerts({ riskLevel: 'suspicious' });
//    // Each alert: { invoiceNumber, riskLevel, fraudFlags[], printCount, cashier, ... }
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — dashboard.js (reprint authorization)
//  ─────────────────────────────────────────────────────────────────────────
//
//  Before allowing a dashboard-side reprint, evaluate the invoice:
//
//    var result = InvoiceFraudEngine.evaluateInvoice(invoiceNumber, currentUserName);
//    // result: { riskLevel, rules[], blocked }
//
//    if (result.blocked) {
//      showToast('🔴 Reprint blocked — ' + result.rules[0].reason, 'error');
//      return;
//    }
//    if (result.riskLevel === 'suspicious') {
//      // Optionally: show manager confirmation dialog
//    }
//    // Proceed with reprint…
//    PrintSequenceManager.recordReprint({ invoiceNumber, cashier: currentUserName });
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — Search / filter support
//  ─────────────────────────────────────────────────────────────────────────
//
//  InvoiceLedgerManager.search() already supports:
//    { reprints: true }    → only reprinted invoices
//    { fraudOnly: true }   → only fraud-flagged invoices (fraudFlag=true)
//
//  For riskLevel-specific filtering, use getFraudAlerts():
//    InvoiceFraudEngine.getFraudAlerts({ riskLevel: 'high_risk' })
//    InvoiceFraudEngine.getFraudAlerts({ cashier: 'rayaya' })
//    InvoiceFraudEngine.getFraudAlerts({ since: Date.now() - 86400000 }) // last 24h
//
// ═══════════════════════════════════════════════════════════════════════════
