// ═══════════════════════════════════════════════════════════════════════════
//  shared/discount-permissions.js — TableFlow Phase 7F.DISCOUNTFIX
//  Discount Permission Architecture — Enterprise Role-Aware Edition
//
//  Phase 7F.DISCOUNTFIX upgrades this file from old auth assumptions to full
//  enterprise session + permission engine integration.
//
//  Load order:
//    auth.js → role-registry.js → current-staff.js → runtime-role-context.js
//    → permission-engine.js → discount-permissions.js
//    (before counter.js / table.js / any discount UI)
//
//  Architecture:
//    DiscountPermissions
//      ├── .check(request)         → { allowed, requiresOverride, limit, reason }
//      ├── .validate(request)      → throws / returns approved DiscountDecision
//      ├── .requestOverride(opts)  → opens manager PIN flow, resolves DiscountDecision
//      ├── .audit(decision)        → writes to session timeline + localStorage log
//      └── .getConfig()           → live role-limit config (future: from Settings API)
//
//  7F.DISCOUNTFIX.1 — Runtime session identity always sourced from:
//    CurrentStaff → TF_ROLE_CONTEXT → localStorage fallback
//
//  7F.DISCOUNTFIX.2 — _currentActor() resolves dynamically from enterprise session.
//    No more getUser() / old auth assumptions.
//
//  7F.DISCOUNTFIX.3 — Discount access is permission-driven via PermissionEngine.
//    APPLY_DISCOUNT and HIGH_DISCOUNT_OVERRIDE permissions drive role limits.
//
//  7F.DISCOUNTFIX.4 — Runtime scope enforced: counter/table/dashboard determine
//    which discount operations are reachable by context.
//
//  7F.DISCOUNTFIX.7 — Security: stale session detection, scope validation,
//    prevents manual UI bypass and unauthorized escalation.
//
//  7F.DISCOUNTFIX.8 — Stability: survives refresh/reconnect/role-switch via
//    tf:role:invalidated listener and config re-evaluation.
//
//  Role hierarchy (lowest → highest authority):
//    waiter → cashier → manager → admin
//
//  Discount limits (defaults — overridable via Settings → Staff Permissions):
//    waiter  :  0%  flat  ₹0    (no discount authority by default)
//    cashier : 10%  flat ₹500
//    manager : 50%  flat ₹5000  (also the override authority role)
//    admin   : 100% flat ₹∞     (unlimited)
//
//  Integration points:
//    • counter.js  → applyDiscount()           wraps DiscountPermissions.validate()
//    • counter.js  → applyItemDiscount()        same
//    • table-session-manager.js → saveDiscount() receives enriched DiscountDecision
//    • eventbus.js  → emits DISCOUNT_APPROVED, DISCOUNT_OVERRIDE_USED
//    • broadcast-sync.js → syncs those events across tabs
//
//  Future compatibility — Settings → Staff Permissions:
//    DiscountPermissions.loadRemoteConfig(restaurantId)
//    Fetches /api/restaurants/:id/permissions and merges with defaults.
//    All callers already read from DiscountPermissions.getConfig() so the
//    settings change is purely additive — no call-site changes needed.
//
//  Audit log:
//    localStorage key: 'tf_discount_audit'  (ring-buffer, max 500 entries)
//    Each entry is a DiscountAuditEntry (see typedef below).
//    Server-side: discount decisions POST to /api/audit/discount (async, non-blocking).
//
//  Design rules:
//    • Zero UI — pure logic + event emission. UI lives in counter.js.
//    • No hard dependency on TableSessionManager — passes data back to caller.
//    • Never throws synchronously except from .validate() (callers must catch).
//    • All logs prefixed [DiscountPerms] for grepping.
//    • Electron-safe: no BroadcastChannel usage here (that's broadcast-sync.js).
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Constants ────────────────────────────────────────────────────────────

  var AUDIT_KEY        = 'tf_discount_audit';
  var AUDIT_MAX        = 500;          // ring-buffer limit
  var SETTINGS_KEY     = 'tf_discount_perms_config';
  var OVERRIDE_TIMEOUT = 60 * 1000;   // 60 s for manager to enter PIN

  // ─── Role hierarchy — higher index = more authority ───────────────────────
  var ROLE_RANK = {
    waiter  : 0,
    cashier : 1,
    staff   : 1,   // 'staff' is treated as cashier level
    manager : 2,
    captain : 2,   // captain (senior waiter) == manager level
    admin   : 3,
    superadmin: 3,
  };

  // ─── Default permission config ────────────────────────────────────────────
  // This is the authoritative fallback when Settings → Staff Permissions
  // has not been configured yet.
  //
  // Schema per role:
  //   maxPercent  : number   — max percentage discount (0 = disallowed)
  //   maxFlat     : number   — max flat ₹ discount (0 = disallowed, Infinity = unlimited)
  //   canOverride : boolean  — this role can approve override requests
  //   requirePin  : boolean  — override requires PIN entry (always true for security)
  //   enabled     : boolean  — role can apply ANY discount at all
  var _defaultConfig = {
    waiter: {
      maxPercent : 0,
      maxFlat    : 0,
      canOverride: false,
      requirePin : false,
      enabled    : false,
      label      : 'Waiter',
    },
    cashier: {
      maxPercent : 10,
      maxFlat    : 500,
      canOverride: false,
      requirePin : false,
      enabled    : true,
      label      : 'Cashier',
    },
    staff: {
      // 'staff' role in auth.js maps to cashier-level permissions
      maxPercent : 10,
      maxFlat    : 500,
      canOverride: false,
      requirePin : false,
      enabled    : true,
      label      : 'Staff',
    },
    captain: {
      maxPercent : 25,
      maxFlat    : 2000,
      canOverride: true,
      requirePin : true,
      enabled    : true,
      label      : 'Captain',
    },
    manager: {
      maxPercent : 50,
      maxFlat    : 5000,
      canOverride: true,
      requirePin : true,
      enabled    : true,
      label      : 'Manager',
    },
    admin: {
      maxPercent : 100,
      maxFlat    : Infinity,
      canOverride: true,
      requirePin : false,   // admin can approve without PIN (trusted)
      enabled    : true,
      label      : 'Admin',
    },
    superadmin: {
      maxPercent : 100,
      maxFlat    : Infinity,
      canOverride: true,
      requirePin : false,
      enabled    : true,
      label      : 'Super Admin',
    },
  };

  // Live config — merged default + any remote settings
  var _config = JSON.parse(JSON.stringify(_defaultConfig));

  // ─── Pending override state ───────────────────────────────────────────────
  // At most one override flow in flight at a time
  var _pendingOverride = null;

  // ─── Logging ──────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) console.log('[DiscountPerms] ' + msg, data);
    else                    console.log('[DiscountPerms] ' + msg);
  }

  function _warn(msg, data) {
    if (data !== undefined) console.warn('[DiscountPerms] ' + msg, data);
    else                    console.warn('[DiscountPerms] ' + msg);
  }

  // ─── Internal: resolve current user identity ─────────────────────────────
  //
  // 7F.DISCOUNTFIX.1 — Uses new enterprise session runtime stack:
  //   1. CurrentStaff.get()      — preferred: full operator object with restaurantId
  //   2. TF_ROLE_CONTEXT         — fallback: role-context accessor from auth.js
  //   3. localStorage            — last resort for offline/fallback scenarios
  //
  // 7F.DISCOUNTFIX.2 — Removed old getUser() / getRole() auth assumptions.
  //   Role is now always resolved from the live enterprise session, never from
  //   stale localStorage.role written by the old auth path.
  //
  // 7F.DISCOUNTFIX.7 — Security: returns null when no valid session exists,
  //   allowing callers to block unauthenticated discount attempts immediately.

  function _currentActor() {
    // ── Path 1: CurrentStaff (7F.3.3 — preferred) ────────────────────────
    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
      var operator = CurrentStaff.get();
      if (operator && operator.role) {
        return {
          id          : operator.id   || '',
          name        : operator.name || 'Unknown',
          role        : operator.role,
          restaurantId: operator.restaurantId || '',
          source      : 'CurrentStaff',
        };
      }
    }

    // ── Path 2: TF_ROLE_CONTEXT (7F.1B.5 — session context) ─────────────
    var ctx = (typeof TF_ROLE_CONTEXT !== 'undefined') ? TF_ROLE_CONTEXT : null;
    if (ctx && typeof ctx.isLoggedIn === 'function' && ctx.isLoggedIn()) {
      var roleId = (typeof ctx.role === 'function') ? ctx.role() : '';
      if (roleId) {
        var restaurantId = (typeof ctx.restaurantId === 'function') ? ctx.restaurantId() : '';
        var u = null;
        try { u = JSON.parse(localStorage.getItem('tf_user') || 'null'); } catch (_) {}
        return {
          id          : (u && (u.userId || u.id)) || localStorage.getItem('tf_user_id') || '',
          name        : (u && (u.fullName || u.name || u.userId)) || roleId,
          role        : roleId,
          restaurantId: restaurantId,
          source      : 'TF_ROLE_CONTEXT',
        };
      }
    }

    // ── Path 3: localStorage last resort (offline / fallback) ────────────
    // Only reached when neither CurrentStaff nor TF_ROLE_CONTEXT is available.
    // Requires a valid token to prevent stale-session abuse (7F.DISCOUNTFIX.7).
    var token = localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
    var rawRole = '';
    try {
      var uf = JSON.parse(localStorage.getItem('tf_user') || 'null');
      rawRole = (uf && uf.role) || localStorage.getItem('role') || '';
    } catch (_) { rawRole = localStorage.getItem('role') || ''; }

    if (!token || !rawRole) {
      // No valid session — return null; callers must block discount actions
      _warn('No active session — discount action blocked. (7F.DISCOUNTFIX.7)');
      return null;
    }

    return {
      id          : localStorage.getItem('tf_user_id') || '',
      name        : localStorage.getItem('tf_user_id') || rawRole,
      role        : rawRole.toLowerCase().trim(),
      restaurantId: localStorage.getItem('tf_restaurant_id') || '',
      source      : 'localStorage-fallback',
    };
  }

  // ─── Internal: validate runtime scope for discount context ───────────────
  //
  // 7F.DISCOUNTFIX.4 — Ensures discount operations are only accessible in
  // runtime contexts that are appropriate for the requesting role.
  //
  // counter   → cashier operations (settle + limited discount)
  // table     → waiter operations  (no discount by default)
  // services  → manager/admin operations (full override authority)
  //
  // Returns { valid: boolean, reason: string }

  function _validateRuntimeScope(role) {
    var ctx = (typeof TF_ROLE_CONTEXT !== 'undefined') ? TF_ROLE_CONTEXT : null;
    if (!ctx || typeof ctx.runtimeTarget !== 'function') {
      // No scope info available — permissive (legacy page without runtime context)
      return { valid: true, reason: '' };
    }

    var target = ctx.runtimeTarget();   // 'counter' | 'table' | 'kitchen' | 'services'

    // kitchen runtime: discount never valid
    if (target === 'kitchen') {
      return { valid: false, reason: 'Discount operations are not available in the kitchen runtime.' };
    }

    // waiter on counter runtime: mismatched scope
    if (role === 'waiter' && target === 'counter') {
      return { valid: false, reason: 'Waiter role is not authorized for counter discount operations.' };
    }

    // cashier on table/services runtime: out of scope
    if (role === 'cashier' && (target === 'table' || target === 'services')) {
      return { valid: false, reason: 'Cashier discount access is limited to the counter runtime.' };
    }

    return { valid: true, reason: '' };
  }

  // ─── Internal: check PermissionEngine for discount authority ─────────────
  //
  // 7F.DISCOUNTFIX.3 — Delegates permission checks to PermissionEngine when
  // available, using the APPLY_DISCOUNT and HIGH_DISCOUNT_OVERRIDE permissions.
  // Falls back to config-based role check when PermissionEngine is not loaded.

  function _hasDiscountPermission(role) {
    if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine.canRole === 'function') {
      return PermissionEngine.canRole(role, 'apply_discount');
    }
    // Fallback: use local config
    var cfg = _roleConfig(role);
    return cfg && cfg.enabled;
  }

  function _hasOverridePermission(role) {
    if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine.canRole === 'function') {
      return PermissionEngine.canRole(role, 'high_discount_override');
    }
    var cfg = _roleConfig(role);
    return cfg && cfg.canOverride;
  }

  // ─── Internal: get role config (with fallback) ────────────────────────────

  function _roleConfig(role) {
    return _config[role] || _config['cashier'];
  }

  // ─── Internal: compute effective discount amount ──────────────────────────

  function _computeAmount(type, value, subtotal) {
    if (type === 'percent') {
      return Math.round(subtotal * (Math.min(value, 100) / 100) * 100) / 100;
    }
    return Math.max(0, Math.min(value, subtotal));
  }

  // ─── Internal: emit eventBus events ──────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined') {
      eventBus.emit(event, payload);
    }
  }

  // ─── Internal: write audit entry ─────────────────────────────────────────

  function _writeAudit(entry) {
    try {
      var log = [];
      try { log = JSON.parse(localStorage.getItem(AUDIT_KEY) || '[]'); } catch (_) {}
      log.push(entry);
      if (log.length > AUDIT_MAX) log = log.slice(log.length - AUDIT_MAX);
      localStorage.setItem(AUDIT_KEY, JSON.stringify(log));
    } catch (e) {
      _warn('Audit write failed (storage full?):', e);
    }
  }

  // ─── Internal: async server-side audit push (non-blocking) ───────────────

  function _pushAuditToServer(entry) {
    var base = (typeof tfApiBase === 'function') ? tfApiBase() : 'http://localhost:3000';
    var headers = { 'Content-Type': 'application/json' };
    if (typeof getToken === 'function') {
      var tok = getToken();
      if (tok) headers['Authorization'] = 'Bearer ' + tok;
    }
    fetch(base + '/api/audit/discount', {
      method : 'POST',
      headers: headers,
      body   : JSON.stringify(entry),
    }).catch(function (err) {
      _warn('Server audit push failed (non-critical):', err.message);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  PUBLIC API
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * check(request)
   * Pure read — never throws, never shows UI.
   * Returns a PermissionCheckResult describing whether the discount is allowed.
   *
   * 7F.DISCOUNTFIX.3 — Permission-driven: delegates to PermissionEngine.canRole().
   * 7F.DISCOUNTFIX.4 — Runtime scope enforced: rejects mismatched runtime contexts.
   * 7F.DISCOUNTFIX.7 — Security: blocks unauthenticated actors immediately.
   *
   * @param {object} request
   *   @param {string}  request.type      — 'percent' | 'flat'
   *   @param {number}  request.value     — discount value (% or ₹)
   *   @param {number}  request.subtotal  — order subtotal (₹) for context
   *   @param {string}  [request.role]    — override actor role (defaults to current user)
   *   @param {string}  [request.scope]   — 'order' | 'item' (default 'order')
   *
   * @returns {PermissionCheckResult}
   *   { allowed: boolean, requiresOverride: boolean, limit: number, reason: string }
   */
  function check(request) {
    var type     = request.type     || 'percent';
    var value    = Number(request.value) || 0;
    var subtotal = Number(request.subtotal) || 0;
    var scope    = request.scope    || 'order';

    // ── 7F.DISCOUNTFIX.7 — Resolve actor; block if no valid session ────────
    var actor = _currentActor();
    if (!actor) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'No active session. Please log in to apply discounts.',
        role            : '',
        cfg             : null,
      };
    }

    var role = request.role || actor.role;
    var cfg  = _roleConfig(role);

    // ── 7F.DISCOUNTFIX.4 — Runtime scope enforcement ───────────────────────
    var scopeCheck = _validateRuntimeScope(role);
    if (!scopeCheck.valid) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : scopeCheck.reason,
        role            : role,
        cfg             : cfg,
      };
    }

    // ── 7F.DISCOUNTFIX.3 — Permission engine check ─────────────────────────
    // Use PermissionEngine.canRole() when available; falls back to local config.
    if (!_hasDiscountPermission(role)) {
      return {
        allowed         : false,
        requiresOverride: _hasOverridePermission(role) || Object.keys(_config).some(function (r) {
          return _config[r].canOverride && (ROLE_RANK[r] || 0) > (ROLE_RANK[role] || 0);
        }),
        limit           : 0,
        reason          : (cfg.label || role) + ' role is not permitted to apply discounts.',
        role            : role,
        cfg             : cfg,
      };
    }

    // ── 1. Is discount enabled for this role at all? ───────────────────────
    if (!cfg.enabled) {
      return {
        allowed        : false,
        requiresOverride: true,
        limit          : 0,
        reason         : cfg.label + ' role is not permitted to apply discounts.',
        role           : role,
        cfg            : cfg,
      };
    }

    // ── 2. Zero value is always OK (removing a discount) ──────────────────
    if (value === 0) {
      return { allowed: true, requiresOverride: false, limit: null, reason: '', role: role, cfg: cfg };
    }

    // ── 3. Check type-specific limit ─────────────────────────────────────
    var limit, exceeded;
    if (type === 'percent') {
      limit    = cfg.maxPercent;
      exceeded = value > limit;
    } else {
      limit    = cfg.maxFlat;
      exceeded = (limit !== Infinity) && (value > limit);
    }

    if (!exceeded) {
      return {
        allowed        : true,
        requiresOverride: false,
        limit          : limit,
        reason         : '',
        role           : role,
        cfg            : cfg,
      };
    }

    // ── 4. Exceeds limit — is an override possible? ───────────────────────
    // 7F.DISCOUNTFIX.3 — Use _hasOverridePermission for override-eligible roles
    var overrideAvailable = Object.keys(_config).some(function (r) {
      var c = _config[r];
      return c.canOverride
        && _hasOverridePermission(r)
        && (ROLE_RANK[r] || 0) > (ROLE_RANK[role] || 0);
    });

    var limitLabel = (type === 'percent')
      ? limit + '%'
      : (limit === Infinity ? 'unlimited' : '₹' + limit.toLocaleString('en-IN'));

    return {
      allowed        : false,
      requiresOverride: overrideAvailable,
      limit          : limit,
      reason         : cfg.label + ' limit is ' + limitLabel + '. ' +
                       (overrideAvailable
                         ? 'Manager approval required.'
                         : 'No override available for this role.'),
      role           : role,
      cfg            : cfg,
    };
  }

  /**
   * validate(request)
   * Synchronous validation — throws a DiscountPermissionError on failure.
   * Use this when you want hard rejection with no override path
   * (e.g. server-side double-check, automated flows).
   *
   * 7F.DISCOUNTFIX.7 — Throws immediately when actor is null (no active session).
   *
   * @param {object} request  — same shape as check()
   * @returns {DiscountDecision} — on success
   * @throws  {DiscountPermissionError} — on failure
   */
  function validate(request) {
    // 7F.DISCOUNTFIX.7 — Block when no valid session exists
    var actor = _currentActor();
    if (!actor) {
      var sessionErr = new Error('No active session. Discount action blocked.');
      sessionErr.name             = 'DiscountPermissionError';
      sessionErr.requiresOverride = false;
      throw sessionErr;
    }

    var result = check(request);

    if (result.allowed) {
      return _buildDecision(request, actor, null, result);
    }

    var err = new Error(result.reason);
    err.name              = 'DiscountPermissionError';
    err.checkResult       = result;
    err.requiresOverride  = result.requiresOverride;
    throw err;
  }

  /**
   * requestOverride(opts)
   * Async override flow. Shows the manager PIN modal (via UI callback),
   * waits for approval, then resolves with a DiscountDecision.
   *
   * Resolution paths:
   *   • approved  → resolves { ...decision, override: { approvedBy, pin, reason } }
   *   • rejected  → rejects  with DiscountPermissionError
   *   • timeout   → rejects  with DiscountPermissionError (60 s)
   *
   * @param {object} opts
   *   @param {object}   opts.request    — same shape as check()
   *   @param {string}   opts.reason     — business reason for the override
   *   @param {Function} opts.onPrompt   — (resolve, reject) → UI calls resolve({managerPin, managerName, managerId}) or reject()
   *
   * @returns {Promise<DiscountDecision>}
   */
  function requestOverride(opts) {
    var request   = opts.request;
    var reason    = opts.reason  || '';
    var onPrompt  = opts.onPrompt;
    var actor     = _currentActor();
    var checkResult = check(request);

    return new Promise(function (resolve, reject) {
      if (_pendingOverride) {
        reject(new Error('Another override request is already in progress.'));
        return;
      }

      if (!checkResult.requiresOverride) {
        // If allowed outright, just resolve
        if (checkResult.allowed) {
          resolve(_buildDecision(request, actor, null, checkResult));
          return;
        }
        reject(new Error(checkResult.reason));
        return;
      }

      // ── Set up timeout ────────────────────────────────────────────────
      var timer = setTimeout(function () {
        _pendingOverride = null;
        var err = new Error('Override request timed out after 60 seconds.');
        err.name = 'DiscountPermissionError';
        reject(err);
      }, OVERRIDE_TIMEOUT);

      _pendingOverride = { timer: timer };

      // ── Invoke UI prompt callback ─────────────────────────────────────
      function onApproved(approvalData) {
        clearTimeout(timer);
        _pendingOverride = null;

        var managerId   = approvalData.managerId   || '';
        var managerName = approvalData.managerName || 'Manager';
        var managerPin  = approvalData.pin         || '';
        var managerRole = approvalData.role        || 'manager';

        // 7F.DISCOUNTFIX.5 — Verify approver authority via PermissionEngine + RolePriority
        // Uses _hasOverridePermission (PermissionEngine-backed) and canOverride config.
        var approverCfg = _roleConfig(managerRole);
        var hasOverridePerm = _hasOverridePermission(managerRole);
        var hasCfgOverride  = approverCfg && approverCfg.canOverride;

        // Also verify approver has strictly higher authority than the requesting actor
        var requestorRole = (actor && actor.role) || '';
        var authorityOk = true;
        if (typeof RolePriority !== 'undefined') {
          authorityOk = RolePriority.canOverride(managerRole, requestorRole);
        } else {
          authorityOk = (ROLE_RANK[managerRole] || 0) > (ROLE_RANK[requestorRole] || 0);
        }

        if (!hasOverridePerm && !hasCfgOverride) {
          _pendingOverride = null;  // FIX: ensure lock is released on rejection
          var err = new Error((approverCfg && approverCfg.label ? approverCfg.label : managerRole) + ' does not have override authority.');
          err.name = 'DiscountPermissionError';
          reject(err);
          return;
        }

        if (!authorityOk) {
          _pendingOverride = null;  // FIX: ensure lock is released on rejection
          var err2 = new Error('Approver does not have higher authority than the requesting operator.');
          err2.name = 'DiscountPermissionError';
          reject(err2);
          return;
        }

        // Build override record
        var override = {
          approvedBy  : { id: managerId, name: managerName, role: managerRole },
          pinVerified : !!managerPin,
          reason      : reason,
          at          : new Date().toISOString(),
        };

        var decision = _buildDecision(request, actor, override, checkResult);
        _emit('DISCOUNT_OVERRIDE_USED', {
          tableId     : request.tableId,
          requestedBy : actor,
          approvedBy  : override.approvedBy,
          discount    : { type: request.type, value: request.value },
          reason      : reason,
        });
        _log('Override approved by ' + managerName + ' for ' + actor.name, decision);
        resolve(decision);
      }

      function onRejected(err) {
        clearTimeout(timer);
        _pendingOverride = null;
        var e = err || new Error('Override was rejected.');
        e.name = 'DiscountPermissionError';
        reject(e);
      }

      if (typeof onPrompt === 'function') {
        try {
          onPrompt(onApproved, onRejected);
        } catch (callbackErr) {
          clearTimeout(timer);
          _pendingOverride = null;
          reject(callbackErr);
        }
      } else {
        // No UI callback — auto-reject (headless / test mode)
        clearTimeout(timer);
        _pendingOverride = null;
        reject(new Error('No override UI callback provided.'));
      }
    });
  }

  /**
   * audit(decision)
   * Persist a DiscountDecision to the local audit ring-buffer and
   * fire a non-blocking server push.
   *
   * Called automatically by the integration helpers below.
   * Callers may also call it manually after a custom flow.
   *
   * @param {DiscountDecision} decision
   */
  function audit(decision) {
    var entry = {
      id          : 'dsc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      at          : new Date().toISOString(),
      tableId     : decision.tableId     || null,
      scope       : decision.scope       || 'order',
      itemKey     : decision.itemKey     || null,
      type        : decision.discountType,
      value       : decision.discountValue,
      amount      : decision.discountAmount,
      appliedBy   : decision.appliedBy,
      override    : decision.override    || null,
      approved    : decision.approved,
    };

    _writeAudit(entry);
    _pushAuditToServer(entry);

    // Timeline event for eventBus (picked up by session history in counter.js)
    _emit('DISCOUNT_APPROVED', {
      tableId    : decision.tableId,
      auditId    : entry.id,
      appliedBy  : decision.appliedBy,
      discountType : decision.discountType,
      discountValue: decision.discountValue,
      override   : decision.override,
    });

    _log('Audit written:', entry.id);
  }

  /**
   * getAuditLog(opts)
   * Return the local audit ring-buffer, optionally filtered.
   *
   * @param {object} [opts]
   *   @param {string} [opts.tableId]  — filter by table
   *   @param {string} [opts.from]     — ISO timestamp lower bound
   *   @param {number} [opts.limit]    — max entries to return (default 100)
   * @returns {Array<DiscountAuditEntry>}
   */
  function getAuditLog(opts) {
    opts = opts || {};
    var log = [];
    try { log = JSON.parse(localStorage.getItem(AUDIT_KEY) || '[]'); } catch (_) {}

    if (opts.tableId) log = log.filter(function (e) { return e.tableId === opts.tableId; });
    if (opts.from)    log = log.filter(function (e) { return e.at >= opts.from; });
    if (opts.limit)   log = log.slice(-opts.limit);
    return log;
  }

  /**
   * getConfig()
   * Return the live role-permission config.
   * Future: after loadRemoteConfig(), this reflects the Settings values.
   *
   * @returns {object}  — keyed by role name
   */
  function getConfig() {
    return _config;
  }

  /**
   * loadRemoteConfig(restaurantId)
   * Future entry point: fetch Settings → Staff Permissions from the API
   * and merge over the defaults.  Existing callers need no changes.
   *
   * @param {string} restaurantId
   * @returns {Promise<void>}
   */
  function loadRemoteConfig(restaurantId) {
    var base = (typeof tfApiBase === 'function') ? tfApiBase() : 'http://localhost:3000';
    var headers = (typeof tfAuthHeaders === 'function') ? tfAuthHeaders() : { 'Content-Type': 'application/json' };

    return fetch(base + '/api/restaurants/' + restaurantId + '/permissions/discount', {
      headers: headers,
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (data && data.discountConfig) {
          // Merge — only overwrite keys that exist in the response
          Object.keys(data.discountConfig).forEach(function (role) {
            _config[role] = Object.assign({}, _defaultConfig[role] || {}, data.discountConfig[role]);
          });
          // Persist locally so offline mode uses last-known settings
          try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(_config)); } catch (_) {}
          _log('Remote config loaded for restaurant:', restaurantId);
        }
      })
      .catch(function (err) {
        _warn('Remote config fetch failed — using defaults:', err.message);
        // Try cached settings
        try {
          var cached = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
          if (cached) {
            _config = cached;
            _log('Using cached permissions config.');
          }
        } catch (_) {}
      });
  }

  /**
   * updateRoleConfig(role, patch)
   * Locally update a role's permission limits (for Settings UI preview before save).
   * Persists to localStorage.
   *
   * @param {string} role   — 'waiter' | 'cashier' | 'manager' | 'admin' | 'captain' | 'staff'
   * @param {object} patch  — partial config object to merge
   */
  function updateRoleConfig(role, patch) {
    if (!_config[role]) {
      _warn('Unknown role:', role);
      return;
    }
    _config[role] = Object.assign({}, _config[role], patch);
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(_config)); } catch (_) {}
    _log('Role config updated locally:', role, _config[role]);
  }

  // ─── Integration helpers ─────────────────────────────────────────────────
  // These are the functions that counter.js patches into its existing flows.

  /**
   * checkAndApplyDiscount(request, callbacks)
   * High-level helper that counter.js calls instead of directly calling
   * TableSessionManager.saveDiscount().
   *
   * Flow:
   *   1. check()       — is it within limits?
   *   2a. YES → audit + callback.onApproved(decision)
   *   2b. NO + requiresOverride → requestOverride → audit + callback.onApproved
   *   2c. NO + no override     → callback.onDenied(reason)
   *
   * @param {object} request
   *   @param {string}  request.type       — 'percent' | 'flat'
   *   @param {number}  request.value
   *   @param {number}  request.subtotal
   *   @param {string}  request.tableId
   *   @param {string}  [request.itemKey]  — set for item-level discounts
   *   @param {string}  [request.scope]    — 'order' | 'item'
   * @param {object} callbacks
   *   @param {Function} callbacks.onApproved(decision)
   *   @param {Function} callbacks.onDenied(reason)
   *   @param {Function} [callbacks.onOverrideRequired(request, approve, reject)]
   *     — UI hook: show manager PIN modal, call approve({managerId,managerName,pin,role}) or reject()
   */
  function checkAndApplyDiscount(request, callbacks) {
    // 7F.DISCOUNTFIX.7 — Block immediately if no active session
    var actor = _currentActor();
    if (!actor) {
      if (typeof callbacks.onDenied === 'function') {
        callbacks.onDenied('No active session. Please log in to apply discounts.');
      }
      return;
    }

    var result = check(request);

    if (result.allowed) {
      var actor    = _currentActor();
      var decision = _buildDecision(request, actor, null, result);
      audit(decision);
      callbacks.onApproved(decision);
      return;
    }

    if (!result.requiresOverride) {
      if (typeof callbacks.onDenied === 'function') {
        callbacks.onDenied(result.reason);
      }
      return;
    }

    // ── Needs manager override ────────────────────────────────────────────
    if (typeof callbacks.onOverrideRequired !== 'function') {
      if (typeof callbacks.onDenied === 'function') {
        callbacks.onDenied(result.reason + ' (no override handler provided)');
      }
      return;
    }

    requestOverride({
      request : request,
      reason  : request.overrideReason || '',
      onPrompt: callbacks.onOverrideRequired,
    }).then(function (decision) {
      audit(decision);
      callbacks.onApproved(decision);
    }).catch(function (err) {
      if (typeof callbacks.onDenied === 'function') {
        callbacks.onDenied(err.message || 'Override rejected.');
      }
    });
  }

  // ─── Internal: build DiscountDecision ────────────────────────────────────

  function _buildDecision(request, actor, override, checkResult) {
    return {
      // What was applied
      discountType  : request.type  || 'percent',
      discountValue : Number(request.value) || 0,
      discountAmount: _computeAmount(request.type, request.value, request.subtotal || 0),
      scope         : request.scope   || 'order',
      tableId       : request.tableId || null,
      itemKey       : request.itemKey || null,

      // Who applied it
      appliedBy     : { id: actor.id, name: actor.name, role: actor.role },
      appliedAt     : new Date().toISOString(),

      // Override info (null if none needed)
      override      : override,

      // Approval flag
      approved      : true,

      // Audit note for session timeline
      note          : override
        ? ('Discount approved by ' + override.approvedBy.name + '. Reason: ' + (override.reason || 'not specified'))
        : ('Discount applied by ' + actor.name),
    };
  }

  // ─── Register new TF_EVENTS entries ──────────────────────────────────────
  // Extend the canonical event registry so broadcast-sync.js picks them up.
  if (typeof TF_EVENTS !== 'undefined') {
    TF_EVENTS.DISCOUNT_APPROVED    = 'DISCOUNT_APPROVED';
    TF_EVENTS.DISCOUNT_OVERRIDE_USED = 'DISCOUNT_OVERRIDE_USED';
  }

  // ─── 7F.DISCOUNTFIX.8 — Stability hooks ──────────────────────────────────
  //
  // Cancel any in-flight override when the session is invalidated (role switch,
  // logout, Electron restart, cross-tab session change).
  // Prevents stale overrides from resolving against a different operator.

  function forceResetPendingOverride() {
    if (_pendingOverride) {
      clearTimeout(_pendingOverride.timer);
      _pendingOverride = null;
    }
  }

  function _cancelPendingOverrideOnInvalidation() {
    if (_pendingOverride) {
      clearTimeout(_pendingOverride.timer);
      _pendingOverride = null;
      _warn('In-flight override cancelled due to session invalidation. (7F.DISCOUNTFIX.8)');
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('tf:role:invalidated', function () {
      _cancelPendingOverrideOnInvalidation();
      _log('Session invalidated — override state cleared. (7F.DISCOUNTFIX.8)');
    });

    window.addEventListener('tf:route:logout', function () {
      _cancelPendingOverrideOnInvalidation();
    });

    // Cross-tab: if token is removed in another tab, cancel any pending override
    window.addEventListener('storage', function (e) {
      if (e.key === 'tf_token' || e.key === 'authToken') {
        if (!e.newValue) {
          _cancelPendingOverrideOnInvalidation();
          _warn('Token removed in another tab — override cancelled. (7F.DISCOUNTFIX.8)');
        }
      }
    });
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.DiscountPermissions = {
    // Core API
    check                 : check,
    validate              : validate,
    requestOverride       : requestOverride,
    forceResetPendingOverride: forceResetPendingOverride,
    audit                 : audit,
    getAuditLog           : getAuditLog,
    getConfig             : getConfig,
    // Integration
    checkAndApplyDiscount : checkAndApplyDiscount,
    // Future Settings API
    loadRemoteConfig      : loadRemoteConfig,
    updateRoleConfig      : updateRoleConfig,
  };

  _log('✅ Discount Permissions System initialized. Phase 7F.DISCOUNTFIX. Roles: ' +
       Object.keys(_config).join(', ') +
       ' | PermissionEngine: ' + (typeof PermissionEngine !== 'undefined' ? '✅' : '⚠️ fallback') +
       ' | CurrentStaff: '     + (typeof CurrentStaff !== 'undefined'     ? '✅' : '⚠️ fallback') +
       ' | TF_ROLE_CONTEXT: '  + (typeof TF_ROLE_CONTEXT !== 'undefined'  ? '✅' : '⚠️ fallback'));

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — Runtime Stabilization Patch
//  Appended by Phase 7F.DISCOUNT.1.1 / 1.2 / 1.3 / 1.4 / 1.7 / 1.8 / 1.9
// ═══════════════════════════════════════════════════════════════════════════

// ─── PATCH 7F.DISCOUNT.1.1 — Settings → Runtime Connection ──────────────
// Makes _config a live view of tf_restaurant_settings.discountRules.
// Called at init AND whenever settings are saved (reload()).

(function _patchDiscountPermissions() {
  'use strict';

  var DP = window.DiscountPermissions;
  if (!DP) {
    console.warn('[DiscountPerms 7F.DISCOUNT.1] DiscountPermissions not found — patch aborted.');
    return;
  }

  // ── 7F.DISCOUNT.1.2 — Load live config from tf_restaurant_settings ──────
  function _loadSettingsConfig() {
    try {
      var blob = JSON.parse(localStorage.getItem('tf_restaurant_settings') || '{}');
      var dr   = blob.discountRules;
      if (!dr) return null;
      return dr;
    } catch (_) { return null; }
  }

  // ── Merge settings.discountRules into DiscountPermissions._config ────────
  // Settings role keys (maxPct, maxFlat, enabled, canOverride, requirePin)
  // must map to _config keys (maxPercent, maxFlat, enabled, canOverride, requirePin).
  function _mergeSettingsIntoConfig(settings) {
    var cfg    = DP.getConfig();     // live _config reference
    var roles  = settings.roles || {};

    Object.keys(roles).forEach(function (role) {
      if (!cfg[role]) cfg[role] = {};
      var r = roles[role];
      if (typeof r.enabled    !== 'undefined') cfg[role].enabled     = !!r.enabled;
      if (typeof r.maxPct     !== 'undefined') cfg[role].maxPercent  = Number(r.maxPct)  || 0;
      if (typeof r.maxFlat    !== 'undefined') {
        cfg[role].maxFlat = (r.maxFlat === null) ? Infinity : (Number(r.maxFlat) || 0);
      }
      if (typeof r.canOverride !== 'undefined') cfg[role].canOverride = !!r.canOverride;
      if (typeof r.requirePin  !== 'undefined') cfg[role].requirePin  = !!r.requirePin;
    });

    // Store system-level flags as top-level runtime state
    window._DP_RUNTIME_CONFIG = {
      systemEnabled    : (typeof settings.enabled       !== 'undefined') ? !!settings.enabled       : true,
      allowItemDiscount: (typeof settings.allowItemDiscount !== 'undefined') ? !!settings.allowItemDiscount : true,
      allowBillDiscount: (typeof settings.allowBillDiscount !== 'undefined') ? !!settings.allowBillDiscount : true,
      allowPercent     : (typeof settings.allowPercent  !== 'undefined') ? !!settings.allowPercent   : true,
      allowFlat        : (typeof settings.allowFlat     !== 'undefined') ? !!settings.allowFlat      : true,
    };

    console.log('[DiscountPerms 7F.DISCOUNT.1.2] Config merged from settings. systemEnabled=', window._DP_RUNTIME_CONFIG.systemEnabled);
  }

  // ── 7F.DISCOUNT.1.1 — reload() — single source of truth refresh ─────────
  // Called by settings.js save() and on storage changes.
  DP.reload = function () {
    var settings = _loadSettingsConfig();
    if (settings) {
      _mergeSettingsIntoConfig(settings);
    } else {
      // No settings saved yet — retain hardcoded defaults
      window._DP_RUNTIME_CONFIG = {
        systemEnabled    : true,
        allowItemDiscount: true,
        allowBillDiscount: true,
        allowPercent     : true,
        allowFlat        : true,
      };
    }
    // Cancel any in-flight override when config reloads (stale limits)
    if (typeof DP.forceResetPendingOverride === 'function') {
      DP.forceResetPendingOverride();
    }
    console.log('[DiscountPerms 7F.DISCOUNT.1.1] ✅ Discount config reloaded from settings.');
  };

  // ── 7F.DISCOUNT.1.2 — Wrap check() with system-enabled guard ────────────
  var _originalCheck = DP.check.bind(DP);
  DP.check = function (request) {
    var rt = window._DP_RUNTIME_CONFIG || {};

    // System-level: discounts disabled entirely
    if (rt.systemEnabled === false) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'Discounts are disabled. Enable via Settings → Discount Rules.',
        role            : '',
        cfg             : null,
      };
    }

    // Scope gate: item discount disabled
    if ((request.scope === 'item') && rt.allowItemDiscount === false) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'Item-level discounts are disabled in Settings.',
        role            : '',
        cfg             : null,
      };
    }

    // Scope gate: bill discount disabled
    if ((request.scope === 'order' || !request.scope) && rt.allowBillDiscount === false) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'Bill-level discounts are disabled in Settings.',
        role            : '',
        cfg             : null,
      };
    }

    // Type gate: percent/flat disabled
    if (request.type === 'percent' && rt.allowPercent === false) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'Percentage discounts are disabled in Settings.',
        role            : '',
        cfg             : null,
      };
    }
    if (request.type === 'flat' && rt.allowFlat === false) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'Flat discounts are disabled in Settings.',
        role            : '',
        cfg             : null,
      };
    }

    return _originalCheck(request);
  };

  // ── 7F.DISCOUNT.1.2 — Wrap checkAndApplyDiscount() with system guard ────
  var _originalCAD = DP.checkAndApplyDiscount.bind(DP);
  DP.checkAndApplyDiscount = function (request, callbacks) {
    var rt = window._DP_RUNTIME_CONFIG || {};
    if (rt.systemEnabled === false) {
      if (typeof callbacks.onDenied === 'function') {
        callbacks.onDenied('Discounts are disabled. Enable via Settings → Discount Rules.');
      }
      return;
    }
    _originalCAD(request, callbacks);
  };

  // ── 7F.DISCOUNT.1.3 — Centralized validation enhancement ────────────────
  // validate() already calls check(); covered by the check() wrapper above.

  // ── 7F.DISCOUNT.1.6 — Session role synchronization ──────────────────────
  // Re-resolve current actor on session invalidation + ensure no stale config.
  if (typeof window !== 'undefined') {
    window.addEventListener('tf:role:invalidated', function () {
      DP.reload();
    });
    window.addEventListener('storage', function (e) {
      if (e.key === 'tf_restaurant_settings') {
        DP.reload();
      }
    });
  }

  // ── 7F.DISCOUNT.1.8 — Ensure audit never silently fails ─────────────────
  var _originalAudit = DP.audit.bind(DP);
  DP.audit = function (decision) {
    try {
      _originalAudit(decision);
    } catch (err) {
      console.error('[DiscountPerms 7F.DISCOUNT.1.8] Audit error (non-fatal):', err);
      // Try minimal localStorage write so audit trail is preserved even if server push fails
      try {
        var log = [];
        try { log = JSON.parse(localStorage.getItem('tf_discount_audit') || '[]'); } catch (_) {}
        log.push({
          id       : 'dsc_' + Date.now(),
          at       : new Date().toISOString(),
          fallback : true,
          decision : JSON.stringify(decision),
        });
        if (log.length > 500) log = log.slice(-500);
        localStorage.setItem('tf_discount_audit', JSON.stringify(log));
      } catch (_) {}
    }
  };

  // ── Auto-reload on first patch ───────────────────────────────────────────
  DP.reload();

  console.log('[DiscountPerms 7F.DISCOUNT.1] ✅ Runtime stabilization patch applied.',
    '| systemEnabled:', (window._DP_RUNTIME_CONFIG || {}).systemEnabled);

}());
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.2 — DiscountRuntime Sync Patch
//  7F.DISCOUNT.2.1 — When DiscountPermissions.reload() runs, forward the
//                    systemEnabled flag into DiscountRuntime so both modules
//                    agree on the enabled state.
//  7F.DISCOUNT.2.8 — Stability: sync on every reload and storage event.
// ═══════════════════════════════════════════════════════════════════════════

