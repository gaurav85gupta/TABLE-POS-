// ═══════════════════════════════════════════════════════════════════════════
//  shared/activity-logger.js — NextGenAutomations POS
//  Phase 7F.3.7 — Staff Activity Logs (foundation)
//  Phase 7F.7   — Enterprise Activity Logging System (extended)
//
//  7F.7 ADDITIONS (extends 7F.3.7 without breaking existing callers):
//    7F.7.1 — Core Activity Logger Foundation
//             Extended log structure: activityId, scope, restaurantId, roleId,
//             sessionId, deviceId, severity, module, eventType, runtimeTarget
//    7F.7.2 — Authentication & Security Logging
//             logLogin(), logLogout(), logFailedLogin(), logSessionExpired(),
//             logForcedLogout(), logPermissionViolation(), logSuspiciousActivity()
//    7F.7.3 — Staff Activity Tracking (pre-existing; extended metadata)
//    7F.7.4 — Operational Event Logging
//             logOperationalEvent(): reconnect, queue overflow, sync recovery,
//             runtime failures, print failures, offline restore
//    7F.7.5 — Platform / Superadmin Logging (isolated scope)
//             logPlatformAction(): restaurant creation, subscription changes,
//             support actions — always scope:'platform', never mixed with restaurant
//    7F.7.6 — Realtime Activity Feed
//             ActivityLogger.Feed.subscribe(fn) / unsubscribe(fn) / latest(n)
//    7F.7.7 — Activity Search & Filters
//             Extended getLogs(): scope, severity, module, eventType, deviceId,
//             restaurantId, runtimeTarget filter options
//    7F.7.8 — Stability Pass
//             Duplicate-log guard (50 ms window), memory-leak protection,
//             async-safe fire-and-forget pattern, stale-state prevention
//
//  WHAT THIS FILE IS:
//    Centralized, append-only operational activity log for all runtime events.
//    Covers authentication, staff actions, billing, kitchen, operational events,
//    and platform operations — all in one log stream with scope isolation.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an analytics dashboard or reporting engine
//    ✗ Not an attendance or payroll system
//    ✗ Not a backend SIEM (logs are frontend-local; cloud sync is a future phase)
//    ✗ Does not replace PermissionEngine enforcement (which runs BEFORE action)
//
//  LOAD ORDER (unchanged from 7F.3.7):
//    1. eventbus.js          (optional — for live cross-tab sync)
//    2. broadcast-sync.js    (optional — enables cross-tab delivery)
//    3. staff-manager.js     (StaffManager)
//    4. current-staff.js     (CurrentStaff — auto-injected into every log)
//    5. permission-engine.js (PermissionEngine)
//    6. activity-logger.js   ← this file
//    7. page scripts (counter.js, table.js, kitchen.js, settings.js, …)
//
//  EXTENDED LOG STRUCTURE (7F.7.1):
//    {
//      activityId  : "act_1716000000000_a3f7",  // 7F.7 canonical id (was 'id')
//      id          : "act_1716000000000_a3f7",  // alias kept for 7F.3.7 compat
//      scope       : "restaurant" | "platform", // 7F.7 isolation
//      restaurantId: "rest_001",                // 7F.7 restaurant binding
//      userId      : "staff_002",               // alias for operatorId
//      roleId      : "cashier",                 // alias for role
//      sessionId   : "sess_...",                // from TF_KEYS.sessionId
//      deviceId    : "dev_...",                 // from DeviceSessionManager
//      module      : "counter" | "kitchen" | "auth" | ...,
//      eventType   : "action" | "security" | "operational" | "platform",
//      severity    : "info" | "warn" | "critical",
//      runtimeTarget: "counter" | "table" | "kitchen" | "superadmin" | ...,
//      action      : "settle_payment",
//      label       : "Payment Settled",
//      category    : "payment",
//      operatorId  : "staff_002",               // 7F.3.7 compat field
//      operatorName: "Rahul",
//      role        : "cashier",                 // 7F.3.7 compat field
//      tableId     : "T4",
//      orderId     : "ORD-1004",
//      kotId       : "KOT-22",
//      timestamp   : "2025-05-18T14:32:00.000Z",
//      metadata    : {},
//      summary     : "👔 Rahul settled payment on T4"
//    }
//
//  SEVERITY LEVELS:
//    info     — normal operational events
//    warn     — unusual but non-critical events (high discount, void, etc.)
//    critical — security events, forced logout, permission violations
//
//  EVENT TYPES:
//    action      — staff-initiated POS operation
//    security    — auth, permission violations, suspicious activity
//    operational — runtime infrastructure (reconnect, print failure, etc.)
//    platform    — superadmin/platform-scope events (isolated)
//
//  CATEGORIES (extended):
//    payment | table | kitchen | billing | management | auth |
//    security | operational | platform
//
//  PUBLIC API:
//    ActivityLogger.logAction(action, label, category, context)  → log entry
//    ActivityLogger.getLogs(options)     → filtered + sorted log array
//    ActivityLogger.filterLogs(options)  → alias for getLogs
//    ActivityLogger.clearLogs()          → removes all logs (dev/admin only)
//    ActivityLogger.count()              → total log count
//    ActivityLogger.ACTIONS             → canonical action constants
//    ActivityLogger.CATEGORIES          → category constants
//    ActivityLogger.SEVERITY            → severity constants (7F.7.1)
//    ActivityLogger.EVENT_TYPES         → event type constants (7F.7.1)
//    ActivityLogger.Actions.*           → pre-built helpers (7F.3.7 compat)
//    ActivityLogger.Auth.*              → auth/security helpers (7F.7.2)
//    ActivityLogger.Operational.*       → operational helpers (7F.7.4)
//    ActivityLogger.Platform.*          → platform helpers (7F.7.5)
//    ActivityLogger.Feed.*              → realtime feed (7F.7.6)
//
//  LOG LIMITS:
//    Restaurant logs: 1000 most-recent entries
//    Platform logs  :  500 most-recent entries (separate storage key)
//
//  DEBUG CONSOLE PREFIXES:
//    [ACTIVITY LOGGED]   — every successful log write
//    [PAYMENT ACTION]    — payment category
//    [TABLE ACTION]      — table category
//    [KITCHEN ACTION]    — kitchen category
//    [BILLING ACTION]    — billing category
//    [MGMT ACTION]       — management category
//    [AUTH ACTION]       — auth/security category
//    [OPS ACTION]        — operational category
//    [PLATFORM ACTION]   — platform-scope logs
//
//  STABILITY GUARANTEES (7F.7.8):
//    • Duplicate-log guard: same action+operatorId within 50 ms is suppressed
//    • Memory-safe feed: subscriber array pruned on unsubscribe
//    • Fire-and-forget: logAction() never throws — errors are swallowed after warning
//    • Storage overflow: separate platform key prevents cross-contamination
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Constants ────────────────────────────────────────────────────────────

  var STORAGE_KEY          = 'tf_activity_logs';
  var STORAGE_KEY_PLATFORM = 'tf_activity_logs_platform';  // 7F.7.5 — isolated platform logs
  var MAX_LOGS             = 1000;
  var MAX_LOGS_PLATFORM    = 500;

  // ── 7F.7.1 — Severity levels ────────────────────────────────────────────
  var SEVERITY = {
    INFO     : 'info',
    WARN     : 'warn',
    CRITICAL : 'critical',
  };

  // ── 7F.7.1 — Event types ────────────────────────────────────────────────
  var EVENT_TYPES = {
    ACTION      : 'action',       // staff-initiated POS operation
    SECURITY    : 'security',     // auth, permission violations
    OPERATIONAL : 'operational',  // runtime infrastructure events
    PLATFORM    : 'platform',     // superadmin/platform-scope
  };

  // ── Canonical action names (extended for 7F.7) ──────────────────────────
  var ACTIONS = {
    // Payment
    SETTLE_PAYMENT          : 'settle_payment',
    SPLIT_BILL              : 'split_bill',
    VOID_BILL               : 'void_bill',
    REOPEN_BILL             : 'reopen_bill',
    // Discount
    APPLY_DISCOUNT          : 'apply_discount',
    HIGH_DISCOUNT_OVERRIDE  : 'high_discount_override',
    // Table management
    TRANSFER_TABLE          : 'transfer_table',
    MERGE_TABLE             : 'merge_table',
    REASSIGN_WAITER         : 'reassign_waiter',
    // Kitchen
    PRINT_KOT               : 'print_kot',
    ORDER_CANCELLED         : 'order_cancelled',
    KITCHEN_PREPARING       : 'kitchen_preparing',
    KITCHEN_READY           : 'kitchen_ready',
    KITCHEN_DELAY_ALERT     : 'kitchen_delay_alert',
    // Management / config
    SETTINGS_CHANGED        : 'settings_changed',
    STAFF_UPDATED           : 'staff_updated',
    // ── 7F.7.2 — Auth / Security actions ────────────────────────────────
    LOGIN                   : 'login',
    LOGOUT                  : 'logout',
    LOGIN_FAILED            : 'login_failed',
    SESSION_EXPIRED         : 'session_expired',
    FORCED_LOGOUT           : 'forced_logout',
    PERMISSION_VIOLATION    : 'permission_violation',
    SUSPICIOUS_ACTIVITY     : 'suspicious_activity',
    // ── 7F.7.4 — Operational event actions ──────────────────────────────
    REALTIME_RECONNECT      : 'realtime_reconnect',
    QUEUE_OVERFLOW          : 'queue_overflow',
    SYNC_RECOVERY           : 'sync_recovery',
    RUNTIME_FAILURE         : 'runtime_failure',
    PRINT_FAILURE           : 'print_failure',
    OFFLINE_RESTORE         : 'offline_restore',
    // ── 7F.7.5 — Platform actions ────────────────────────────────────────
    RESTAURANT_CREATED      : 'restaurant_created',
    SUBSCRIPTION_CHANGED    : 'subscription_changed',
    SUPPORT_ACTION          : 'support_action',
    PLATFORM_ADMIN_ACTION   : 'platform_admin_action',
  };

  // ── Categories (extended for 7F.7) ─────────────────────────────────────
  var CATEGORIES = {
    PAYMENT     : 'payment',
    TABLE       : 'table',
    KITCHEN     : 'kitchen',
    BILLING     : 'billing',
    MANAGEMENT  : 'management',
    AUTH        : 'auth',
    SECURITY    : 'security',     // 7F.7.2
    OPERATIONAL : 'operational',  // 7F.7.4
    PLATFORM    : 'platform',     // 7F.7.5
  };

  // ── Category → debug prefix map ────────────────────────────────────────
  var _CAT_PREFIX = {
    payment    : '[PAYMENT ACTION]',
    table      : '[TABLE ACTION]',
    kitchen    : '[KITCHEN ACTION]',
    billing    : '[BILLING ACTION]',
    management : '[MGMT ACTION]',
    auth       : '[AUTH ACTION]',
    security   : '[AUTH ACTION]',
    operational: '[OPS ACTION]',
    platform   : '[PLATFORM ACTION]',
  };

  // ── 7F.7.8 — Duplicate-log guard ─────────────────────────────────────────
  // Prevents double-logging the same action from the same operator within 50ms
  // (e.g., double-click or re-render loops triggering multiple calls).
  var _DEDUP_WINDOW_MS = 50;
  var _lastLogKey      = '';
  var _lastLogTime     = 0;

  // ─── Internal state ───────────────────────────────────────────────────────

  /** In-memory log array (restaurant scope). Authoritative during the session. */
  var _logs = [];

  /** In-memory log array for platform-scope logs (isolated). */
  var _platformLogs = [];

  /** Whether the in-memory arrays have been loaded from localStorage. */
  var _loaded         = false;
  var _platformLoaded = false;

  // ── 7F.7.6 — Realtime Feed subscriber registry ────────────────────────────
  var _feedSubscribers = [];  // array of callback functions

  // ─── Logging helpers ──────────────────────────────────────────────────────

  function _log(msg, data) {
    data !== undefined
      ? console.log('[ACTIVITY LOGGER] ' + msg, data)
      : console.log('[ACTIVITY LOGGER] ' + msg);
  }

  function _warn(msg, data) {
    data !== undefined
      ? console.warn('[ACTIVITY LOGGER] ' + msg, data)
      : console.warn('[ACTIVITY LOGGER] ' + msg);
  }

  // ─── Persistence helpers ──────────────────────────────────────────────────

  /**
   * Load logs from localStorage into memory. Idempotent — only runs once.
   * 7F.7.1 — loads both restaurant and platform arrays separately.
   */
  function _load() {
    if (_loaded) return;
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) _logs = parsed;
      }
    } catch (e) {
      _warn('Failed to parse activity logs from localStorage:', e);
      _logs = [];
    }
    _loaded = true;
    _log('Loaded ' + _logs.length + ' restaurant logs from storage.');
  }

  function _loadPlatform() {
    if (_platformLoaded) return;
    try {
      var raw = localStorage.getItem(STORAGE_KEY_PLATFORM);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) _platformLogs = parsed;
      }
    } catch (e) {
      _warn('Failed to parse platform logs from localStorage:', e);
      _platformLogs = [];
    }
    _platformLoaded = true;
    _log('Loaded ' + _platformLogs.length + ' platform logs from storage.');
  }

  /**
   * Persist in-memory logs to localStorage.
   * 7F.7.5 — platform logs are written to a separate key.
   */
  function _persist(isPlatform) {
    if (isPlatform) {
      if (_platformLogs.length > MAX_LOGS_PLATFORM) {
        _platformLogs = _platformLogs.slice(_platformLogs.length - MAX_LOGS_PLATFORM);
      }
      try { localStorage.setItem(STORAGE_KEY_PLATFORM, JSON.stringify(_platformLogs)); }
      catch (e) { _warn('Failed to persist platform logs:', e); }
      return;
    }
    if (_logs.length > MAX_LOGS) {
      _logs = _logs.slice(_logs.length - MAX_LOGS);
      _log('Log cap enforced — trimmed to ' + MAX_LOGS + ' entries.');
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(_logs)); }
    catch (e) { _warn('Failed to persist activity logs to localStorage:', e); }
  }

  // ─── Operator resolution ──────────────────────────────────────────────────

  /**
   * _getOperator()
   * Resolves the current operator from CurrentStaff.
   * Falls back to "Unknown Operator" if CurrentStaff is not available or
   * the operator session has not been resolved yet.
   *
   * @returns {{ id: string, name: string, role: string }}
   */
  function _getOperator() {
    if (typeof CurrentStaff !== 'undefined' && CurrentStaff.get()) {
      var op = CurrentStaff.get();
      return {
        operatorId  : op.id   || 'unknown',
        operatorName: op.name || 'Unknown Operator',
        role        : op.role || 'unknown',
      };
    }
    _warn('CurrentStaff not available — logging as Unknown Operator.');
    return {
      operatorId  : 'unknown',
      operatorName: 'Unknown Operator',
      role        : 'unknown',
    };
  }

  // ─── ID generator ────────────────────────────────────────────────────────

  /**
   * 7F.7.1 — Generates a unique activity ID.
   * Format: act_<timestamp>_<4-char-random>
   * The 'log_' prefix from 7F.3.7 is still returned as 'id' for compat.
   */
  function _generateId() {
    return 'act_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  // ─── 7F.7.1 — Runtime context resolver ───────────────────────────────────
  //
  // Resolves scope, restaurantId, roleId, sessionId, deviceId without
  // requiring specific modules to be present. Gracefully degrades.

  function _getRuntimeContext() {
    var scope        = 'restaurant';
    var restaurantId = '';
    var roleId       = '';
    var sessionId    = '';
    var deviceId     = '';
    var runtimeTarget = '';

    try {
      // Prefer TF_ROLE_CONTEXT (auth.js + runtime-role-context.js)
      if (typeof TF_ROLE_CONTEXT !== 'undefined') {
        scope         = TF_ROLE_CONTEXT.runtimeScope  ? TF_ROLE_CONTEXT.runtimeScope()  : scope;
        restaurantId  = TF_ROLE_CONTEXT.restaurantId  ? TF_ROLE_CONTEXT.restaurantId()  : restaurantId;
        roleId        = TF_ROLE_CONTEXT.role          ? TF_ROLE_CONTEXT.role()          : roleId;
        sessionId     = TF_ROLE_CONTEXT.sessionId     ? TF_ROLE_CONTEXT.sessionId()     : sessionId;
        runtimeTarget = TF_ROLE_CONTEXT.runtimeTarget ? TF_ROLE_CONTEXT.runtimeTarget() : runtimeTarget;
      } else {
        // Fallback to direct localStorage reads
        scope         = localStorage.getItem('tf_runtime_scope') || 'restaurant';
        restaurantId  = localStorage.getItem('tf_restaurant_id') || '';
        roleId        = localStorage.getItem('role') || '';
        sessionId     = localStorage.getItem('tf_session_id') || '';
      }

      // DeviceSessionManager for deviceId (Phase 7F.6)
      if (typeof DeviceSessionManager !== 'undefined' && DeviceSessionManager.getDeviceId) {
        deviceId = DeviceSessionManager.getDeviceId() || '';
      }
    } catch (_) { /* never fail on context resolution */ }

    return { scope: scope, restaurantId: restaurantId, roleId: roleId,
             sessionId: sessionId, deviceId: deviceId, runtimeTarget: runtimeTarget };
  }

  // ─── Human-readable summary ───────────────────────────────────────────────

  /**
   * _buildSummary(entry)
   * Returns a human-readable log line suitable for audit timeline UI or
   * manager review screens.
   *
   * Example: "👔 Rahul settled payment on T4"
   *
   * @param   {object} entry — full log entry
   * @returns {string}
   */
  function _buildSummary(entry) {
    var who   = entry.operatorName || 'Someone';
    var what  = entry.label        || entry.action;
    var where = '';

    if (entry.tableId && entry.orderId) {
      where = ' on ' + entry.tableId + ' (' + entry.orderId + ')';
    } else if (entry.tableId) {
      where = ' on ' + entry.tableId;
    } else if (entry.orderId) {
      where = ' for ' + entry.orderId;
    }

    return '👔 ' + who + ' ' + what.toLowerCase() + where;
  }

  // ─── Core: logAction ─────────────────────────────────────────────────────

  /**
   * logAction(action, label, category, context)
   *
   * 7F.7.1 — Extended single entry point for all activity logging.
   * Backward-compatible: existing callers (counter.js, table.js, etc.)
   * work without any changes.
   *
   * New 7F.7 context fields (all optional):
   *   context.scope       — override auto-detected scope
   *   context.eventType   — 'action' | 'security' | 'operational' | 'platform'
   *   context.severity    — 'info' | 'warn' | 'critical'
   *   context.module      — source module name (e.g. 'counter', 'auth')
   *   context.deviceId    — override auto-detected deviceId
   *   context.userId      — override auto-detected userId (for auth events)
   *   context.roleId      — override auto-detected roleId
   *   context.restaurantId — override auto-detected restaurantId
   *
   * 7F.7.8 — Stability: fire-and-forget, never throws. Duplicate guard active.
   *
   * @param {string} action    — canonical action key (use ACTIONS constants)
   * @param {string} label     — human-readable label ("Payment Settled")
   * @param {string} category  — one of CATEGORIES values
   * @param {object} [context] — optional context fields
   *
   * @returns {object|null} the completed log entry, or null on guard/error
   */
  function logAction(action, label, category, context) {
    try {
      _load();

      if (!action || typeof action !== 'string') {
        _warn('logAction() called with missing or invalid action — skipped.');
        return null;
      }

      var ctx      = context || {};
      var operator = _getOperator();

      // ── 7F.7.8 — Duplicate-log guard ──────────────────────────────────────
      // Same action from same operator within _DEDUP_WINDOW_MS is suppressed
      var dedupKey = action + '|' + operator.operatorId;
      var now      = Date.now();
      if (dedupKey === _lastLogKey && (now - _lastLogTime) < _DEDUP_WINDOW_MS) {
        _warn('Duplicate log suppressed within ' + _DEDUP_WINDOW_MS + 'ms: ' + action);
        return null;
      }
      _lastLogKey  = dedupKey;
      _lastLogTime = now;

      // ── 7F.7.1 — Resolve runtime context ──────────────────────────────────
      var rtCtx = _getRuntimeContext();

      var isPlatformEntry = (ctx.scope === 'platform') ||
                            (ctx.eventType === EVENT_TYPES.PLATFORM) ||
                            (category === CATEGORIES.PLATFORM) ||
                            (rtCtx.scope === 'platform' && !ctx.scope);

      var entryScope      = ctx.scope || (isPlatformEntry ? 'platform' : rtCtx.scope);
      var entryScope2     = (entryScope === 'platform') ? 'platform' : 'restaurant';

      var activityId = _generateId();

      var entry = {
        // ── 7F.7.1 — Extended fields ───────────────────────────────────────
        activityId   : activityId,
        id           : activityId,          // 7F.3.7 backward compat alias
        scope        : entryScope2,
        restaurantId : ctx.restaurantId  || rtCtx.restaurantId || '',
        userId       : ctx.userId        || operator.operatorId || '',
        roleId       : ctx.roleId        || operator.role       || rtCtx.roleId || '',
        sessionId    : ctx.sessionId     || rtCtx.sessionId     || '',
        deviceId     : ctx.deviceId      || rtCtx.deviceId      || '',
        module       : ctx.module        || _inferModule(category) || '',
        eventType    : ctx.eventType     || EVENT_TYPES.ACTION,
        severity     : ctx.severity      || _inferSeverity(action, category),
        runtimeTarget: ctx.runtimeTarget || rtCtx.runtimeTarget || '',

        // ── Core fields (unchanged from 7F.3.7) ───────────────────────────
        action      : action,
        label       : label || action,
        category    : category || 'management',

        // Operator — always injected from CurrentStaff
        operatorId  : operator.operatorId,
        operatorName: operator.operatorName,
        role        : operator.role,

        // Optional table / order / KOT references
        tableId     : ctx.tableId  || null,
        orderId     : ctx.orderId  || null,
        kotId       : ctx.kotId    || null,

        // ISO timestamp
        timestamp   : new Date().toISOString(),

        // Arbitrary metadata (amounts, waiter names, discount %, etc.)
        metadata    : ctx.metadata || {},
      };

      // Convenience: pre-computed human-readable summary for UI
      entry.summary = _buildSummary(entry);

      // ── Route to correct store ─────────────────────────────────────────
      if (entryScope2 === 'platform') {
        _loadPlatform();
        _platformLogs.push(entry);
        _persist(true);
      } else {
        _logs.push(entry);
        _persist(false);
      }

      // Debug console output — category-specific prefix
      var prefix = _CAT_PREFIX[entry.category] || '[ACTIVITY LOGGED]';
      console.log(prefix + ' ' + entry.summary, {
        activityId : entry.activityId,
        action     : entry.action,
        eventType  : entry.eventType,
        severity   : entry.severity,
        scope      : entry.scope,
        operator   : entry.operatorName + ' (' + entry.role + ')',
        table      : entry.tableId,
        order      : entry.orderId,
        timestamp  : entry.timestamp,
      });

      // Broadcast to other open tabs and feed subscribers
      _broadcastLog(entry);
      _notifyFeed(entry);   // 7F.7.6

      return entry;

    } catch (err) {
      // 7F.7.8 — fire-and-forget: logging must NEVER crash the runtime
      _warn('logAction() internal error (non-fatal):', err);
      return null;
    }
  }

  // ─── 7F.7.1 — Severity inference ──────────────────────────────────────────

  function _inferSeverity(action, category) {
    if (category === CATEGORIES.SECURITY || action === ACTIONS.PERMISSION_VIOLATION ||
        action === ACTIONS.FORCED_LOGOUT || action === ACTIONS.SUSPICIOUS_ACTIVITY) {
      return SEVERITY.CRITICAL;
    }
    if (action === ACTIONS.VOID_BILL || action === ACTIONS.HIGH_DISCOUNT_OVERRIDE ||
        action === ACTIONS.REOPEN_BILL || action === ACTIONS.LOGIN_FAILED ||
        action === ACTIONS.SESSION_EXPIRED || action === ACTIONS.PRINT_FAILURE ||
        action === ACTIONS.RUNTIME_FAILURE || action === ACTIONS.QUEUE_OVERFLOW) {
      return SEVERITY.WARN;
    }
    return SEVERITY.INFO;
  }

  // ─── 7F.7.1 — Module inference ────────────────────────────────────────────

  function _inferModule(category) {
    var map = {
      payment    : 'counter',
      billing    : 'counter',
      table      : 'table',
      kitchen    : 'kitchen',
      auth       : 'auth',
      security   : 'auth',
      management : 'settings',
      operational: 'runtime',
      platform   : 'superadmin',
    };
    return map[category] || 'runtime';
  }

  // ─── Broadcast ───────────────────────────────────────────────────────────

  function _broadcastLog(entry) {
    try {
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('ACTIVITY_LOGGED', entry);
      }
    } catch (e) {
      // Non-critical — log is already persisted
    }
  }

  // ─── Query helpers ────────────────────────────────────────────────────────

  /**
   * getLogs(options)
   * 7F.7.7 — Extended filter support.
   * All 7F.3.7 options still work unchanged.
   *
   * NEW filter options:
   *   scope        {string}  — 'restaurant' | 'platform' | 'all' (default: 'restaurant')
   *   severity     {string}  — 'info' | 'warn' | 'critical'
   *   eventType    {string}  — 'action' | 'security' | 'operational' | 'platform'
   *   module       {string}  — exact match on module field
   *   deviceId     {string}  — exact match on deviceId
   *   restaurantId {string}  — exact match on restaurantId
   *   runtimeTarget {string} — exact match on runtimeTarget
   *
   * Existing options (unchanged):
   *   operatorId, operatorName, role, action, category,
   *   tableId, orderId, since, until, limit
   *
   * @param   {object} [options]
   * @returns {object[]} filtered log entries, newest first
   */
  function getLogs(options) {
    _load();

    var opts = options || {};
    var scope = opts.scope || 'restaurant';

    // ── Build source array ────────────────────────────────────────────────
    var source;
    if (scope === 'all') {
      _loadPlatform();
      source = _logs.concat(_platformLogs);
    } else if (scope === 'platform') {
      _loadPlatform();
      source = _platformLogs.slice();
    } else {
      source = _logs.slice();
    }

    // Work newest-first
    var result = source.slice().reverse();

    // ── 7F.3.7 Filters ──────────────────────────────────────────────────────
    if (opts.operatorId) {
      result = result.filter(function (e) { return e.operatorId === opts.operatorId || e.userId === opts.operatorId; });
    }

    if (opts.operatorName) {
      var nameLower = opts.operatorName.toLowerCase();
      result = result.filter(function (e) {
        return (e.operatorName || '').toLowerCase().indexOf(nameLower) !== -1;
      });
    }

    if (opts.role) {
      result = result.filter(function (e) { return e.role === opts.role || e.roleId === opts.role; });
    }

    if (opts.action) {
      result = result.filter(function (e) { return e.action === opts.action; });
    }

    if (opts.category) {
      result = result.filter(function (e) { return e.category === opts.category; });
    }

    if (opts.tableId) {
      result = result.filter(function (e) { return e.tableId === opts.tableId; });
    }

    if (opts.orderId) {
      result = result.filter(function (e) { return e.orderId === opts.orderId; });
    }

    if (opts.since) {
      var since = new Date(opts.since).getTime();
      result = result.filter(function (e) { return new Date(e.timestamp).getTime() >= since; });
    }

    if (opts.until) {
      var until = new Date(opts.until).getTime();
      result = result.filter(function (e) { return new Date(e.timestamp).getTime() <= until; });
    }

    // ── 7F.7.7 — Extended filters ────────────────────────────────────────────
    if (opts.severity) {
      result = result.filter(function (e) { return e.severity === opts.severity; });
    }

    if (opts.eventType) {
      result = result.filter(function (e) { return e.eventType === opts.eventType; });
    }

    if (opts.module) {
      result = result.filter(function (e) { return e.module === opts.module; });
    }

    if (opts.deviceId) {
      result = result.filter(function (e) { return e.deviceId === opts.deviceId; });
    }

    if (opts.restaurantId) {
      result = result.filter(function (e) { return e.restaurantId === opts.restaurantId; });
    }

    if (opts.runtimeTarget) {
      result = result.filter(function (e) { return e.runtimeTarget === opts.runtimeTarget; });
    }

    if (opts.limit && typeof opts.limit === 'number') {
      result = result.slice(0, opts.limit);
    }

    return result;
  }

  /**
   * filterLogs(options)
   * Alias for getLogs — consistent naming with the phase spec.
   */
  var filterLogs = getLogs;

  /**
   * count()
   * Returns the total number of stored log entries.
   */
  function count() {
    _load();
    return _logs.length;
  }

  /**
   * clearLogs()
   * Removes ALL logs from memory and localStorage.
   * Use only in dev/testing or admin reset flows.
   */
  function clearLogs() {
    _logs = [];
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (e) {
      _warn('clearLogs: failed to remove from localStorage:', e);
    }
    _log('All activity logs cleared.');
  }

  // ─── Pre-built action helpers ─────────────────────────────────────────────
  //
  // Each helper encodes the canonical action name, label, and category so
  // callers in counter.js / table.js / kitchen.js only need to pass the
  // context object (tableId, orderId, metadata, etc.).
  //
  // Pattern:
  //   ActivityLogger.Actions.settlePayment({ tableId: 'T4', orderId: 'ORD-99',
  //     metadata: { amount: 450, method: 'cash' } });

  var Actions = {

    // ── Payment ──────────────────────────────────────────────────────────

    /**
     * settlePayment({ tableId, orderId, metadata: { amount, method } })
     */
    settlePayment: function (ctx) {
      return logAction(
        ACTIONS.SETTLE_PAYMENT,
        'Payment Settled',
        CATEGORIES.PAYMENT,
        ctx
      );
    },

    /**
     * splitBill({ tableId, orderId, metadata: { splitCount, splitIndex } })
     */
    splitBill: function (ctx) {
      return logAction(
        ACTIONS.SPLIT_BILL,
        'Split Bill',
        CATEGORIES.PAYMENT,
        ctx
      );
    },

    // ── Billing ───────────────────────────────────────────────────────────

    /**
     * voidBill({ tableId, orderId, metadata: { reason } })
     */
    voidBill: function (ctx) {
      return logAction(
        ACTIONS.VOID_BILL,
        'Bill Voided',
        CATEGORIES.BILLING,
        ctx
      );
    },

    /**
     * reopenBill({ tableId, orderId, metadata: { reason } })
     */
    reopenBill: function (ctx) {
      return logAction(
        ACTIONS.REOPEN_BILL,
        'Bill Reopened',
        CATEGORIES.BILLING,
        ctx
      );
    },

    /**
     * applyDiscount({ tableId, orderId, metadata: { discountPercent, discountAmount, isHighOverride } })
     */
    applyDiscount: function (ctx) {
      var isHigh  = ctx && ctx.metadata && ctx.metadata.isHighOverride;
      var action  = isHigh ? ACTIONS.HIGH_DISCOUNT_OVERRIDE : ACTIONS.APPLY_DISCOUNT;
      var label   = isHigh ? 'High Discount Override Applied' : 'Discount Applied';
      return logAction(action, label, CATEGORIES.BILLING, ctx);
    },

    // ── Table ─────────────────────────────────────────────────────────────

    /**
     * transferTable({ tableId, orderId, metadata: { fromTable, toTable, fromWaiter, toWaiter } })
     */
    transferTable: function (ctx) {
      return logAction(
        ACTIONS.TRANSFER_TABLE,
        'Table Transferred',
        CATEGORIES.TABLE,
        ctx
      );
    },

    /**
     * mergeTable({ tableId, metadata: { tables } })
     */
    mergeTable: function (ctx) {
      return logAction(
        ACTIONS.MERGE_TABLE,
        'Tables Merged',
        CATEGORIES.TABLE,
        ctx
      );
    },

    /**
     * reassignWaiter({ tableId, orderId, metadata: { fromWaiter, toWaiter } })
     */
    reassignWaiter: function (ctx) {
      return logAction(
        ACTIONS.REASSIGN_WAITER,
        'Waiter Reassigned',
        CATEGORIES.TABLE,
        ctx
      );
    },

    // ── Kitchen ───────────────────────────────────────────────────────────

    /**
     * printKot({ tableId, orderId, kotId, metadata: { items } })
     */
    printKot: function (ctx) {
      return logAction(
        ACTIONS.PRINT_KOT,
        'KOT Printed',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    /**
     * cancelOrder({ tableId, orderId, metadata: { reason } })
     */
    cancelOrder: function (ctx) {
      return logAction(
        ACTIONS.ORDER_CANCELLED,
        'Order Cancelled',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    /**
     * kitchenPreparing({ tableId, orderId, metadata: { station } })
     */
    kitchenPreparing: function (ctx) {
      return logAction(
        ACTIONS.KITCHEN_PREPARING,
        'Kitchen Started Preparing',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    /**
     * kitchenReady({ tableId, orderId, metadata: { station } })
     */
    kitchenReady: function (ctx) {
      return logAction(
        ACTIONS.KITCHEN_READY,
        'Order Ready for Service',
        CATEGORIES.KITCHEN,
        ctx
      );
    },

    // ── Management ────────────────────────────────────────────────────────

    /**
     * settingsChanged({ metadata: { key, oldValue, newValue } })
     */
    settingsChanged: function (ctx) {
      return logAction(
        ACTIONS.SETTINGS_CHANGED,
        'Settings Changed',
        CATEGORIES.MANAGEMENT,
        ctx
      );
    },

    /**
     * staffUpdated({ metadata: { staffId, staffName, change } })
     */
    staffUpdated: function (ctx) {
      return logAction(
        ACTIONS.STAFF_UPDATED,
        'Staff Record Updated',
        CATEGORIES.MANAGEMENT,
        ctx
      );
    },
  };

  // ─── 7F.7.2 — Authentication & Security Logging helpers ─────────────────────
  //
  // These are the canonical entry points for all auth/security events.
  // They call logAction() internally so they inherit all 7F.7.1 behaviour.
  //
  // All auth events carry:
  //   scope     — from runtime context (platform or restaurant)
  //   eventType — 'security' for violation/suspicious; 'action' for normal auth
  //   severity  — 'info' for login/logout; 'warn' for failed/expired; 'critical' for violations
  //
  // Usage:
  //   ActivityLogger.Auth.logLogin({ userId:'u1', roleId:'cashier', metadata:{deviceId:'d1'} })
  //   ActivityLogger.Auth.logPermissionViolation({ metadata:{requiredPermission:'settlement'} })

  var Auth = {
    /**
     * logLogin(ctx)
     * Record a successful login event.
     * ctx: { userId, roleId, restaurantId, sessionId, deviceId, metadata }
     */
    logLogin: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.LOGIN,
        'User Logged In',
        CATEGORIES.AUTH,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.ACTION,
          severity : SEVERITY.INFO,
          module   : 'auth',
          userId   : c.userId   || c.operatorId,
          roleId   : c.roleId   || c.role,
        })
      );
    },

    /**
     * logLogout(ctx)
     * ctx: { userId, roleId, restaurantId, sessionId, metadata: { reason } }
     */
    logLogout: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.LOGOUT,
        'User Logged Out',
        CATEGORIES.AUTH,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.ACTION,
          severity : SEVERITY.INFO,
          module   : 'auth',
        })
      );
    },

    /**
     * logFailedLogin(ctx)
     * ctx: { userId, metadata: { reason } }
     */
    logFailedLogin: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.LOGIN_FAILED,
        'Login Attempt Failed',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.WARN,
          module   : 'auth',
        })
      );
    },

    /**
     * logSessionExpired(ctx)
     * ctx: { userId, roleId, sessionId, metadata: { reason } }
     */
    logSessionExpired: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.SESSION_EXPIRED,
        'Session Expired',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.WARN,
          module   : 'auth',
        })
      );
    },

    /**
     * logForcedLogout(ctx)
     * ctx: { userId, roleId, metadata: { reason, initiatedBy } }
     */
    logForcedLogout: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.FORCED_LOGOUT,
        'Forced Logout',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.CRITICAL,
          module   : 'auth',
        })
      );
    },

    /**
     * logPermissionViolation(ctx)
     * ctx: { userId, roleId, metadata: { requiredPermission, attemptedAction, page } }
     */
    logPermissionViolation: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.PERMISSION_VIOLATION,
        'Permission Violation',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.CRITICAL,
          module   : 'auth',
        })
      );
    },

    /**
     * logSuspiciousActivity(ctx)
     * ctx: { userId, metadata: { description, signals } }
     */
    logSuspiciousActivity: function (ctx) {
      var c = ctx || {};
      return logAction(
        ACTIONS.SUSPICIOUS_ACTIVITY,
        'Suspicious Activity Detected',
        CATEGORIES.SECURITY,
        Object.assign({}, c, {
          eventType: EVENT_TYPES.SECURITY,
          severity : SEVERITY.CRITICAL,
          module   : 'auth',
        })
      );
    },
  };

  // ─── 7F.7.4 — Operational Event Logging helpers ───────────────────────────
  //
  // Tracks runtime infrastructure events (reconnect, failures, sync, offline).
  // These feed the operational monitoring dashboard and runtime diagnostics.
  //
  // Usage:
  //   ActivityLogger.Operational.logReconnect({ metadata: { attempt: 3, latencyMs: 450 } })
  //   ActivityLogger.Operational.logPrintFailure({ metadata: { printerName:'KOT', error:'Timeout' } })

  var Operational = {
    /**
     * logReconnect(ctx)
     * ctx: { metadata: { attempt, latencyMs, socketId } }
     */
    logReconnect: function (ctx) {
      return logAction(
        ACTIONS.REALTIME_RECONNECT,
        'Realtime Connection Restored',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.INFO,
          module   : 'runtime',
        })
      );
    },

    /**
     * logQueueOverflow(ctx)
     * ctx: { metadata: { queueSize, threshold } }
     */
    logQueueOverflow: function (ctx) {
      return logAction(
        ACTIONS.QUEUE_OVERFLOW,
        'Queue Overflow Detected',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.WARN,
          module   : 'runtime',
        })
      );
    },

    /**
     * logSyncRecovery(ctx)
     * ctx: { metadata: { recoveredOrders, durationMs } }
     */
    logSyncRecovery: function (ctx) {
      return logAction(
        ACTIONS.SYNC_RECOVERY,
        'Sync Recovery Completed',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.INFO,
          module   : 'runtime',
        })
      );
    },

    /**
     * logRuntimeFailure(ctx)
     * ctx: { metadata: { error, module, recoverable } }
     */
    logRuntimeFailure: function (ctx) {
      return logAction(
        ACTIONS.RUNTIME_FAILURE,
        'Runtime Failure',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.WARN,
          module   : 'runtime',
        })
      );
    },

    /**
     * logPrintFailure(ctx)
     * ctx: { metadata: { printerName, jobType, error } }
     */
    logPrintFailure: function (ctx) {
      return logAction(
        ACTIONS.PRINT_FAILURE,
        'Print Job Failed',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.WARN,
          module   : 'runtime',
        })
      );
    },

    /**
     * logOfflineRestore(ctx)
     * ctx: { metadata: { offlineDurationMs, pendingActions } }
     */
    logOfflineRestore: function (ctx) {
      return logAction(
        ACTIONS.OFFLINE_RESTORE,
        'Offline Mode Restored',
        CATEGORIES.OPERATIONAL,
        Object.assign({}, ctx || {}, {
          eventType: EVENT_TYPES.OPERATIONAL,
          severity : SEVERITY.INFO,
          module   : 'runtime',
        })
      );
    },
  };

  // ─── 7F.7.5 — Platform / Superadmin Logging helpers ──────────────────────
  //
  // Platform logs are ALWAYS stored in the isolated STORAGE_KEY_PLATFORM key.
  // They are never mixed with restaurant logs.
  // The scope is forced to 'platform' regardless of current runtime scope.
  //
  // IMPORTANT: Only call these from superadmin/platform-scope modules.
  //
  // Usage:
  //   ActivityLogger.Platform.logRestaurantCreated({ metadata: { restaurantId: 'r1', name: 'Spice Garden' } })
  //   ActivityLogger.Platform.logSubscriptionChanged({ metadata: { restaurantId: 'r1', plan: 'pro' } })

  var Platform = {
    /**
     * logRestaurantCreated(ctx)
     * ctx: { metadata: { restaurantId, restaurantName, plan } }
     */
    logRestaurantCreated: function (ctx) {
      return logAction(
        ACTIONS.RESTAURANT_CREATED,
        'Restaurant Created',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },

    /**
     * logSubscriptionChanged(ctx)
     * ctx: { metadata: { restaurantId, fromPlan, toPlan, expiryDate } }
     */
    logSubscriptionChanged: function (ctx) {
      return logAction(
        ACTIONS.SUBSCRIPTION_CHANGED,
        'Subscription Changed',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },

    /**
     * logSupportAction(ctx)
     * ctx: { metadata: { targetRestaurantId, actionDescription, adminUserId } }
     */
    logSupportAction: function (ctx) {
      return logAction(
        ACTIONS.SUPPORT_ACTION,
        'Support Action Performed',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },

    /**
     * logAdminAction(ctx)
     * Generic platform admin action.
     * ctx: { metadata: { description, targetId } }
     */
    logAdminAction: function (ctx) {
      return logAction(
        ACTIONS.PLATFORM_ADMIN_ACTION,
        'Platform Admin Action',
        CATEGORIES.PLATFORM,
        Object.assign({}, ctx || {}, {
          scope    : 'platform',
          eventType: EVENT_TYPES.PLATFORM,
          severity : SEVERITY.INFO,
          module   : 'superadmin',
        })
      );
    },
  };

  // ─── 7F.7.6 — Realtime Activity Feed ─────────────────────────────────────
  //
  // Lightweight pub/sub feed that notifies subscribers on every new log entry.
  // Designed for live operational dashboards, security monitoring, and the
  // future Intelligence Module.
  //
  // Feed does NOT store entries itself — all data lives in _logs / _platformLogs.
  // Subscribers receive entries by reference (read-only intent).
  //
  // Usage:
  //   const unsub = ActivityLogger.Feed.subscribe(entry => {
  //     console.log('New activity:', entry.summary);
  //   });
  //   unsub(); // remove listener
  //
  //   ActivityLogger.Feed.latest(10)  → 10 most-recent entries across all scopes
  //   ActivityLogger.Feed.latestRestaurant(10)
  //   ActivityLogger.Feed.latestPlatform(10)

  function _notifyFeed(entry) {
    // 7F.7.8 — copy array reference before iterating to avoid mutation issues
    var subs = _feedSubscribers.slice();
    for (var i = 0; i < subs.length; i++) {
      try { subs[i](entry); } catch (_) { /* never crash on subscriber error */ }
    }
  }

  var Feed = {
    /**
     * subscribe(fn) → unsubscribe function
     * fn receives each new log entry as it is written.
     * Returns a cleanup function — always call it when your component unmounts.
     *
     * @param {Function} fn
     * @returns {Function} unsubscribe
     */
    subscribe: function (fn) {
      if (typeof fn !== 'function') return function () {};
      _feedSubscribers.push(fn);
      return function () {
        var idx = _feedSubscribers.indexOf(fn);
        if (idx !== -1) _feedSubscribers.splice(idx, 1);
      };
    },

    /**
     * latest(n, scope)
     * Returns the n most-recent log entries across all scopes (default).
     * @param {number} [n=20]
     * @param {string} [scope='all']  'restaurant' | 'platform' | 'all'
     * @returns {object[]}
     */
    latest: function (n, scope) {
      return getLogs({ limit: n || 20, scope: scope || 'all' });
    },

    latestRestaurant: function (n) {
      return getLogs({ limit: n || 20, scope: 'restaurant' });
    },

    latestPlatform: function (n) {
      return getLogs({ limit: n || 20, scope: 'platform' });
    },

    /** Number of active subscribers (for diagnostics). */
    subscriberCount: function () {
      return _feedSubscribers.length;
    },
  };

  // ─── Cross-tab: listen for logs from other tabs ───────────────────────────
  //
  // When the BroadcastSync layer re-emits ACTIVITY_LOGGED, we append the
  // entry from the other tab into our local in-memory array so a live audit
  // view refreshes instantly across all open panels.
  //
  // We do NOT re-persist these inbound entries — the originating tab already
  // wrote to localStorage. Reading back via getLogs() will pick them up on
  // the next load. This avoids duplicate storage writes.

  if (typeof eventBus !== 'undefined') {
    eventBus.on('ACTIVITY_LOGGED', function (entry) {
      if (!entry || !entry.activityId) return;

      // 7F.7.8 — Avoid duplicates if we are the originating tab
      var targetArr = (entry.scope === 'platform') ? _platformLogs : _logs;
      var exists = targetArr.some(function (e) {
        return e.activityId === entry.activityId || e.id === entry.activityId;
      });
      if (exists) return;

      targetArr.push(entry);
      _notifyFeed(entry);
      _log('Cross-tab log received: ' + (entry.summary || entry.action));
    });
  }

  // ─── Listen for cross-tab localStorage updates ────────────────────────────
  window.addEventListener('storage', function (e) {
    if (e.key === STORAGE_KEY) {
      if (!e.newValue) { _logs = []; _loaded = true; return; }
      try {
        var parsed = JSON.parse(e.newValue);
        if (Array.isArray(parsed)) {
          _logs   = parsed;
          _loaded = true;
          _log('Storage event: reloaded ' + _logs.length + ' restaurant logs from another tab.');
        }
      } catch (err) { _warn('Failed to parse cross-tab log update:', err); }
    }
    if (e.key === STORAGE_KEY_PLATFORM) {
      if (!e.newValue) { _platformLogs = []; _platformLoaded = true; return; }
      try {
        var parsed2 = JSON.parse(e.newValue);
        if (Array.isArray(parsed2)) {
          _platformLogs   = parsed2;
          _platformLoaded = true;
          _log('Storage event: reloaded ' + _platformLogs.length + ' platform logs from another tab.');
        }
      } catch (err) { _warn('Failed to parse cross-tab platform log update:', err); }
    }
  });

  // ─── BroadcastSync registration (unchanged from 7F.3.7) ──────────────────
  if (typeof eventBus !== 'undefined' && typeof BroadcastSync !== 'undefined') {
    eventBus.on('ACTIVITY_LOGGED', function (entry) {
      // BroadcastSync's own bridge handles forwarding to other tabs.
    });
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  var ActivityLogger = {
    // ── Constants ────────────────────────────────────────────────────────
    ACTIONS    : ACTIONS,
    CATEGORIES : CATEGORIES,
    SEVERITY   : SEVERITY,        // 7F.7.1
    EVENT_TYPES: EVENT_TYPES,     // 7F.7.1

    // ── Core API ─────────────────────────────────────────────────────────
    logAction  : logAction,
    getLogs    : getLogs,
    filterLogs : getLogs,         // alias
    clearLogs  : clearLogs,
    count      : count,

    // ── Pre-built action helpers (7F.3.7 — unchanged) ────────────────────
    Actions    : Actions,

    // ── 7F.7 helper groups ────────────────────────────────────────────────
    Auth       : Auth,            // 7F.7.2
    Operational: Operational,     // 7F.7.4
    Platform   : Platform,        // 7F.7.5
    Feed       : Feed,            // 7F.7.6

    // Internal — exposed for testing / debug
    _buildSummary      : _buildSummary,
    _getRuntimeContext : _getRuntimeContext,
  };

  global.ActivityLogger = ActivityLogger;

  // ─── Auto-load from storage on script execution ───────────────────────────
  _load();

  _log(
    '✅ Phase 7F.7 — Enterprise Activity Logger loaded.\n' +
    '  Storage key (restaurant): ' + STORAGE_KEY + '\n' +
    '  Storage key (platform):   ' + STORAGE_KEY_PLATFORM + '\n' +
    '  Max restaurant logs: ' + MAX_LOGS + '\n' +
    '  Max platform logs:   ' + MAX_LOGS_PLATFORM + '\n' +
    '  Existing restaurant logs: ' + _logs.length + '\n' +
    '  Actions defined:  ' + Object.keys(ACTIONS).length + '\n' +
    '  Categories:       ' + Object.values(CATEGORIES).join(', ') + '\n' +
    '  Event types:      ' + Object.values(EVENT_TYPES).join(', ') + '\n' +
    '  Severity levels:  ' + Object.values(SEVERITY).join(', ')
  );

}(window));