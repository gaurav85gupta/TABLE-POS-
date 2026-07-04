// ═══════════════════════════════════════════════════════════════════════════
//  shared/role-registry.js — NextGenAutomations POS
//  Phase 7F.3.2.2.1 — Dynamic Role Badge Component
//  (Extends Phase 7F.3.2.1 — Centralized Role Metadata Layer)
//
//  WHAT THIS FILE IS:
//    A read-only metadata registry + reusable badge renderer.
//    Defines role IDs, labels, icons, colors, hierarchy, descriptions.
//    Renders badge HTML in three variants: full, compact, icon-only.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a permission engine
//    ✗ No auth changes · No login flow modifications · No access blocking
//
//  CONSUMERS:
//    • settings/settings.js   — staff card badges, role dropdowns
//    • future: table view     — table card role chips
//    • future: permissions UI — hierarchy comparisons
//    • future: activity log   — color-coded role rows
//    • future: audit timeline — role identity in events
//
//  ADDING FUTURE ROLES:
//    Add an entry to ROLE_REGISTRY. All consumers (badges, dropdowns, cards)
//    update automatically. No UI code needs to change.
//    Planned: supervisor, accountant, delivery, franchise-admin
//
//  PUBLIC API — Metadata:
//    RoleRegistry.getAll()              → all role objects (registry order)
//    RoleRegistry.getRole(id)           → role object (never null; fallback on unknown)
//    RoleRegistry.getRoleLabel(id)      → "Manager"
//    RoleRegistry.getRoleColor(id)      → "#60a5fa"
//    RoleRegistry.getRoleIcon(id)       → "👔"
//    RoleRegistry.getRoleHierarchy(id)  → 90
//    RoleRegistry.populateSelect(el, opts)
//
//  PUBLIC API — Badge rendering:
//    RoleRegistry.renderBadge(roleId, opts)
//      opts.variant = 'full' | 'compact' | 'icon'  (default: 'full')
//      opts.element = true → returns live DOM element instead of HTML string
//
//    Shorthand:
//    RoleRegistry.renderBadgeFull(roleId)     → icon + full label
//    RoleRegistry.renderBadgeCompact(roleId)  → icon + short label
//    RoleRegistry.renderBadgeIcon(roleId)     → icon only (tooltipped)
//
//  BADGE HTML STRUCTURE (full variant):
//    <span class="role-badge role-badge--full role-badge--manager"
//          title="Restaurant operational manager" aria-label="Manager role" role="img"
//          style="--badge-color:#60a5fa;color:#60a5fa;background:#60a5fa1a;border-color:#60a5fa33">
//      <span class="role-badge__icon" aria-hidden="true">👔</span>
//      <span class="role-badge__label">Manager</span>
//    </span>
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Role Definitions ────────────────────────────────────────────────────
  //
  // hierarchy  : higher = more authority. Powers future permission gates.
  // color      : hex. Applied via CSS var --badge-color. Distinct on both themes.
  // icon       : emoji. Renders inside badge chips everywhere in the POS.
  // shortLabel : ≤5 chars. Used in compact variant for tight layouts.

  // ─── Phase 7F.3.1/7F.3.2 — Centralized Role Registry ────────────────────
  //
  // runtimeScope : 'restaurant' for all POS operational roles.
  //                'platform'   for SaaS-level roles (not in this registry).
  //                Runtime modules read this field via getRuntimeScope().
  //
  // runtimeTarget: the workspace module loaded after login.
  //                Mirrors TF_ROLE_METADATA.runtimeTarget in auth.js.
  //
  // ADDING A FUTURE ROLE (e.g. franchise_admin, delivery, inventory_manager):
  //   1. Add an entry here.  2. Add to auth.js TF_ROLES + TF_ROLE_METADATA.
  //   3. Add to server.js STAFF_MANAGEABLE_ROLES if it should be creatable by admins.
  //   No other files need to change — all consumers are metadata-driven.

  var ROLE_REGISTRY = [
    {
      id           : 'owner',
      label        : 'Owner',
      shortLabel   : 'Own',
      icon         : '👑',
      color        : '#f59e0b',
      hierarchy    : 100,
      runtimeScope : 'restaurant',
      runtimeTarget: 'services',
      description  : 'Restaurant owner — full operational access'
    },
    {
      id           : 'admin',
      label        : 'Admin',
      shortLabel   : 'Adm',
      icon         : '🛡️',
      color        : '#a78bfa',
      hierarchy    : 100,
      runtimeScope : 'restaurant',
      runtimeTarget: 'services',
      description  : 'Full system access — administrator'
    },
    {
      id           : 'manager',
      label        : 'Manager',
      shortLabel   : 'Mgr',
      icon         : '👔',
      color        : '#60a5fa',
      hierarchy    : 90,
      runtimeScope : 'restaurant',
      runtimeTarget: 'services',
      description  : 'Restaurant operational manager'
    },
    {
      id           : 'cashier',
      label        : 'Cashier',
      shortLabel   : 'Cash',
      icon         : '💳',
      color        : '#34d399',
      hierarchy    : 70,
      runtimeScope : 'restaurant',
      runtimeTarget: 'counter',
      description  : 'Handles billing, payments, and counter operations'
    },
    {
      id           : 'kitchen',
      label        : 'Kitchen',
      shortLabel   : 'Kitch',
      icon         : '🍳',
      color        : '#f87171',
      hierarchy    : 50,
      runtimeScope : 'restaurant',
      runtimeTarget: 'kitchen',
      description  : 'Kitchen display and food preparation staff'
    },
    {
      id           : 'waiter',
      label        : 'Waiter',
      shortLabel   : 'Wtr',
      icon         : '🍽️',
      color        : '#fbbf24',
      hierarchy    : 40,
      runtimeScope : 'restaurant',
      runtimeTarget: 'table',
      description  : 'Front-of-house server and table attendant'
    }
  ];

  // ─── Unknown-role fallback object ─────────────────────────────────────────
  // getRole() always returns a valid object — callers never need a null check.
  var _UNKNOWN = {
    id         : '_unknown',
    label      : 'Unknown',
    shortLabel : '?',
    icon       : '❓',
    color      : '#94a3b8',
    hierarchy  : 0,
    description: 'Unknown or unrecognized role'
  };

  // ─── Internal O(1) lookup map ─────────────────────────────────────────────
  var _map = {};
  for (var i = 0; i < ROLE_REGISTRY.length; i++) {
    _map[ROLE_REGISTRY[i].id] = ROLE_REGISTRY[i];
  }

  // ─── XSS-safe escaping ───────────────────────────────────────────────────
  function _esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ─── Metadata helpers ─────────────────────────────────────────────────────

  /** Returns a shallow copy of all role objects in registry order. */
  function getAll() { return ROLE_REGISTRY.slice(); }

  /**
   * Returns the full role object for an id.
   * NEVER returns null — unknown ids get the _UNKNOWN fallback.
   */
  function getRole(id) { return _map[id] || _UNKNOWN; }

  /** Display label: "Manager". */
  function getRoleLabel(id) { return getRole(id).label; }

  /** Hex color: "#60a5fa". */
  function getRoleColor(id) { return getRole(id).color; }

  /** Emoji icon: "👔". */
  function getRoleIcon(id) { return getRole(id).icon; }

  /** Numeric hierarchy (higher = more authority). */
  function getRoleHierarchy(id) { return getRole(id).hierarchy; }

  /**
   * getRuntimeScope(id) → 'restaurant' | 'platform'
   * 7F.3.1 — Returns the runtime scope this role operates in.
   * All roles registered here are 'restaurant' scope.
   */
  function getRuntimeScope(id) { return getRole(id).runtimeScope || 'restaurant'; }

  /**
   * getRuntimeTarget(id) → string  e.g. 'counter' | 'table' | 'kitchen' | 'services'
   * 7F.3.5 — The POS workspace module this role targets after login.
   */
  function getRuntimeTarget(id) { return getRole(id).runtimeTarget || 'services'; }

  // ─── Select population ────────────────────────────────────────────────────

  /**
   * populateSelect(selectElement, opts)
   * Replaces all <option> children with registry-generated options.
   * Safe to call repeatedly — idempotent.
   *
   * @param {HTMLSelectElement} selectElement
   * @param {Object}  [opts]
   * @param {string}  [opts.placeholder]    prepends a value="" option (e.g. "All Roles")
   * @param {string}  [opts.selectedValue]  pre-select this role id
   * @param {boolean} [opts.includeIcons]   default true; false = plain-text options
   */
  function populateSelect(selectElement, opts) {
    if (!selectElement) return;
    opts = opts || {};
    var current      = opts.selectedValue || selectElement.value || '';
    var includeIcons = (opts.includeIcons !== false);

    selectElement.innerHTML = '';

    if (opts.placeholder) {
      var ph = document.createElement('option');
      ph.value       = '';
      ph.textContent = opts.placeholder;
      selectElement.appendChild(ph);
    }

    for (var i = 0; i < ROLE_REGISTRY.length; i++) {
      var role = ROLE_REGISTRY[i];
      var opt  = document.createElement('option');
      opt.value       = role.id;
      opt.textContent = includeIcons ? (role.icon + '\u00a0' + role.label) : role.label;
      if (role.id === current) opt.selected = true;
      selectElement.appendChild(opt);
    }
  }

  // ─── Badge renderer ───────────────────────────────────────────────────────
  //
  // Three variants:
  //   'full'    → icon + full label   (default; staff cards, modals)
  //   'compact' → icon + short label  (table cards, tight/mobile layouts)
  //   'icon'    → icon only           (very narrow UI, always has tooltip)
  //
  // Color is always injected via the --badge-color CSS custom property
  // so CSS selectors can also reference it without JS coupling.
  //
  // Accessibility:
  //   role="img"      — marks the badge as a visual semantic element
  //   aria-label      — "{Label} role" for screen readers
  //   title           — full description on hover
  //   aria-hidden on icon span — prevents double-reading of emoji

  /**
   * renderBadge(roleId, opts)
   *
   * @param  {string}         roleId
   * @param  {Object}         [opts]
   * @param  {string}         [opts.variant]   'full' | 'compact' | 'icon'  (default: 'full')
   * @param  {boolean}        [opts.element]   true → return DOM Element; default → HTML string
   * @returns {string|Element}
   */
  function renderBadge(roleId, opts) {
    opts    = opts || {};
    var variant = opts.variant || 'full';
    var role    = getRole(roleId);  // always a valid object

    var color      = role.color;
    var icon       = role.icon;
    var fullLabel  = role.label;
    var shortLabel = role.shortLabel || role.label;
    var desc       = role.description || (role.label + ' role');

    // Which parts to render per variant
    var showIcon  = true;
    var showLabel = (variant !== 'icon');
    var dispLabel = (variant === 'compact') ? shortLabel : fullLabel;

    // Inner HTML
    var inner = '';
    if (showIcon)  inner += '<span class="role-badge__icon" aria-hidden="true">' + icon + '</span>';
    if (showLabel) inner += '<span class="role-badge__label">' + _esc(dispLabel) + '</span>';

    // Inline style: inject color via CSS var + direct properties for non-var fallback
    var styleStr = '--badge-color:' + color
      + ';color:'        + color
      + ';background:'   + color + '1a'
      + ';border-color:' + color + '33';

    // CSS classes: base + variant + role-specific (for optional per-role CSS overrides)
    var classes = 'role-badge role-badge--' + _esc(variant) + ' role-badge--' + _esc(role.id);

    var html = '<span'
      + ' class="'      + classes             + '"'
      + ' style="'      + styleStr            + '"'
      + ' title="'      + _esc(desc)          + '"'
      + ' aria-label="' + _esc(fullLabel + ' role') + '"'
      + ' role="img"'
      + '>'
      + inner
      + '</span>';

    if (opts.element) {
      var tmp = document.createElement('span');
      tmp.innerHTML = html;
      return tmp.firstElementChild;
    }

    return html;
  }

  /** Shorthand: icon + full label (default). */
  function renderBadgeFull(roleId) {
    return renderBadge(roleId, { variant: 'full' });
  }

  /** Shorthand: icon + short label (tight/mobile layouts). */
  function renderBadgeCompact(roleId) {
    return renderBadge(roleId, { variant: 'compact' });
  }

  /** Shorthand: icon only (always has title tooltip). */
  function renderBadgeIcon(roleId) {
    return renderBadge(roleId, { variant: 'icon' });
  }

  // ─── Priority helpers (Phase 7F.3.2.5) ───────────────────────────────────
  //
  // Thin wrappers that delegate to RolePriority when it's loaded on the page.
  // Calling these from role-registry.js code itself would create a circular
  // dependency — instead, consumers call RolePriority directly.
  // These are exposed on RoleRegistry purely for convenience/discoverability.

  /** Alias: getRolePriority(id) → same as getRoleHierarchy(id). */
  function getRolePriority(id) { return getRoleHierarchy(id); }

  /**
   * compareRoles(a, b) → -1 | 0 | 1
   * Delegates to RolePriority.compareRoles when available; inline fallback.
   */
  function compareRoles(a, b) {
    if (typeof RolePriority !== 'undefined') return RolePriority.compareRoles(a, b);
    var pa = getRoleHierarchy(a);
    var pb = getRoleHierarchy(b);
    return pa > pb ? 1 : pa < pb ? -1 : 0;
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.RoleRegistry = {
    // Metadata accessors
    getAll            : getAll,
    getRole           : getRole,
    getRoleLabel      : getRoleLabel,
    getRoleColor      : getRoleColor,
    getRoleIcon       : getRoleIcon,
    getRoleHierarchy  : getRoleHierarchy,
    // 7F.3.1/7F.3.5 — Runtime scope and target accessors
    getRuntimeScope   : getRuntimeScope,
    getRuntimeTarget  : getRuntimeTarget,
    // Priority helpers — Phase 7F.3.2.5 (delegate to RolePriority)
    getRolePriority   : getRolePriority,
    compareRoles      : compareRoles,
    // Select population
    populateSelect    : populateSelect,
    // Badge rendering — Phase 7F.3.2.2.1
    renderBadge       : renderBadge,
    renderBadgeFull   : renderBadgeFull,
    renderBadgeCompact: renderBadgeCompact,
    renderBadgeIcon   : renderBadgeIcon,
  };

  console.log(
    '[RoleRegistry] ✅ Phase 7F.3.1/7F.3.2/7F.3.5 — Role Engine: Central Registry loaded. ' +
    ROLE_REGISTRY.length + ' roles registered: ' +
    ROLE_REGISTRY.map(function(r) { return r.icon + ' ' + r.label + ' (h:' + r.hierarchy + ', scope:' + (r.runtimeScope||'restaurant') + ', target:' + (r.runtimeTarget||'services') + ')'; }).join(' | ')
  );

}(window));