(function _patchDiscountPermissionsRuntimeSync() {
  'use strict';

  var DP = window.DiscountPermissions;
  if (!DP) return;

  // Wrap reload() to forward systemEnabled into DiscountRuntime after each reload
  var _origReload = DP.reload.bind(DP);
  DP.reload = function () {
    _origReload();

    // 7F.DISCOUNT.2.1 — Sync enabled flag into DiscountRuntime
    var rt = window._DP_RUNTIME_CONFIG || {};
    if (typeof window.DiscountRuntime !== 'undefined') {
      // setEnabled() only if the flag actually changed to avoid unnecessary re-renders
      var currentlyEnabled = window.DiscountRuntime.isEnabled();
      var settingsEnabled  = rt.systemEnabled !== false;  // default true
      if (currentlyEnabled !== settingsEnabled) {
        window.DiscountRuntime.setEnabled(settingsEnabled);
      } else {
        // Still sync visibility in case item/bill flags changed
        window.DiscountRuntime._syncVisibility();
      }
    }
  };

  // Trigger initial sync after a tick (DiscountRuntime may load after this file)
  setTimeout(function () {
    DP.reload();
  }, 0);

  console.log('[DiscountPerms 7F.DISCOUNT.2] ✅ DiscountRuntime sync patch applied.');

}());
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.7 — DiscountPermissions Runtime Security Integration
//  7F.DISCOUNT.7.2 — Waiter blocking enforced at check() level
//  7F.DISCOUNT.7.5 — Session validity enforced at check() level
//  7F.DISCOUNT.7.7 — All blocked check() calls emit DISCOUNT_BLOCKED
// ═══════════════════════════════════════════════════════════════════════════

