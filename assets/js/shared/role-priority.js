// ═══════════════════════════════════════════════════════════════════════════
//  shared/role-priority.js — NextGenAutomations POS
//  Phase 7F.3.2.5 — Role Priority & Authority Hierarchy System
//
//  WHAT THIS FILE IS:
//    A centralized authority comparison engine.
//    Determines which role has higher authority, override eligibility,
//    and escalation paths. Foundation for all future approval flows.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a security layer
//    ✗ Not a permission enforcement system
//    ✗ Does not block API calls or backend actions
//    ✗ Does not implement PIN popups or action denial (future phases)
//    Authority comparison ≠ Authentication. Real enforcement comes later.
//
//  LOAD ORDER:
//    1. role-registry.js   (provides hierarchy values via RoleRegistry)
//    2. role-priority.js   ← this file (consumes RoleRegistry, extends it)
//    3. ui-visibility.js   (consumes RolePriority for hierarchy lookups)
//    4. settings.js / counter.js / etc.
//
//  HIERARCHY MODEL:
//    admin    → 100   (full system access)
//    manager  → 90    (operational authority)
//    cashier  → 70    (billing & counter)
//    kitchen  → 50    (food preparation)
//    waiter   → 40    (front-of-house)
//    unknown  → 0     (safe minimum for unrecognized roles)
//
//  HOW OVERRIDE WORKS:
//    canOverride(a, b) → true if role A has STRICTLY higher hierarchy than B.
//    manager (90) can override cashier (70).  ✅
//    cashier (70) cannot override manager (90). 🚫
//    manager (90) cannot override another manager (90). 🚫 (equal = no override)
//
//  FUTURE APPROVAL FLOWS (not built yet):
//    - Manager PIN override for discount limits
//    - Bill void authorization
//    - Settlement reversal
//    - Refund authorization
//    All will use: RolePriority.canOverride(approverRole, requestorRole)
//
//  PUBLIC API:
//    RolePriority.getPriority(roleId)           → number (hierarchy value)
//    RolePriority.hasHigherPriority(a, b)       → boolean (a > b)
//    RolePriority.hasEqualOrHigher(a, b)        → boolean (a >= b)
//    RolePriority.compareRoles(a, b)            → -1 | 0 | 1
//    RolePriority.canOverride(actorRole, targetRole) → boolean
//    RolePriority.getHighestRole(staffArray)    → role object | null
//    RolePriority.sortByPriority(roleIds, desc) → sorted roleId[]
//    RolePriority.getOverrideChain(roleId)      → roleId[] that can override this role
//    RolePriority.HIERARCHY                     → { admin:100, manager:90, … }
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Baseline Hierarchy ───────────────────────────────────────────────────
  //
  // Authoritative priority numbers for all known roles.
  // These mirror RoleRegistry but are kept here so RolePriority works
  // standalone even if RoleRegistry is not loaded (graceful degradation).
  //
  // Adding a future role (e.g. supervisor, franchise-admin):
  //   1. Add to HIERARCHY below
  //   2. Add to RoleRegistry (role-registry.js)
  //   Both files stay in sync — no other files need changes.

  var HIERARCHY = {
    admin  : 100,
    manager:  90,
    cashier:  70,
    kitchen:  50,
    waiter :  40
  };

  // ─── Hierarchy resolver ───────────────────────────────────────────────────
  //
  // Prefers RoleRegistry.getRoleHierarchy() when available (single source of truth).
  // Falls back to local HIERARCHY map if RoleRegistry isn't on the page.
  // Always returns 0 for unknown/empty roles — safe minimum authority.

  function getPriority(roleId) {
    if (!roleId) return 0;

    if (typeof RoleRegistry !== 'undefined') {
      var h = RoleRegistry.getRoleHierarchy(roleId);
      // getRoleHierarchy returns 0 for _UNKNOWN — same as our fallback
      return (typeof h === 'number') ? h : 0;
    }

    return (typeof HIERARCHY[roleId] === 'number') ? HIERARCHY[roleId] : 0;
  }

  // ─── Comparison helpers ───────────────────────────────────────────────────

  /**
   * hasHigherPriority(a, b) → boolean
   * Returns true if role A has STRICTLY higher authority than role B.
   *
   * @param {string} a  — role id of the "higher" candidate
   * @param {string} b  — role id of the "lower" candidate
   * @returns {boolean}
   *
   * Example: hasHigherPriority('manager', 'cashier') → true
   *          hasHigherPriority('cashier', 'manager') → false
   *          hasHigherPriority('manager', 'manager') → false  (equal, not higher)
   */
  function hasHigherPriority(a, b) {
    var result = getPriority(a) > getPriority(b);
    console.log(
      '[ROLE PRIORITY CHECK] ' + a + '(' + getPriority(a) + ')'
      + ' > ' + b + '(' + getPriority(b) + ')'
      + ' → ' + result
    );
    return result;
  }

  /**
   * hasEqualOrHigher(a, b) → boolean
   * Returns true if role A has equal or higher authority than role B.
   *
   * @param {string} a
   * @param {string} b
   * @returns {boolean}
   *
   * Example: hasEqualOrHigher('manager', 'manager') → true
   *          hasEqualOrHigher('cashier', 'manager') → false
   */
  function hasEqualOrHigher(a, b) {
    return getPriority(a) >= getPriority(b);
  }

  /**
   * compareRoles(a, b) → -1 | 0 | 1
   * Standard comparator. Suitable for Array.sort().
   *
   *  1 → a has higher priority than b
   *  0 → equal priority
   * -1 → a has lower priority than b
   *
   * @param {string} a
   * @param {string} b
   * @returns {-1|0|1}
   */
  function compareRoles(a, b) {
    var pa = getPriority(a);
    var pb = getPriority(b);
    if (pa > pb) return  1;
    if (pa < pb) return -1;
    return 0;
  }

  // ─── Override eligibility ─────────────────────────────────────────────────

  /**
   * canOverride(actorRole, targetRole) → boolean
   *
   * Returns true if `actorRole` has STRICTLY higher authority than `targetRole`
   * and is therefore eligible to approve/override an action initiated by
   * `targetRole`.
   *
   * Equal authority = no override (a manager cannot override another manager).
   * Unknown roles = priority 0, so only roles with any hierarchy can override them.
   *
   * This is the single function all future approval flows must call.
   * Do NOT write `if (role === 'manager')` checks in consuming code.
   *
   * @param {string} actorRole   — the approver / overrider (e.g. 'manager')
   * @param {string} targetRole  — the requestor / overridee (e.g. 'cashier')
   * @returns {boolean}
   *
   * Examples:
   *   canOverride('manager', 'cashier') → true   ✅ manager(90) > cashier(70)
   *   canOverride('cashier', 'manager') → false  🚫 cashier(70) < manager(90)
   *   canOverride('manager', 'manager') → false  🚫 equal hierarchy, no override
   *   canOverride('admin',   'manager') → true   ✅ admin(100) > manager(90)
   */
  function canOverride(actorRole, targetRole) {
    var actorH  = getPriority(actorRole);
    var targetH = getPriority(targetRole);
    var result  = actorH > targetH;

    if (result) {
      console.log(
        '[OVERRIDE ALLOWED] ' + actorRole + '(' + actorH + ')'
        + ' can override ' + targetRole + '(' + targetH + ')'
      );
    } else {
      console.log(
        '[OVERRIDE DENIED] ' + actorRole + '(' + actorH + ')'
        + ' cannot override ' + targetRole + '(' + targetH + ')'
        + (actorH === targetH ? ' (equal authority)' : ' (insufficient authority)')
      );
    }

    return result;
  }

  // ─── Utility helpers ──────────────────────────────────────────────────────

  /**
   * getHighestRole(staffArray) → role object | null
   *
   * Given an array of staff objects (each with a `.role` string),
   * returns the full RoleRegistry object for the highest-priority role found.
   * Returns null if the array is empty or has no valid roles.
   *
   * Use case: future shift dashboards, "who is the senior staff on duty" queries.
   *
   * @param {Array<{role: string}>} staffArray
   * @returns {Object|null}
   *
   * Example:
   *   getHighestRole([{role:'waiter'}, {role:'cashier'}, {role:'manager'}])
   *   → manager role object (hierarchy 90)
   */
  function getHighestRole(staffArray) {
    if (!Array.isArray(staffArray) || staffArray.length === 0) return null;

    var highest     = null;
    var highestPrio = -1;

    for (var i = 0; i < staffArray.length; i++) {
      var roleId = (staffArray[i] && staffArray[i].role) ? staffArray[i].role : '';
      var prio   = getPriority(roleId);
      if (prio > highestPrio) {
        highestPrio = prio;
        highest     = roleId;
      }
    }

    if (!highest) return null;

    // Return full role object from RoleRegistry if available; else build minimal one
    if (typeof RoleRegistry !== 'undefined') {
      return RoleRegistry.getRole(highest);
    }
    return { id: highest, hierarchy: highestPrio };
  }

  /**
   * sortByPriority(roleIds, descending) → roleId[]
   *
   * Sorts an array of role id strings by hierarchy.
   * Default: descending (highest authority first).
   *
   * @param {string[]} roleIds
   * @param {boolean}  [descending=true]
   * @returns {string[]}
   *
   * Example:
   *   sortByPriority(['waiter','admin','cashier'])
   *   → ['admin', 'cashier', 'waiter']
   */
  function sortByPriority(roleIds, descending) {
    if (!Array.isArray(roleIds)) return [];
    var dir = (descending === false) ? 1 : -1;  // default desc
    return roleIds.slice().sort(function (a, b) {
      return dir * compareRoles(a, b);
    });
  }

  /**
   * getOverrideChain(roleId) → roleId[]
   *
   * Returns all role IDs that have strictly higher authority than the given role
   * and are therefore eligible to override/approve it.
   * Result is sorted highest-authority-first.
   *
   * Use case: building the "Approving Manager" dropdown in override modals —
   * only show roles that are actually qualified to approve.
   *
   * @param {string} roleId
   * @returns {string[]}
   *
   * Example:
   *   getOverrideChain('cashier')  → ['admin', 'manager']
   *   getOverrideChain('manager')  → ['admin']
   *   getOverrideChain('admin')    → []
   */
  function getOverrideChain(roleId) {
    var allRoleIds;

    if (typeof RoleRegistry !== 'undefined') {
      allRoleIds = RoleRegistry.getAll().map(function (r) { return r.id; });
    } else {
      allRoleIds = Object.keys(HIERARCHY);
    }

    var myPriority = getPriority(roleId);
    var eligible   = allRoleIds.filter(function (id) {
      return getPriority(id) > myPriority;
    });

    return sortByPriority(eligible); // highest first
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.RolePriority = {
    // Core priority
    getPriority       : getPriority,
    // Comparisons
    hasHigherPriority : hasHigherPriority,
    hasEqualOrHigher  : hasEqualOrHigher,
    compareRoles      : compareRoles,
    // Override engine
    canOverride       : canOverride,
    // Utilities
    getHighestRole    : getHighestRole,
    sortByPriority    : sortByPriority,
    getOverrideChain  : getOverrideChain,
    // Constants
    HIERARCHY         : HIERARCHY
  };

  console.log(
    '[RolePriority] ✅ Phase 7F.3.2.5 — Role Priority System loaded. '
    + 'Hierarchy: '
    + Object.entries(HIERARCHY)
        .sort(function (a, b) { return b[1] - a[1]; })
        .map(function (e) { return e[0] + '(' + e[1] + ')'; })
        .join(' → ')
    + '. Source: ' + (typeof RoleRegistry !== 'undefined' ? 'RoleRegistry ✅' : 'fallback map ⚠️')
  );

}(window));
