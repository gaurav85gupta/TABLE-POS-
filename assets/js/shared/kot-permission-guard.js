// ═══════════════════════════════════════════════════════════════════════════
//  shared/kot-permission-guard.js — TableFlow / NextGenAutomations POS
//  Phase 43.5 — KOT Permission Enforcement
//
//  WHAT THIS FILE IS:
//    The single enforcement layer for all permission-gated KOT actions.
//    Wraps every KOT call site with a fast, unified can-check that:
//      1. Hides/disables the KOT button in the rendered UI
//      2. Blocks the JS function body (console-triggered calls included)
//      3. Blocks KOTRuntime.sendKOT() and reprintKOT() at the runtime level
//      4. Surfaces a consistent toast so the user understands why it failed
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a kitchen workflow engine
//    ✗ Does not modify KOT numbering, print routing, or order lifecycle
//    ✗ Does not replace backend middleware (server-side enforcement runs independently)
//
//  LOAD ORDER:
//    1. auth.js / session-manager.js
//    2. role-permission-map.js      (RolePermissionMap)
//    3. runtime-role-context.js     (TF_ROLE_CONTEXT)
//    4. permission-engine.js        (PermissionEngine — preferred checker)
//    5. kot-runtime.js              (KOTRuntime)
//    6. kot-permission-guard.js     ← this file
//    7. counter.js / dashboard.js   (consumers)
//
//  PROTECTED KOT ACTIONS (Phase 43.5):
//    Action              Permission key   Min hierarchy
//    ──────────────────  ───────────────  ─────────────
//    KOT Only            send_kot         40  (all staff — waiter+)
//    KOT & Save          send_kot         40  (all staff — waiter+)
//    Print KOT           print_kot        40  (all staff — waiter+)
//    Reprint KOT         print_kot        40  (all staff — waiter+)
//    Modify KOT          modify_kot       70  (cashier+)
//    Cancel KOT          cancel_kot       90  (manager+)
//
//  PUBLIC API:
//    KOTPermissionGuard.can(permission)           → boolean
//    KOTPermissionGuard.guard(permission, fn, args) → void  (blocks if denied)
//    KOTPermissionGuard.applyToButtons()          → void  (hide/disable on render)
//    KOTPermissionGuard.enforce()                 → void  (full UI enforcement pass)
//    KOTPermissionGuard.wrapKOTRuntime()          → void  (patches KOTRuntime entry points)
//    KOTPermissionGuard.PERMISSIONS               → { KEY: 'snake_key', … }
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Permission key constants ─────────────────────────────────────────────
  // Snake_case keys that align with RolePermissionMap / TF_PERMISSIONS.
  var PERMISSIONS = {
    // Phase 43.5 — KOT action permissions
    SEND_KOT   : 'send_kot',     // dispatch KOT to kitchen (KOT Only, KOT & Save)
    PRINT_KOT  : 'print_kot',    // print KOT / Reprint KOT
    MODIFY_KOT : 'modify_kot',   // modify an existing KOT (cashier+)
    CANCEL_KOT : 'cancel_kot',   // cancel an in-flight KOT (manager+)
  };

  // ─── Denial messages ──────────────────────────────────────────────────────
  var DENIAL_MESSAGES = {
    send_kot   : '🚫 You do not have permission to send KOTs to the kitchen.',
    print_kot  : '🚫 You do not have permission to print KOTs.',
    modify_kot : '🚫 Cashier or above required to modify a KOT.',
    cancel_kot : '🚫 Manager or above required to cancel a KOT.',
  };

  // ─── Button selector map ──────────────────────────────────────────────────
  // Maps permission keys to CSS selectors for rendered KOT action buttons.
  // Applied during applyToButtons() after each render cycle.
  var BUTTON_SELECTORS = {
    // send_kot: KOT-only button and KOT+Save button
    send_kot : [
      '#lc-kot-btn',                           // counter KOT-only lifecycle button
      '.lc-kot-btn',
      '#lc-print-save-btn',                    // KOT & Save lifecycle button (send step)
      '.btn-kot[onclick*="sendKOT"]',
      '.btn-kot[onclick*="_lcSendKOT"]',
      '.tbl-btn-kot[onclick*="sendKOT"]',
    ].join(', '),

    // print_kot: Print KOT and Reprint KOT buttons
    print_kot : [
      '#lc-print-only-btn',                    // KOT Only (print-only path)
      '.lc-print-only-btn',
      '#printBillBtn',                         // counter Reprint KOT button
      '.btn-kot[onclick*="printKOT"]',
      '.tbl-btn-kot[onclick*="printKOT"]',
      '.btn-reprint-kot',
    ].join(', '),

    // modify_kot: any modify/edit KOT button
    modify_kot : [
      '.btn-modify-kot',
      '.btn-kot-modify',
      '[data-kot-action="modify"]',
    ].join(', '),

    // cancel_kot: any cancel KOT button
    cancel_kot : [
      '.btn-cancel-kot',
      '.btn-kot-cancel',
      '[data-kot-action="cancel"]',
    ].join(', '),
  };

  // ─── Core permission checker ──────────────────────────────────────────────
  /**
   * can(permission) → boolean
   *
   * Resolution order (mirrors dashboard-permission-guard.js 43.3 pattern):
   *   1. PermissionEngine.can()        — preferred, canonical
   *   2. TF_ROLE_CONTEXT.can()         — auth.js context
   *   3. RolePermissionMap.can()       — fallback map
   *   4. false                         — fail closed
   */
  function can(permission) {
    if (!permission) return false;

    // 1. PermissionEngine (preferred)
    if (typeof global.PermissionEngine !== 'undefined' &&
        typeof global.PermissionEngine.can === 'function') {
      return global.PermissionEngine.can(permission);
    }

    // 2. TF_ROLE_CONTEXT
    var ctx = global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.can === 'function') {
      var direct = ctx.can(permission);
      if (direct) return true;
      // Try via RolePermissionMap for snake_case keys
      if (typeof global.RolePermissionMap !== 'undefined' &&
          typeof global.RolePermissionMap.can === 'function') {
        var role = (typeof ctx.role === 'function') ? ctx.role() : '';
        return global.RolePermissionMap.can(role, permission);
      }
      return false;
    }

    // 3. RolePermissionMap direct
    if (typeof global.RolePermissionMap !== 'undefined' &&
        typeof global.RolePermissionMap.can === 'function') {
      var rawRole = localStorage.getItem('role') || '';
      return global.RolePermissionMap.can(rawRole, permission);
    }

    // 4. Fail closed
    console.warn('[KOTPermissionGuard] ⚠️ No permission engine found — denying:', permission);
    return false;
  }

  // ─── Guard wrapper ────────────────────────────────────────────────────────
  /**
   * guard(permission, fn, args) → void
   *
   * Checks permission. If granted, calls fn(...args).
   * If denied, shows a toast and logs the block — fn is NEVER called.
   *
   * This is the ONLY function KOT action wrappers should call.
   * It blocks console-triggered calls identically to UI-triggered ones.
   *
   * @param {string}   permission   — PERMISSIONS constant value
   * @param {Function} fn           — the original action function
   * @param {Array}    [args]       — arguments to forward to fn
   */
  function guard(permission, fn, args) {
    if (can(permission)) {
      fn.apply(null, args || []);
    } else {
      var msg = DENIAL_MESSAGES[permission] || ('🚫 Permission denied: ' + permission);
      console.warn('[KOTPermissionGuard] 🚫 BLOCKED KOT action — permission:', permission,
        '| role:', _currentRole());
      _showDenial(msg);
    }
  }

  // ─── UI enforcement — hide / disable KOT buttons ─────────────────────────
  /**
   * applyToButtons() → void
   *
   * Called after every render cycle that draws KOT buttons.
   * For each permission, finds matching buttons and hides them if denied.
   * Re-shows buttons if they were previously hidden and permission was restored.
   */
  function applyToButtons() {
    var keys = Object.keys(BUTTON_SELECTORS);
    for (var i = 0; i < keys.length; i++) {
      var perm     = keys[i];
      var selector = BUTTON_SELECTORS[perm];
      if (!selector) continue;

      var granted = can(perm);
      try {
        var btns = document.querySelectorAll(selector);
        for (var j = 0; j < btns.length; j++) {
          var btn = btns[j];
          if (!granted) {
            btn.style.display = 'none';
            btn.setAttribute('data-kot-perm-blocked', perm);
            btn.setAttribute('aria-hidden', 'true');
          } else {
            // Re-enable if it was previously blocked (e.g. after role change)
            if (btn.getAttribute('data-kot-perm-blocked') === perm) {
              btn.style.display = '';
              btn.removeAttribute('data-kot-perm-blocked');
              btn.removeAttribute('aria-hidden');
            }
          }
        }
      } catch (selErr) {
        console.warn('[KOTPermissionGuard] Selector error for', perm, ':', selErr.message);
      }
    }
  }

  // ─── Full enforcement pass ────────────────────────────────────────────────
  /**
   * enforce() → void
   *
   * Runs all UI enforcement in one call.
   * Call this after every render that produces KOT buttons.
   */
  function enforce() {
    applyToButtons();
  }

  // ─── KOTRuntime wrapper ───────────────────────────────────────────────────
  /**
   * wrapKOTRuntime() → void
   *
   * Patches KOTRuntime.sendKOT() and KOTRuntime.reprintKOT() at the runtime
   * level so that even console-triggered calls are blocked.
   *
   * This is the deepest enforcement layer — it runs INSIDE the KOT engine
   * before any print or dispatch happens.
   *
   * Safe to call multiple times — idempotent (tracks patched state).
   *
   * Wrapping strategy:
   *   • sendKOT()   → requires send_kot permission
   *   • reprintKOT() → requires print_kot permission
   *   • (modify/cancel KOT are not yet KOTRuntime methods; guarded at call sites)
   */
  function wrapKOTRuntime() {
    var runtime = global.KOTRuntime;
    if (!runtime) {
      console.warn('[KOTPermissionGuard] KOTRuntime not found — will retry on DOMContentLoaded.');
      return false;
    }

    // Guard: don't double-wrap
    if (runtime._kotPermGuardApplied) {
      console.log('[KOTPermissionGuard] KOTRuntime already wrapped — skipping.');
      return true;
    }

    // ── Wrap sendKOT ──────────────────────────────────────────────────────
    var _origSendKOT = runtime.sendKOT;
    runtime.sendKOT = function (ctx) {
      if (!can(PERMISSIONS.SEND_KOT)) {
        var msg = DENIAL_MESSAGES[PERMISSIONS.SEND_KOT];
        console.warn('[KOTPermissionGuard] 🚫 KOTRuntime.sendKOT() BLOCKED — permission: send_kot | role:', _currentRole());
        _showDenial(msg);
        // Return a rejected-like resolved Promise (matches KOTRuntime API shape)
        return Promise.resolve({
          ok: false,
          kotId: null,
          errors: ['Permission denied: send_kot — ' + _currentRole() + ' cannot dispatch KOTs'],
        });
      }
      return _origSendKOT.apply(runtime, arguments);
    };

    // ── Wrap reprintKOT ───────────────────────────────────────────────────
    var _origReprintKOT = runtime.reprintKOT;
    runtime.reprintKOT = function (ctx) {
      if (!can(PERMISSIONS.PRINT_KOT)) {
        var msg = DENIAL_MESSAGES[PERMISSIONS.PRINT_KOT];
        console.warn('[KOTPermissionGuard] 🚫 KOTRuntime.reprintKOT() BLOCKED — permission: print_kot | role:', _currentRole());
        _showDenial(msg);
        return Promise.resolve({
          ok: false,
          kotId: null,
          errors: ['Permission denied: print_kot — ' + _currentRole() + ' cannot reprint KOTs'],
        });
      }
      return _origReprintKOT.apply(runtime, arguments);
    };

    runtime._kotPermGuardApplied = true;
    console.log('[KOTPermissionGuard] ✅ KOTRuntime.sendKOT() and reprintKOT() wrapped with permission guards.');
    return true;
  }

  // ─── Denial UI helper ─────────────────────────────────────────────────────
  function _showDenial(msg) {
    if (typeof global.showToast === 'function') {
      global.showToast(msg, 'error');
      return;
    }
    // Error bar fallback (kitchen.html pattern)
    var errorBar = document.getElementById('error-bar');
    if (errorBar) {
      errorBar.textContent = msg;
      errorBar.style.display = 'flex';
      setTimeout(function () { errorBar.style.display = 'none'; }, 4000);
      return;
    }
    // Injected toast fallback
    var el = document.createElement('div');
    el.textContent = msg;
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.style.cssText = [
      'position:fixed', 'bottom:24px', 'left:50%', 'transform:translateX(-50%)',
      'background:#1e1e2e', 'color:#f87171', 'border:1px solid #f8717155',
      'border-radius:10px', 'padding:12px 24px', 'font-size:14px',
      'font-weight:600', 'z-index:99999', 'box-shadow:0 4px 24px rgba(0,0,0,0.4)',
      'pointer-events:none', 'white-space:nowrap',
    ].join(';');
    document.body.appendChild(el);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 3500);
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────
  function _currentRole() {
    var ctx = global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.role === 'function') return ctx.role();
    return localStorage.getItem('role') || '(unknown)';
  }

  // ─── Global exposure ──────────────────────────────────────────────────────
  global.KOTPermissionGuard = {
    can            : can,
    guard          : guard,
    enforce        : enforce,
    applyToButtons : applyToButtons,
    wrapKOTRuntime : wrapKOTRuntime,
    PERMISSIONS    : PERMISSIONS,
  };

  // ─── Auto-wrap KOTRuntime on load ─────────────────────────────────────────
  // If KOTRuntime is already loaded when this file runs, wrap immediately.
  // Otherwise wait for DOMContentLoaded (KOTRuntime loads via <script> tags).
  var _wrapped = wrapKOTRuntime();
  if (!_wrapped) {
    document.addEventListener('DOMContentLoaded', function () {
      wrapKOTRuntime();
      enforce();
    });
  } else {
    // Already wrapped — apply UI enforcement after DOM is ready
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', enforce);
    } else {
      setTimeout(enforce, 0);
    }
  }

  // ─── Re-enforce on role change ────────────────────────────────────────────
  global.addEventListener('tf:role:invalidated', function () {
    console.log('[KOTPermissionGuard] Role invalidated — re-enforcing KOT button visibility.');
    enforce();
  });
  global.addEventListener('OPERATOR_CHANGED', function () {
    enforce();
  });

  // ─── Init log ─────────────────────────────────────────────────────────────
  console.log(
    '[KOTPermissionGuard 43.5] ✅ Loaded.',
    '| Role:', _currentRole(),
    '| send_kot:', can(PERMISSIONS.SEND_KOT),
    '| print_kot:', can(PERMISSIONS.PRINT_KOT),
    '| modify_kot:', can(PERMISSIONS.MODIFY_KOT),
    '| cancel_kot:', can(PERMISSIONS.CANCEL_KOT)
  );

}(window));