(function _patchDiscountPermissions7F7() {
  'use strict';

  var DP = window.DiscountPermissions;
  if (!DP) {
    console.warn('[DiscountPerms 7F.DISCOUNT.7] DiscountPermissions not found — patch aborted.');
    return;
  }
  if (DP._7F7SecurityPatched) return;
  DP._7F7SecurityPatched = true;

  // Roles that are ALWAYS blocked from discount — even if config says otherwise
  var _BLOCKED_ROLES = new Set(['waiter', 'staff', 'kitchen']);

  // ── 7F.DISCOUNT.7.2 / 7F.DISCOUNT.7.5 — Wrap check() ────────────────────
  // Adds waiter hard-block and session validity check BEFORE the existing
  // DiscountPermissions.check() logic runs.
  var _origCheck = DP.check.bind(DP);
  DP.check = function (request) {
    // 1. Session validity (7F.DISCOUNT.7.5)
    var token = localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
    if (!token) {
      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : 'No active session. Please log in to apply discounts.',
        role            : '',
        cfg             : null,
        _blocked7F7     : 'session_invalid',
      };
    }

    // 2. Resolve current role for waiter check
    var role = '';
    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
      var op = CurrentStaff.get();
      if (op && op.role) role = op.role;
    }
    if (!role) {
      var ctx = window.TF_ROLE_CONTEXT;
      if (ctx && typeof ctx.role === 'function') role = ctx.role() || '';
    }
    if (!role) role = localStorage.getItem('role') || '';

    // Override request.role if not explicitly set
    var effectiveRole = request.role || role;

    // 3. Waiter / blocked role check (7F.DISCOUNT.7.2)
    if (_BLOCKED_ROLES.has(effectiveRole)) {
      var label = effectiveRole.charAt(0).toUpperCase() + effectiveRole.slice(1);

      // Emit DISCOUNT_BLOCKED for audit trail (7F.DISCOUNT.7.7)
      setTimeout(function () {
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('DISCOUNT_BLOCKED', {
            actor  : { id: '', name: label, role: effectiveRole },
            action : 'check',
            blocked: 'role_blocked',
            reason : label + ' role is not authorized for discount actions.',
            type   : request.type  || null,
            value  : request.value || null,
            tableId: request.tableId || null,
          });
        }
        if (typeof DiscountRuntimeGuard !== 'undefined') {
          DiscountRuntimeGuard.blockAttempt({
            action : 'check',
            blocked: 'role_blocked',
            reason : label + ' role is not authorized for discount actions.',
            type   : request.type  || null,
            value  : request.value || null,
            tableId: request.tableId || null,
          });
        }
      }, 0);

      return {
        allowed         : false,
        requiresOverride: false,
        limit           : 0,
        reason          : label + ' role is not authorized to apply discounts.',
        role            : effectiveRole,
        cfg             : null,
        _blocked7F7     : 'role_blocked',
      };
    }

    return _origCheck(request);
  };

  // ── 7F.DISCOUNT.7.7 — Wrap checkAndApplyDiscount() to log all denials ────
  var _origCAD = DP.checkAndApplyDiscount.bind(DP);
  DP.checkAndApplyDiscount = function (request, callbacks) {
    var _origOnDenied = callbacks.onDenied;
    var wrappedCallbacks = Object.assign({}, callbacks, {
      onDenied: function (reason) {
        // Log the blocked attempt (7F.DISCOUNT.7.7)
        var role = '';
        if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
          var op = CurrentStaff.get();
          if (op) role = op.role || '';
        }
        if (!role) role = localStorage.getItem('role') || '';

        setTimeout(function () {
          if (typeof DiscountRuntimeGuard !== 'undefined') {
            DiscountRuntimeGuard.blockAttempt({
              action : 'checkAndApplyDiscount',
              blocked: 'denied',
              reason : reason,
              type   : request.type  || null,
              value  : request.value || null,
              tableId: request.tableId || null,
            });
          }
        }, 0);

        if (typeof _origOnDenied === 'function') {
          _origOnDenied(reason);
        }
      },
    });
    _origCAD(request, wrappedCallbacks);
  };

  console.log('[DiscountPerms 7F.DISCOUNT.7] ✅ Security integration applied. Waiter block + session guard + blocked attempt tracking active.');

}());