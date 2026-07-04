// ══════════════════════════════════════════════════════════════════
//  TableFlow — Shared Auth & Session Utility
//  frontend/assets/js/shared/auth.js
//
//  Phase 7F.1A — Core Authentication Refactor
//  Phase 7F.1B — Multi-Role Authentication Upgrade
//
//  7F.1B changes (extends 7F.1A, does NOT break existing runtime):
//    • 7F.1B.1 — Dynamic role authentication (no hardcoded if/else)
//    • 7F.1B.2 — Role registry integration (TF_ROLE_METADATA)
//    • 7F.1B.3 — Role-aware session: userId, restaurantId, roleId,
//                permissions, sessionId all persisted together
//    • 7F.1B.4 — Dynamic role validation via metadata (not strings)
//    • 7F.1B.5 — Runtime role context (TF_ROLE_CONTEXT global)
//    • 7F.1B.6 — Future-role expansion: add to TF_ROLE_METADATA only
//    • 7F.1B.7 — Existing runtime compatibility fully preserved
//    • 7F.1B.8 — Stale-state guard on restore / reconnect
//
//  ▸ Drop this file in before any page-level script:
//      <script src="../assets/js/shared/auth.js"></script>
//
//  ▸ Nothing here touches UI, ordering, kitchen, or report logic.
//  ▸ All existing behaviours are preserved exactly.
//  ▸ 7F.1A.3 — Unified session object structure added.
//  ▸ 7F.1A.4 — Role metadata foundation added.
// ══════════════════════════════════════════════════════════════════

// ── 1. API BASE URL ────────────────────────────────────────────────
// Single source of truth for the backend origin.
const TF_API_BASE = (
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1'
) ? 'http://localhost:3000' : window.location.origin;


// ── 2. STORAGE KEYS ────────────────────────────────────────────────
// Canonical key names used across every module.
// 7F.1A.6 — All modules must use these keys only.
const TF_KEYS = {
  token:        'tf_token',
  user:         'tf_user',
  role:         'role',
  saToken:      'sa_token',
  saTokenAlt:   'superadmin_token',
  saAdminEmail: 'sa_admin_email',
  sessionId:    'tf_session_id',       // 7F.1A.3 — unified session id
  restaurantId: 'tf_restaurant_id',    // 7F.1A.5 / 7F.1C.1 — shared restaurant context
  permissions:  'tf_permissions',      // 7F.1B.3 — cached role permissions
  // 7F.1C.1 — Restaurant context binding
  restaurantName: 'tf_restaurant_name', // human-readable name for display
  restaurantCtx:  'tf_restaurant_ctx',  // full restaurant context object (JSON)
  // 7F.1G.4 — Scoped Session Architecture
  runtimeScope:   'tf_runtime_scope',   // 'platform' | 'restaurant'
};

// ── 2A. SESSION INACTIVITY TIMEOUT (Phase 7F.1H) ───────────────────────────
// 7F.1H.1 — Inactivity-based session expiry.
// Sessions are invalidated if the user is inactive for SESSION_TIMEOUT_MS.
// The last-activity timestamp is updated on every user interaction.
// Timeout is checked on page load and periodically by startInactivityWatcher().
//
// To disable for a session (e.g. kitchen display kiosks), set:
//   localStorage.setItem('tf_no_idle_timeout', '1')
//
const SESSION_TIMEOUT_MS = 8 * 60 * 60 * 1000; // 8 hours — configurable per deployment
const TF_LAST_ACTIVITY_KEY = 'tf_last_activity';

/**
 * touchActivity()
 * 7F.1H.1 — Record the current timestamp as the last user activity.
 * Call from any user interaction handler (click, keypress, etc.).
 * Debounced internally so rapid events don't thrash localStorage.
 */
let _touchActivityTimer = null;
function touchActivity() {
  if (_touchActivityTimer) return; // debounce — update at most once per second
  _touchActivityTimer = setTimeout(function () {
    _touchActivityTimer = null;
    try { localStorage.setItem(TF_LAST_ACTIVITY_KEY, Date.now().toString()); } catch (_) {}
  }, 1000);
}

/**
 * isSessionExpiredByInactivity() → boolean
 * 7F.1H.1 — Returns true if the last activity exceeds SESSION_TIMEOUT_MS.
 * Returns false when no activity timestamp is stored (first load after login).
 */
function isSessionExpiredByInactivity() {
  // Kiosk / kitchen displays can opt out of idle timeout
  if (localStorage.getItem('tf_no_idle_timeout') === '1') return false;
  const last = localStorage.getItem(TF_LAST_ACTIVITY_KEY);
  if (!last) return false; // no prior activity recorded — treat as fresh
  return (Date.now() - parseInt(last, 10)) > SESSION_TIMEOUT_MS;
}

/**
 * startInactivityWatcher(onExpire, intervalMs)
 * 7F.1H.1 — Starts a periodic check for inactivity timeout.
 * Calls onExpire() when the session has been idle too long.
 * Call from any long-lived page (counter, table, kitchen).
 *
 * @param {Function} onExpire   — callback when session expires (typically TFSession.cleanLogout)
 * @param {number}   [intervalMs=60000] — check interval (default 1 min)
 * @returns {Function} stop — call to cancel the watcher
 */
function startInactivityWatcher(onExpire, intervalMs) {
  intervalMs = intervalMs || 60 * 1000;
  const ACTIVITY_EVENTS = ['click', 'keydown', 'mousemove', 'touchstart', 'scroll'];
  ACTIVITY_EVENTS.forEach(function (evt) {
    window.addEventListener(evt, touchActivity, { passive: true });
  });
  // Record activity on start so a page load counts as activity
  touchActivity();
  const id = setInterval(function () {
    if (!isLoggedIn()) { clearInterval(id); return; }
    if (isSessionExpiredByInactivity()) {
      console.warn('[Auth 7F.1H.1] Session expired due to inactivity — calling onExpire.');
      clearInterval(id);
      ACTIVITY_EVENTS.forEach(function (evt) {
        window.removeEventListener(evt, touchActivity);
      });
      // ── 7F.7.2 — Log session expiry ────────────────────────────────────────
      try {
        if (typeof ActivityLogger !== 'undefined' && ActivityLogger.Auth) {
          ActivityLogger.Auth.logSessionExpired({
            metadata: { reason: 'inactivity', timeoutMs: SESSION_TIMEOUT_MS },
          });
        }
      } catch (_) {}
      if (typeof onExpire === 'function') onExpire();
    }
  }, intervalMs);
  console.log('[Auth 7F.1H.1] Inactivity watcher started. Timeout:', SESSION_TIMEOUT_MS / 60000 + ' min | check every', intervalMs / 1000 + 's');
  return function stop() {
    clearInterval(id);
    ACTIVITY_EVENTS.forEach(function (evt) {
      window.removeEventListener(evt, touchActivity);
    });
  };
}

// ── 2B. RUNTIME SCOPE CONSTANTS (Phase 7F.1G.1) ────────────────────────────
// Strict runtime isolation between Platform and Restaurant operational layers.
// Platform users (superadmin, platform_admin, platform_staff) operate in
// TF_SCOPE.PLATFORM exclusively. All restaurant operational users operate in
// TF_SCOPE.RESTAURANT exclusively. These two scopes MUST NOT mix.
const TF_SCOPE = {
  PLATFORM:   'platform',
  RESTAURANT: 'restaurant',
};

// Roles that belong exclusively to the PLATFORM runtime.
const TF_PLATFORM_ROLES = new Set(['superadmin', 'platform_admin', 'platform_staff']);
// Roles that belong exclusively to the RESTAURANT runtime.
const TF_RESTAURANT_ROLES = new Set(['owner', 'admin', 'restaurant', 'manager', 'cashier', 'kitchen', 'waiter', 'staff']); // 7F.3.1 — 'owner' added

/**
 * getRuntimeScope(role) → 'platform' | 'restaurant'
 * 7F.1G.1 — Determines which runtime scope a role belongs to.
 */
function getRuntimeScope(role) {
  // normalizeRole may not be defined yet at this point; safe wrapper
  const r = String(role || '').toLowerCase().trim();
  if (TF_PLATFORM_ROLES.has(r)) return TF_SCOPE.PLATFORM;
  return TF_SCOPE.RESTAURANT;
}

/**
 * isPlatformRuntime(role) → boolean
 * 7F.1G.2 — True only for platform-tier roles.
 */
function isPlatformRuntime(role) {
  return getRuntimeScope(role) === TF_SCOPE.PLATFORM;
}

/**
 * isRestaurantRuntime(role) → boolean
 * 7F.1G.3 — True only for restaurant operational roles.
 */
function isRestaurantRuntime(role) {
  return getRuntimeScope(role) === TF_SCOPE.RESTAURANT;
}

/**
 * validateRuntimeScope(expectedScope, role) → boolean
 * 7F.1G.5 — Validates that a role belongs to the expected runtime scope.
 * Returns false and logs a warning on mismatch.
 * @param {'platform'|'restaurant'} expectedScope
 * @param {string} [role]
 */
function validateRuntimeScope(expectedScope, role) {
  const r = String(role || '').toLowerCase().trim();
  const actual = getRuntimeScope(r);
  if (actual !== expectedScope) {
    console.warn(
      '[Auth 7F.1G.5] ⚡ Runtime scope MISMATCH — expected:', expectedScope,
      '| actual:', actual, '| role:', r || '(none)'
    );
    return false;
  }
  return true;
}

/**
 * getStoredRuntimeScope() → 'platform' | 'restaurant'
 * 7F.1G.4 — Reads the persisted runtime scope for the active session.
 */
function getStoredRuntimeScope() {
  const stored = localStorage.getItem(TF_KEYS.runtimeScope);
  if (stored === TF_SCOPE.PLATFORM || stored === TF_SCOPE.RESTAURANT) return stored;
  // Derive from role for pre-7F.1G sessions (backward-compat)
  return getRuntimeScope(localStorage.getItem(TF_KEYS.role) || '');
}


// ── 3. ROLE METADATA FOUNDATION ────────────────────────────────────
// 7F.1A.4 / 7F.1B.2 — Centralised role definitions.
// All role checks must use TF_AUTH.isRole() or TF_AUTH.hasRole()
// instead of hardcoded if (role === 'admin') / if (role === 'staff').
//
// 7F.1B.6 — FUTURE ROLE EXPANSION:
//   To add a new role (e.g. 'delivery', 'inventory_manager'):
//     1. Add to TF_ROLES constant below
//     2. Add to TF_ROLE_HIERARCHY with an appropriate weight
//     3. Add to TF_ROLE_METADATA with label, permissions, runtimeTarget
//   NO other auth file needs to change. All consumers are metadata-driven.
const TF_ROLES = {
  SUPERADMIN:         'superadmin',
  // ── 7F.1G.2 — Platform runtime roles ─────────────────────────────────────
  PLATFORM_ADMIN:     'platform_admin',   // SaaS administrator (below superadmin)
  PLATFORM_STAFF:     'platform_staff',   // SaaS support / read-only platform ops
  // ── Restaurant operational roles ─────────────────────────────────────────
  ADMIN:              'admin',
  RESTAURANT:         'restaurant',
  MANAGER:            'manager',
  CASHIER:            'cashier',
  KITCHEN:            'kitchen',
  WAITER:             'waiter',
  STAFF:              'staff',          // legacy alias kept for backward-compat
  // ── Future role stubs (uncomment + fill metadata when ready) ──────────
  // DELIVERY:        'delivery',
  // SUPPORT:         'support',
  // BRANCH_ADMIN:    'branch_admin',
  // INVENTORY:       'inventory_manager',
};

// Role hierarchy weights — higher = more authority.
// Must stay in sync with role-priority.js / role-registry.js.
const TF_ROLE_HIERARCHY = {
  superadmin:     200,
  // ── 7F.1G.2 — Platform runtime roles ──────────────────────────────────
  platform_admin: 150,  // SaaS administrator — platform scope only
  platform_staff: 120,  // SaaS support — platform scope, read-heavy
  // ── Restaurant operational roles ──────────────────────────────────────
  admin:          100,
  restaurant:     100,   // restaurant owner = admin level
  manager:         90,
  cashier:         70,
  kitchen:         50,
  waiter:          40,
  staff:           40,   // legacy alias (maps to waiter level)
  // Future roles:
  // delivery:         35,
  // support:          30,
  // branch_admin:     95,
  // inventory_manager:60,
};

// 7F.1B.2 — Full role metadata registry.
// Each entry defines what a role CAN do and which runtime it targets.
// runtimeTarget: the workspace module the role lands on after login.
// permissions: capability flags consumed by any module via TF_AUTH.can().
// This is the SINGLE place to change role behaviour — no other file needed.
const TF_ROLE_METADATA = {
  // 7F.3.2 — owner: restaurant owner account. Full operational access, same as admin.
  //   Separate role id allows UI differentiation (badge, chip) without extra privilege.
  owner: {
    label:         'Owner',
    runtimeTarget: 'services',
    permissions: {
      viewReports:     true,
      manageStaff:     true,
      manageSettings:  true,
      settlement:      true,
      discount:        true,
      discountOverride:true,
      refund:          true,
      voidOrder:       true,
      placeOrders:     true,
      viewKitchen:     true,
      manageMenu:      true,
      viewIntelligence:true,
    },
  },
  superadmin: {
    label:         'Super Admin',
    runtimeTarget: 'superadmin',
    permissions: {
      viewReports:     true,
      manageStaff:     true,
      manageSettings:  true,
      settlement:      true,
      discount:        true,
      discountOverride:true,
      refund:          true,
      voidOrder:       true,
      placeOrders:     true,
      viewKitchen:     true,
      manageMenu:      true,
      viewIntelligence:true,
    },
  },
  // ── 7F.1G.2 — Platform runtime roles ──────────────────────────────────────
  // Platform roles operate exclusively on the superadmin / SaaS control panel.
  // They have NO restaurant operational permissions — granting them any restaurant
  // permission would violate the 7F.1G platform/restaurant isolation contract.
  platform_admin: {
    label:         'Platform Admin',
    runtimeTarget: 'superadmin',   // platform users always land on the superadmin panel
    permissions: {
      // Platform SaaS management permissions
      viewReports:     true,   // view platform-level analytics
      manageStaff:     false,  // cannot manage restaurant staff
      manageSettings:  false,  // cannot touch restaurant settings
      settlement:      false,  // no POS billing access
      discount:        false,
      discountOverride:false,
      refund:          false,
      voidOrder:       false,
      placeOrders:     false,
      viewKitchen:     false,
      manageMenu:      false,
      viewIntelligence:false,
      // Platform-specific permissions
      managePlatform:  true,   // create/edit/suspend restaurants (SaaS controls)
      viewPlatform:    true,   // read access to all platform data
    },
  },
  platform_staff: {
    label:         'Platform Staff',
    runtimeTarget: 'superadmin',   // platform users always land on the superadmin panel
    permissions: {
      // Read-only platform access — support and monitoring
      viewReports:     true,   // view platform-level analytics (read-only)
      manageStaff:     false,
      manageSettings:  false,
      settlement:      false,
      discount:        false,
      discountOverride:false,
      refund:          false,
      voidOrder:       false,
      placeOrders:     false,
      viewKitchen:     false,
      manageMenu:      false,
      viewIntelligence:false,
      // Platform-specific permissions (read-only)
      managePlatform:  false,  // cannot create/modify restaurants
      viewPlatform:    true,   // read access to platform data (support role)
    },
  },
  admin: {
    label:         'Admin',
    runtimeTarget: 'services',
    permissions: {
      viewReports:     true,
      manageStaff:     true,
      manageSettings:  true,
      settlement:      true,
      discount:        true,
      discountOverride:true,
      refund:          true,
      voidOrder:       true,
      placeOrders:     true,
      viewKitchen:     true,
      manageMenu:      true,
      viewIntelligence:true,
    },
  },
  restaurant: {
    label:         'Restaurant Owner',
    runtimeTarget: 'services',
    permissions: {
      viewReports:     true,
      manageStaff:     true,
      manageSettings:  true,
      settlement:      true,
      discount:        true,
      discountOverride:true,
      refund:          true,
      voidOrder:       true,
      placeOrders:     true,
      viewKitchen:     true,
      manageMenu:      true,
      viewIntelligence:true,
    },
  },
  manager: {
    label:         'Manager',
    runtimeTarget: 'services',
    permissions: {
      viewReports:     true,
      manageStaff:     true,   // 7F.2.1 — managers can create/edit staff below their hierarchy
      manageSettings:  true,
      settlement:      true,
      discount:        true,
      discountOverride:true,
      refund:          true,
      voidOrder:       true,
      placeOrders:     true,
      viewKitchen:     true,
      manageMenu:      true,
      viewIntelligence:false,
    },
  },
  cashier: {
    label:         'Cashier',
    runtimeTarget: 'counter',
    permissions: {
      viewReports:     false,
      manageStaff:     false,
      manageSettings:  false,
      settlement:      true,
      discount:        true,
      discountOverride:false,
      refund:          false,
      voidOrder:       false,
      placeOrders:     true,
      viewKitchen:     false,
      manageMenu:      false,
      viewIntelligence:false,
    },
  },
  kitchen: {
    label:         'Kitchen',
    runtimeTarget: 'kitchen',
    permissions: {
      viewReports:     false,
      manageStaff:     false,
      manageSettings:  false,
      settlement:      false,
      discount:        false,
      discountOverride:false,
      refund:          false,
      voidOrder:       false,
      placeOrders:     false,
      viewKitchen:     true,
      manageMenu:      false,
      viewIntelligence:false,
    },
  },
  waiter: {
    label:         'Waiter',
    runtimeTarget: 'table',
    permissions: {
      viewReports:     false,
      manageStaff:     false,
      manageSettings:  false,
      settlement:      false,
      discount:        false,
      discountOverride:false,
      refund:          false,
      voidOrder:       false,
      placeOrders:     true,
      viewKitchen:     false,
      manageMenu:      false,
      viewIntelligence:false,
    },
  },
  staff: {
    // Legacy alias — maps to waiter capabilities for backward-compat
    label:         'Staff',
    runtimeTarget: 'table',
    permissions: {
      viewReports:     false,
      manageStaff:     false,
      manageSettings:  false,
      settlement:      false,
      discount:        false,
      discountOverride:false,
      refund:          false,
      voidOrder:       false,
      placeOrders:     true,
      viewKitchen:     false,
      manageMenu:      false,
      viewIntelligence:false,
    },
  },
};

/**
 * normalizeRole(role)
 * Returns a canonical lowercase role string.
 * Handles null / undefined / legacy aliases safely.
 */
function normalizeRole(role) {
  if (!role) return '';
  return String(role).toLowerCase().trim();
}

/**
 * getRoleWeight(role) → number
 * Returns the hierarchy weight for a role string.
 * Returns 0 for unknown roles (safe minimum).
 */
function getRoleWeight(role) {
  return TF_ROLE_HIERARCHY[normalizeRole(role)] || 0;
}

/**
 * isAdminRole(role) → boolean
 * True for roles with owner-level access (admin, restaurant, superadmin).
 * Replaces scattered: role === 'admin' || role === 'restaurant' checks.
 */
function isAdminRole(role) {
  const r = normalizeRole(role);
  return r === TF_ROLES.ADMIN || r === TF_ROLES.RESTAURANT || r === TF_ROLES.SUPERADMIN;
}

/**
 * isStaffRole(role) → boolean
 * True for operational staff roles (waiter, cashier, kitchen, manager, staff).
 */
function isStaffRole(role) {
  const r = normalizeRole(role);
  return [
    TF_ROLES.MANAGER,
    TF_ROLES.CASHIER,
    TF_ROLES.KITCHEN,
    TF_ROLES.WAITER,
    TF_ROLES.STAFF,
  ].includes(r);
}


// ── 3B. RESTAURANT CONTEXT (7F.1C) ─────────────────────────────────────────
// Phase 7F.1C.1 — Restaurant Context Binding
// Every session is tied to a specific restaurant. These helpers provide
// a single accessor for the active restaurant context across all modules.

/**
 * getRestaurantContext()
 * 7F.1C.1 — Returns the full restaurant context object for the active session.
 * Shape: { id, name } — used by runtime modules for restaurant-scoped actions.
 * @returns {{ id: string, name: string } | null}
 */
function getRestaurantContext() {
  try {
    const raw = localStorage.getItem(TF_KEYS.restaurantCtx);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  // Fallback: build minimal context from stored keys
  const id   = getRestaurantId();
  const name = localStorage.getItem(TF_KEYS.restaurantName) || '';
  if (!id) return null;
  return { id, name };
}

/**
 * setRestaurantContext(restaurantId, restaurantName)
 * 7F.1C.1 — Bind the session to a specific restaurant.
 * Called during login and session restore.
 * @param {string} restaurantId
 * @param {string} [restaurantName]
 */
function setRestaurantContext(restaurantId, restaurantName) {
  if (!restaurantId) return;
  localStorage.setItem(TF_KEYS.restaurantId, restaurantId);
  if (restaurantName) localStorage.setItem(TF_KEYS.restaurantName, restaurantName);
  const ctx = { id: restaurantId, name: restaurantName || '' };
  localStorage.setItem(TF_KEYS.restaurantCtx, JSON.stringify(ctx));
  console.log('[Auth 7F.1C.1] Restaurant context bound:', ctx);
}

/**
 * validateRestaurantScope(restaurantId)
 * 7F.1C.4 — Runtime restaurant validation.
 * Returns true only if the given restaurantId matches the active session.
 * Prevents cross-restaurant access for staff.
 * @param {string} restaurantId  — the id to validate against current session
 * @returns {boolean}
 */
function validateRestaurantScope(restaurantId) {
  if (!restaurantId) return false;
  const active = getRestaurantId();
  // Superadmin has access to all restaurants
  const role = normalizeRole(getRole());
  if (role === TF_ROLES.SUPERADMIN) return true;
  const valid = (active === restaurantId);
  if (!valid) {
    console.warn(
      '[Auth 7F.1C.4] Restaurant scope MISMATCH — session:', active,
      '| requested:', restaurantId,
      '| role:', role, '— ACCESS DENIED'
    );
  }
  return valid;
}

// ── END RESTAURANT CONTEXT ──────────────────────────────────────────────────

// ── 4. TOKEN HELPERS ────────────────────────────────────────────────

/**
 * getToken()
 * Read the regular (non-superadmin) session token.
 */
function getToken() {
  return (
    localStorage.getItem(TF_KEYS.token) ||
    localStorage.getItem('authToken') ||
    localStorage.getItem('token') ||
    ''
  );
}

/**
 * getSaToken()
 * Read the superadmin session token.
 */
function getSaToken() {
  return (
    localStorage.getItem(TF_KEYS.saToken) ||
    localStorage.getItem(TF_KEYS.saTokenAlt) ||
    null
  );
}

/**
 * getAuthToken()
 * Alias kept for dashboard.js compatibility — logs warnings the same way.
 */
function getAuthToken() {
  const token = getToken();
  if (!token) {
    console.warn('⚠️  [auth] No token found in localStorage (checked: tf_token, authToken, token)');
  } else {
    console.log('🔑  [auth] Token found: [REDACTED — 7F.1H security hardening]');
  }
  return token;
}


// ── 5. USER HELPERS ─────────────────────────────────────────────────

/**
 * getUser()
 * Parse and return the stored user object, or null on failure.
 */
function getUser() {
  try {
    return JSON.parse(localStorage.getItem(TF_KEYS.user) || 'null');
  } catch (e) {
    return null;
  }
}

/**
 * getRole()
 * Return the stored role string, falling back to the user object's role field.
 */
function getRole() {
  return localStorage.getItem(TF_KEYS.role) || (getUser() || {}).role || '';
}

/**
 * isLoggedIn()
 * True when both a token and a user object are present (regular session).
 */
function isLoggedIn() {
  return !!(getToken() && getUser());
}

/**
 * getRestaurantId()
 * 7F.1A.5 — Single getter for the active restaurant context.
 * Checks multiple storage locations for backward-compat.
 */
function getRestaurantId() {
  const u = getUser();
  return (
    localStorage.getItem(TF_KEYS.restaurantId) ||
    (u && (u.restaurant_id || u.restaurantId)) ||
    ''
  );
}


// ── 6. SESSION STORAGE HELPERS ──────────────────────────────────────

/**
 * buildSessionObject(token, user, role)
 * 7F.1A.3 / 7F.1B.3 — Unified session object structure.
 * Now includes permissions and sessionId persisted via TF_KEYS.
 * All modules that create sessions must use this shape.
 *
 * @returns {{
 *   userId: string,
 *   restaurantId: string,
 *   roleId: string,
 *   permissions: object,
 *   token: string,
 *   active: boolean,
 *   sessionId: string,
 *   createdAt: string
 * }}
 */
function buildSessionObject(token, user, role) {
  const u = user || {};
  const sessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const roleId = normalizeRole(role || u.role || '');
  const meta = TF_ROLE_METADATA[roleId] || TF_ROLE_METADATA['staff'] || {};
  // 7F.1G.4 — embed runtime scope in session object
  const scope = getRuntimeScope(roleId);
  // 7F.1G.3 — restaurant fields are only populated for restaurant-scoped sessions.
  // Platform sessions (superadmin, platform_admin, platform_staff) must never carry
  // a restaurantId — doing so could leak restaurant context into the platform runtime.
  const isRestaurantScope = (scope === TF_SCOPE.RESTAURANT);
  const restaurantId   = isRestaurantScope ? (u.restaurant_id || u.restaurantId || '') : '';
  const restaurantName = isRestaurantScope ? (u.restaurant_name || u.restaurantName || '') : '';
  return {
    userId:         u.userId || u.email || u.restaurant_id || '',
    // 7F.1G.4 — runtime scope embedded in session
    scope,
    // 7F.1C.3 — restaurant context bound to session (empty for platform sessions)
    restaurantId,
    restaurantName,
    roleId,
    permissions:  meta.permissions ? Object.assign({}, meta.permissions) : {},
    token:        token || '',
    active:       true,
    sessionId,
    createdAt:    new Date().toISOString(),
  };
}

/**
 * saveSession(token, user, role)
 * Persist a successful regular login to localStorage.
 * 7F.1A.6 — uses canonical TF_KEYS only.
 * 7F.1B.3 — also caches permissions for runtime access without re-parsing.
 */
function saveSession(token, user, role) {
  localStorage.setItem(TF_KEYS.token, token);
  localStorage.setItem(TF_KEYS.user, JSON.stringify(user));
  const normalizedRole = normalizeRole(role);
  localStorage.setItem(TF_KEYS.role, normalizedRole);
  // 7F.1G.4 — persist runtime scope so every module can detect it without re-deriving
  const scope = getRuntimeScope(normalizedRole);
  localStorage.setItem(TF_KEYS.runtimeScope, scope);
  // 7F.1A.5 / 7F.1C.1 — bind restaurant context at root level for fast access
  const restaurantId   = (user && (user.restaurant_id || user.restaurantId)) || '';
  const restaurantName = (user && (user.restaurant_name || user.restaurantName)) || '';
  if (restaurantId && scope === TF_SCOPE.RESTAURANT) {
    // 7F.1G.3 — only bind restaurant context for restaurant-scoped sessions
    setRestaurantContext(restaurantId, restaurantName);
  }
  // 7F.1A.3 — persist unified session id
  const sessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  localStorage.setItem(TF_KEYS.sessionId, sessionId);
  // 7F.1H.1 — record login as first activity so inactivity timeout starts from now
  try { localStorage.setItem(TF_LAST_ACTIVITY_KEY, Date.now().toString()); } catch (_) {}
  // 7F.5.3 — Resolve permissions via RolePermissionMap when available (Phase 7F.5).
  // RolePermissionMap.getPermissionsForSession() returns both canonical snake_case
  // keys (for PermissionEngine) AND legacy camelCase keys (for TF_AUTH.can() /
  // TF_ROLE_CONTEXT.can()), ensuring full backward compat with all runtime pages.
  // Falls back to TF_ROLE_METADATA (Phase 7F.1B.3) when the map is not yet loaded.
  let _resolvedPerms;
  if (typeof RolePermissionMap !== 'undefined') {
    _resolvedPerms = RolePermissionMap.getPermissionsForSession(normalizedRole);
    console.log('[Auth 7F.5.3] Permissions resolved via RolePermissionMap for role:', normalizedRole);
  } else {
    const meta = TF_ROLE_METADATA[normalizedRole] || TF_ROLE_METADATA['staff'] || {};
    _resolvedPerms = meta.permissions || {};
  }
  localStorage.setItem(TF_KEYS.permissions, JSON.stringify(_resolvedPerms));
  console.log(
    '[Auth 7F.1G.4] Session saved — role:', normalizedRole,
    '| scope:', scope,
    '| restaurantId:', (scope === TF_SCOPE.RESTAURANT ? restaurantId || '(none)' : 'N/A (platform)'),
    '| sessionId:', sessionId
  );
  // 7F.6 — Notify session & device managers that a new session is live.
  if (typeof _tf6OnSessionSaved === 'function') {
    _tf6OnSessionSaved(sessionId, normalizedRole, scope);
  }
  // ── 7F.7.2 — Log successful login ─────────────────────────────────────────
  // Wrapped in setTimeout(0) so it fires after saveSession returns (async-safe).
  // Guard with typeof so ActivityLogger is optional.
  try {
    if (typeof ActivityLogger !== 'undefined' && ActivityLogger.Auth) {
      var _u = JSON.parse(localStorage.getItem(TF_KEYS.user) || 'null') || {};
      setTimeout(function () {
        try {
          ActivityLogger.Auth.logLogin({
            userId      : _u.userId || _u.email || '',
            roleId      : normalizedRole,
            restaurantId: restaurantId || '',
            sessionId   : sessionId,
            scope       : scope,
            metadata    : {
              role        : normalizedRole,
              scope       : scope,
              restaurantId: restaurantId || '',
            },
          });
        } catch (_) {}
      }, 0);
    }
  } catch (_) {}

  // Phase 43.1 — Signal PermissionEngine to reload MongoDB-backed permissions.
  // Wrapped in setTimeout(0) so it fires after saveSession returns and the
  // token is guaranteed to be in localStorage before the fetch executes.
  setTimeout(function () {
    try {
      window.dispatchEvent(new CustomEvent('tf:permissions:load'));
      console.log('[Auth 43.1] ✅ tf:permissions:load dispatched — PermissionEngine will reload.');
    } catch (_) {}
  }, 0);

  // Phase 71 FIX: Force BillingConfigManager to reload for the new restaurant.
  // Without this, BCM's module-level guard (_phase check) prevents re-initialization
  // in the same Electron window session, causing the billing form to show stale data
  // from the previous restaurant. reload() resets _initialLoad and re-runs load() +
  // _pullFromMongo() so the new restaurant's config is fetched fresh.
  setTimeout(function () {
    try {
      if (typeof BillingConfigManager !== 'undefined' && typeof BillingConfigManager.reload === 'function') {
        BillingConfigManager.reload();
        console.log('[Auth Phase 71] ✅ BillingConfigManager.reload() triggered for new restaurant session.');
      }
    } catch (_) {}
  }, 100); // slight delay so tf_restaurant_id is guaranteed in localStorage first
}

/**
 * clearSession()
 * Remove the regular (restaurant) session.
 * Does NOT touch superadmin keys.
 * 7F.1B.3 — also clears persisted permissions.
 * 7F.1B.8 — clears runtime role context to prevent stale state.
 * 7F.1G.4 — clears runtime scope to prevent scope leakage.
 * 7F.1G.8 — Isolation Stability: only clears if no platform session is active,
 *            or if we're explicitly clearing a restaurant session to prevent
 *            cross-scope contamination from a restaurant logout wiping platform state.
 */
function clearSession() {
  // 7F.6 — Notify device manager before clearing storage
  if (typeof _tf6OnSessionCleared === 'function') {
    _tf6OnSessionCleared();
  }
  // 7F.1G.8 — Do not wipe the runtime scope if a platform (sa_token) session is
  // concurrently active; the scope marker belongs to the still-live platform session.
  const saTokenAlive = !!(
    localStorage.getItem(TF_KEYS.saToken) ||
    localStorage.getItem(TF_KEYS.saTokenAlt)
  );

  // Phase 36.3 — Clear per-restaurant billing data from localStorage on logout.
  // This prevents Restaurant A's billing settings leaking into Restaurant B's session
  // when both share the same device. Scoped keys are rid-specific so only this
  // restaurant's data is removed; other restaurants' keys are untouched.
  try {
    const rid = localStorage.getItem(TF_KEYS.restaurantId);
    if (rid) {
      localStorage.removeItem('tf_billing_' + rid);
      localStorage.removeItem('tf_billing_config_ts_' + rid);
      localStorage.removeItem('tf_billing_logo_' + rid);
      localStorage.removeItem('tf_restaurant_settings_' + rid);
      // Phase 71 FIX: Also clear StorageManager-keyed billing data.
      // StorageManager.save('billing_settings', data) writes 'tf_billing_settings_<rid>'
      // which was never removed here — causing Restaurant A's form data to persist
      // in localStorage and bleed into the next session on the same device.
      localStorage.removeItem('tf_billing_settings_' + rid);
      localStorage.removeItem('tf_notification_settings_' + rid);
      localStorage.removeItem('tf_item_system_settings_' + rid);
      // Clear sequence counters for this restaurant
      const allKeys = Object.keys(localStorage);
      allKeys.forEach(k => {
        if (k.startsWith('tf_seq_' + rid + '_')) {
          localStorage.removeItem(k);
        }
      });
      console.log('[Auth Phase 36.3 / Phase 71] Cleared all billing localStorage for rid:', rid);
    }
    // Also clear any legacy unscoped keys (pre-Phase-36 remnants)
    localStorage.removeItem('tf_billing_settings');
    localStorage.removeItem('tf_billing_config_ts');
    localStorage.removeItem('tf_billing_logo');
    localStorage.removeItem('tf_restaurant_settings');
  } catch (_clearErr) {
    console.warn('[Auth Phase 36.3] Billing localStorage cleanup error:', _clearErr);
  }

  localStorage.removeItem(TF_KEYS.token);
  localStorage.removeItem(TF_KEYS.user);
  localStorage.removeItem(TF_KEYS.role);
  localStorage.removeItem(TF_KEYS.restaurantId);
  localStorage.removeItem(TF_KEYS.restaurantName);  // 7F.1C.1
  localStorage.removeItem(TF_KEYS.restaurantCtx);   // 7F.1C.1
  localStorage.removeItem(TF_KEYS.sessionId);
  localStorage.removeItem(TF_KEYS.permissions);  // 7F.1B.3

  // 7F.1H.1 — clear inactivity timestamp so a new session starts fresh
  localStorage.removeItem(TF_LAST_ACTIVITY_KEY);

  // 7F.1G.4 — only clear the scope marker when there is no surviving platform session.
  // If sa_token is still present, the scope should remain 'platform'.
  if (!saTokenAlive) {
    localStorage.removeItem(TF_KEYS.runtimeScope);
  }

  // 7F.1B.8 — reset runtime context to prevent stale role state after logout
  if (window._TF_ROLE_CONTEXT) {
    window._TF_ROLE_CONTEXT._invalidate();
  }

  // Phase 36.2 — Reset tenant-ready gate so next restaurant login gets a fresh
  // _tfWhenRestaurantReady dispatch. Without this, invoice-lifecycle-manager and
  // invoice-ledger-manager never reinitialize for the new restaurant, causing
  // sequence cross-contamination and ledger data leaking across restaurants.
  if (typeof _tfResetTenantReady === 'function') {
    _tfResetTenantReady();
  }

  // 7F.6.5 — Notify TFSession (session-manager.js) so it can update the
  // revocation registry and fire its own LOGOUT event listeners.
  // Guard with typeof so auth.js stays independent of session-manager.js load order.
  if (typeof TFSession !== 'undefined' && typeof TFSession.revoke === 'function') {
    TFSession.revoke('auth_clear_session');
  }

  // ── 7F.7.2 — Log logout event ─────────────────────────────────────────────
  try {
    if (typeof ActivityLogger !== 'undefined' && ActivityLogger.Auth) {
      setTimeout(function () {
        try {
          ActivityLogger.Auth.logLogout({
            metadata: { reason: 'user_logout' },
          });
        } catch (_) {}
      }, 0);
    }
  } catch (_) {}
}

// ── 7F.6 — Session Manager integration hooks ───────────────────────────────
//
// These two internal hooks ensure session-manager.js and
// device-session-manager.js stay in sync with auth.js session lifecycle
// without requiring auth.js to import or depend on those files.
//
// _tf6OnSessionSaved(sessionId, roleId, scope):
//   Called at the end of saveSession(). Registers device presence and
//   notifies TFSession that a new session is live.
//
// _tf6OnSessionCleared():
//   Called at the end of clearSession(). Clears device presence and
//   stops the device heartbeat.
//
// Both functions guard with typeof — safe when Phase 7F.6 files are absent.
// ─────────────────────────────────────────────────────────────────────────

function _tf6OnSessionSaved(sessionId, roleId, scope) {
  // Notify DeviceSessionManager to register presence for this device
  if (typeof DeviceSessionManager !== 'undefined') {
    try { DeviceSessionManager.registerPresence(); } catch (_) {}
    try { DeviceSessionManager.startHeartbeat(); } catch (_) {}
  }
  // Notify TFSession that session data has changed
  if (typeof TFSession !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(
        (TFSession.SESSION_EVENT && TFSession.SESSION_EVENT.CHANGED) || 'tf:session:changed',
        { detail: { sessionId: sessionId, roleId: roleId, scope: scope } }
      ));
    } catch (_) {}
  }
}

function _tf6OnSessionCleared() {
  if (typeof DeviceSessionManager !== 'undefined') {
    try { DeviceSessionManager.clearPresence(); } catch (_) {}
    try { DeviceSessionManager.stopHeartbeat(); } catch (_) {}
  }
}

// ── 7F.1G.4 — Typed session builder helpers ────────────────────────────────
// These replace ad-hoc buildSessionObject calls with scope-explicit variants.
// Platform sessions never carry restaurantId. Restaurant sessions always do.

/**
 * buildPlatformSession(token, user, role)
 * 7F.1G.4 — Build a PLATFORM_SESSION object.
 * Shape: { platformUserId, roleId, scope: 'platform', token, sessionId, createdAt }
 * Restaurant fields are always empty — platform sessions have no restaurant scope.
 *
 * @param {string} token
 * @param {object} user   — must have userId or email
 * @param {string} role   — must be a platform role (superadmin | platform_admin | platform_staff)
 * @returns {object}
 */
function buildPlatformSession(token, user, role) {
  const u = user || {};
  const roleId = normalizeRole(role || u.role || 'superadmin');
  const sessionId = 'sess_platform_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  // Enforce: platform session must have a platform role
  if (!isPlatformRuntime(roleId)) {
    console.warn('[Auth 7F.1G.4] buildPlatformSession called with non-platform role:', roleId, '— proceeding but verify caller.');
  }
  return {
    // Session type marker
    scope:          TF_SCOPE.PLATFORM,
    // Identity
    platformUserId: u.userId || u.email || u.adminEmail || '',
    roleId,
    // Platform sessions never carry restaurant context
    restaurantId:   '',
    restaurantName: '',
    // Auth
    token:          token || '',
    active:         true,
    sessionId,
    createdAt:      new Date().toISOString(),
  };
}

/**
 * buildRestaurantSession(token, user, role)
 * 7F.1G.4 — Build a RESTAURANT_SESSION object.
 * Shape: { restaurantId, userId, roleId, scope: 'restaurant', permissions, token, sessionId, createdAt }
 *
 * @param {string} token
 * @param {object} user   — must have restaurant_id / restaurantId
 * @param {string} role   — must be a restaurant role
 * @returns {object}
 */
function buildRestaurantSession(token, user, role) {
  const u = user || {};
  const roleId = normalizeRole(role || u.role || 'staff');
  const sessionId = 'sess_rest_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  // Enforce: restaurant session must have a restaurant role
  if (isPlatformRuntime(roleId)) {
    console.warn('[Auth 7F.1G.4] buildRestaurantSession called with platform role:', roleId, '— this is likely a bug.');
  }
  const meta = TF_ROLE_METADATA[roleId] || TF_ROLE_METADATA['staff'] || {};
  return {
    // Session type marker
    scope:          TF_SCOPE.RESTAURANT,
    // Identity
    userId:         u.userId || u.email || u.restaurant_id || '',
    restaurantId:   u.restaurant_id || u.restaurantId || '',
    restaurantName: u.restaurant_name || u.restaurantName || '',
    roleId,
    // Permission snapshot
    permissions:    meta.permissions ? Object.assign({}, meta.permissions) : {},
    // Auth
    token:          token || '',
    active:         true,
    sessionId,
    createdAt:      new Date().toISOString(),
  };
}

/**
 * getScopedSession()
 * 7F.1G.4 — Returns the active typed session object, typed by current scope.
 * Returns null when not logged in.
 * @returns {object|null}
 */
function getScopedSession() {
  const scope = getStoredRuntimeScope();
  const token = getToken();
  const user  = getUser();
  if (!token || !user) return null;
  const role = normalizeRole(getRole());
  if (scope === TF_SCOPE.PLATFORM) {
    return buildPlatformSession(token, user, role);
  }
  return buildRestaurantSession(token, user, role);
}

/**
 * assertRestaurantScope(context)
 * 7F.1G.5 — Throws (or returns false + logs) if the current session is not
 * restaurant-scoped. Call at the top of any restaurant-only runtime module.
 *
 * @param {string} [context]  identifying string for log messages
 * @returns {boolean}  true if in restaurant scope; false + console.warn if not
 */
function assertRestaurantScope(context) {
  const scope = getStoredRuntimeScope();
  if (scope === TF_SCOPE.RESTAURANT) return true;
  console.warn(
    '[Auth 7F.1G.5] assertRestaurantScope FAILED' + (context ? ' in ' + context : '') +
    ' — current scope:', scope, '| role:', normalizeRole(getRole()) || '(none)'
  );
  return false;
}

/**
 * assertPlatformScope(context)
 * 7F.1G.5 — Symmetric guard for platform-only modules.
 *
 * @param {string} [context]
 * @returns {boolean}
 */
function assertPlatformScope(context) {
  const scope = getStoredRuntimeScope();
  if (scope === TF_SCOPE.PLATFORM) return true;
  console.warn(
    '[Auth 7F.1G.5] assertPlatformScope FAILED' + (context ? ' in ' + context : '') +
    ' — current scope:', scope, '| role:', normalizeRole(getRole()) || '(none)'
  );
  return false;
}

/**
 * saveSaSession(token, adminEmail)
 * Persist a successful superadmin login to localStorage.
 * 7F.1G.2 — Platform auth: saved with platform scope, separate from restaurant session.
 */
function saveSaSession(token, adminEmail) {
  localStorage.setItem(TF_KEYS.saToken,    token);
  localStorage.setItem(TF_KEYS.saTokenAlt, token);
  if (adminEmail) localStorage.setItem(TF_KEYS.saAdminEmail, adminEmail);
  // 7F.1G.2 — mark this as a platform-scoped session; isolate from restaurant runtime
  localStorage.setItem(TF_KEYS.runtimeScope, TF_SCOPE.PLATFORM);
  console.log('[Auth 7F.1G.2] Platform session saved — scope: platform | email:', adminEmail || '(none)');
}

/**
 * clearSaSession()
 * Remove only the superadmin keys (used by logout() in superadmin.js).
 * 7F.1G.2 — Also clears the platform runtime scope marker.
 */
function clearSaSession() {
  localStorage.removeItem(TF_KEYS.saToken);
  localStorage.removeItem(TF_KEYS.saTokenAlt);
  localStorage.removeItem(TF_KEYS.saAdminEmail);
  // 7F.1G.2 — clear platform scope marker; prevents stale scope after SA logout
  localStorage.removeItem(TF_KEYS.runtimeScope);
}


// ── 7. REDIRECT HELPERS ─────────────────────────────────────────────

/**
 * redirectByRole(role, base)
 * Navigate to the correct landing page for a given role.
 * 7F.1A.4 / 7F.1B.1 — fully metadata-driven. No hardcoded role strings.
 *   Reads runtimeTarget from TF_ROLE_METADATA.
 *   Targets: 'superadmin' | 'services' | 'counter' | 'kitchen' | 'table'
 *   Unknown / future roles fall back to 'services' (workspace launcher).
 *
 * @param {string} role
 * @param {string} [base='..'] - path prefix to prepend
 */
function redirectByRole(role, base) {
  base = base || '..';
  const r = normalizeRole(role);
  const meta = TF_ROLE_METADATA[r] || {};
  const target = meta.runtimeTarget || 'services';

  // ── 7F.1G.6 — Platform roles MUST always land on the superadmin panel ──────
  // Regardless of runtimeTarget, any platform-scoped role that somehow ends up
  // calling redirectByRole is always redirected to superadmin — never to a
  // restaurant operational page.
  if (isPlatformRuntime(r) && target !== 'superadmin') {
    console.warn('[Auth 7F.1G.6] redirectByRole: platform role "' + r + '" redirected to superadmin (not ' + target + ').');
    window.location.href = base + '/superadmin/superadmin.html';
    return;
  }

  const RUNTIME_PATHS = {
    superadmin: '/superadmin/superadmin.html',
    services:   '/services/services.html',
    counter:    '/counter/counter.html',
    kitchen:    '/kitchen/kitchen.html',
    table:      '/table/table.html',
  };

  const path = RUNTIME_PATHS[target] || RUNTIME_PATHS['services'];
  window.location.href = base + path;
}

/**
 * redirectToLogin(base)
 * Send the user back to the login page (replace so Back button doesn't return).
 */
function redirectToLogin(base) {
  base = base || '..';
  window.location.replace(base + '/login/login.html');
}


// ── 8. AUTH HEADER HELPERS ──────────────────────────────────────────
/**
 * tfAuthHeaders()
 * Returns the JSON + Bearer-token header object for regular (tf_token) API calls.
 */
function tfAuthHeaders() {
  return {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + getToken(),
  };
}

/**
 * saAuthHeaders()
 * Returns headers for superadmin API calls (uses sa_token).
 */
function saAuthHeaders() {
  return {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + getSaToken(),
  };
}

// ── 8B. PERMISSION & RUNTIME CONTEXT HELPERS (7F.1B.4 / 7F.1B.5) ──

/**
 * getPermissions()
 * Returns the permissions object for the current session role.
 * Uses cached tf_permissions first; falls back to live metadata lookup.
 * 7F.1B.3 — zero re-parse overhead on hot paths.
 */
function getPermissions() {
  try {
    const raw = localStorage.getItem(TF_KEYS.permissions);
    if (raw) return JSON.parse(raw);
  } catch (_) { /* fall through */ }
  const role = normalizeRole(getRole());
  const meta = TF_ROLE_METADATA[role] || TF_ROLE_METADATA['staff'] || {};
  return meta.permissions || {};
}

/**
 * can(permission) → boolean
 * 7F.1B.4 — Dynamic role validation via metadata. No hardcoded role checks.
 * Returns true if the current session role has the given permission flag.
 *
 * Permission flags (defined in TF_ROLE_METADATA above):
 *   viewReports, manageStaff, manageSettings, settlement, discount,
 *   discountOverride, refund, voidOrder, placeOrders, viewKitchen,
 *   manageMenu, viewIntelligence
 *
 * Usage (replaces hardcoded checks everywhere):
 *   ✅  TF_AUTH.can('settlement')                     → dynamic, future-safe
 *   ❌  role === 'cashier' || role === 'admin'         → hardcoded, fragile
 *
 * @param {string} permission
 * @returns {boolean}
 */
function can(permission) {
  return getPermissions()[permission] === true;
}

/**
 * getRoleMetadata(role)
 * 7F.1B.5 — Returns the full metadata entry for a given role id.
 * Defaults to current session role when omitted.
 * Returns null for unknown roles.
 * @param {string} [role]
 * @returns {object|null}
 */
function getRoleMetadata(role) {
  const r = normalizeRole(role || getRole());
  return TF_ROLE_METADATA[r] || null;
}

/**
 * getRuntimeTarget(role) → string
 * 7F.1B.5 — Returns the workspace module this role lands on.
 * @param {string} [role]
 * @returns {string}  'table' | 'counter' | 'kitchen' | 'services' | 'superadmin'
 */
function getRuntimeTarget(role) {
  const meta = getRoleMetadata(role);
  return (meta && meta.runtimeTarget) || 'services';
}

// ── 8C. RUNTIME ROLE CONTEXT OBJECT (7F.1B.5) ──────────────────────
// TF_ROLE_CONTEXT: lightweight live accessor any runtime module can import.
// Deliberately kept separate from TF_AUTH to avoid circular coupling.
//
// Usage in any runtime module:
//   const ctx = window.TF_ROLE_CONTEXT;
//   if (ctx.can('settlement'))    { showSettleButton(); }
//   if (ctx.can('viewKitchen'))   { mountKDS(); }
//   console.log(ctx.label());          // 'Cashier'
//   console.log(ctx.runtimeTarget()); // 'counter'
const _TF_ROLE_CONTEXT_IMPL = {
  role:          () => normalizeRole(getRole()),
  label:         () => { const m = getRoleMetadata(); return (m && m.label) || normalizeRole(getRole()); },
  runtimeTarget: () => getRuntimeTarget(),
  can,
  permissions:   getPermissions,
  hierarchy:     () => getRoleWeight(getRole()),
  isLoggedIn,
  restaurantId:  getRestaurantId,
  // 7F.1C.3 — expose restaurant name and full context
  restaurantName: () => localStorage.getItem(TF_KEYS.restaurantName) || '',
  restaurantContext: getRestaurantContext,
  // 7F.1C.4 — runtime restaurant scope validation
  validateScope: validateRestaurantScope,
  sessionId:     () => localStorage.getItem(TF_KEYS.sessionId) || '',
  // 7F.1G.1 — Runtime scope (platform | restaurant)
  runtimeScope:   getStoredRuntimeScope,
  isPlatform:     () => isPlatformRuntime(getRole()),
  isRestaurant:   () => isRestaurantRuntime(getRole()),
  /**
   * _invalidate() — 7F.1B.8 stale-state guard.
   * Called by clearSession(). Future phases can dispatch events here.
   * @private
   */
  _invalidate: () => {
    console.log('[TF_ROLE_CONTEXT] ♻️  Role context invalidated (session cleared).');
    window.dispatchEvent(new CustomEvent('tf:role:invalidated'));
  },
};

// Expose globally so any runtime module (table, counter, kitchen…) can use it
// without needing to load TF_AUTH in full.
window._TF_ROLE_CONTEXT = _TF_ROLE_CONTEXT_IMPL;
window.TF_ROLE_CONTEXT  = _TF_ROLE_CONTEXT_IMPL;


// ── 9. CENTRAL AUTH STATE MANAGER (7F.1A.2 / 7F.1A.5 / 7F.1B.5) ──
// Single object that exposes the live auth state to any module.
// Modules should call TF_AUTH methods instead of reading localStorage directly.
const TF_AUTH = {

  /** Returns the current session token (regular user). */
  token:          getToken,

  /** Returns the current user object. */
  user:           getUser,

  /** Returns the current role string (normalised). */
  role:           () => normalizeRole(getRole()),

  /** Returns the active restaurant_id. */
  restaurantId:   getRestaurantId,

  // 7F.1C.1/7F.1C.3 — Restaurant context accessors
  /** Returns the restaurant name for the active session. */
  restaurantName: () => localStorage.getItem(TF_KEYS.restaurantName) || '',
  /** Returns the full restaurant context object { id, name }. */
  restaurantContext: getRestaurantContext,
  /** Binds (or rebinds) the session to a restaurant. */
  setRestaurantContext,
  /** 7F.1C.4 — Validates that a restaurantId matches the active session. */
  validateScope: validateRestaurantScope,

  /** Returns true if a regular session is active. */
  isLoggedIn:     isLoggedIn,

  /** Returns the session ID for the current session. */
  sessionId:      () => localStorage.getItem(TF_KEYS.sessionId) || '',

  /** Returns true if the current role is admin-level. */
  isAdmin:        () => isAdminRole(getRole()),

  /** Returns true if the current role is a staff role. */
  isStaff:        () => isStaffRole(getRole()),

  /** Returns true if the role equals the given role string (case-insensitive). */
  isRole:         (r) => normalizeRole(getRole()) === normalizeRole(r),

  /**
   * hasRole(roles)
   * Returns true if the current role is in the given list.
   * @param {string|string[]} roles
   */
  hasRole:        (roles) => {
    const current = normalizeRole(getRole());
    const list = Array.isArray(roles) ? roles : [roles];
    return list.map(normalizeRole).includes(current);
  },

  /**
   * hasMinHierarchy(minLevel)
   * Returns true if the current role's hierarchy weight >= minLevel.
   */
  hasMinHierarchy: (minLevel) => getRoleWeight(getRole()) >= minLevel,

  // 7F.1B.4 — Dynamic permission check (replaces hardcoded role comparisons)
  can,

  // 7F.1B.5 — Full permissions object for the current role
  permissions:    getPermissions,

  // 7F.1B.5 — Role metadata accessors
  getMetadata:    getRoleMetadata,
  runtimeTarget:  getRuntimeTarget,

  // Session management
  save:          saveSession,
  clear:         clearSession,
  saveSa:        saveSaSession,
  clearSa:       clearSaSession,
  buildSession:  buildSessionObject,
  // 7F.1G.4 — Typed scoped session builders (PLATFORM_SESSION / RESTAURANT_SESSION)
  buildPlatformSession,
  buildRestaurantSession,
  getScopedSession,
  // 7F.1G.5 — Runtime scope assertion helpers
  assertRestaurantScope,
  assertPlatformScope,

  // Routing
  redirectByRole,
  redirectToLogin,

  // Headers
  headers:       tfAuthHeaders,
  saHeaders:     saAuthHeaders,

  // Role constants (for consuming code — avoids magic strings)
  ROLES:         TF_ROLES,
  HIERARCHY:     TF_ROLE_HIERARCHY,
  METADATA:      TF_ROLE_METADATA,   // 7F.1B.2 — full registry exposed

  // Runtime context shortcut (same as window.TF_ROLE_CONTEXT)
  context:       () => window.TF_ROLE_CONTEXT,

  // ── 7F.1G — Runtime Scope Isolation ──────────────────────────────────────
  /** Returns 'platform' or 'restaurant' scope for a given role (or current session role). */
  getRuntimeScope,
  /** True if role (or current session) is in the platform runtime. */
  isPlatformRuntime,
  /** True if role (or current session) is in the restaurant runtime. */
  isRestaurantRuntime,
  /** Validates the current session belongs to expectedScope; logs + returns false on mismatch. */
  validateRuntimeScope,
  /** Returns the persisted runtime scope string for the active session. */
  getStoredRuntimeScope,
  /** Scope constant map: { PLATFORM: 'platform', RESTAURANT: 'restaurant' } */
  SCOPE:         TF_SCOPE,
  PLATFORM_ROLES: TF_PLATFORM_ROLES,
  RESTAURANT_ROLES: TF_RESTAURANT_ROLES,

  // ── 7F.1H — Inactivity timeout (Phase 7F.1H.1) ───────────────────────────
  touchActivity,
  isSessionExpiredByInactivity,
  startInactivityWatcher,
  SESSION_TIMEOUT_MS,

  // ── 7F.1D.1 — Page-level access check ───────────────────────────────────
  // Delegates to RuntimeRouteGuard when loaded; falls back to a metadata check.
  // Usage: TF_AUTH.canAccessPage('counter') → true / false
  canAccessPage: function (page, role) {
    if (typeof RuntimeRouteGuard !== 'undefined') {
      return RuntimeRouteGuard.canAccess(page, role);
    }
    // Minimal inline fallback (same logic as RuntimeRouteGuard)
    var r = normalizeRole(role || getRole());
    if (!r) return false;
    var meta = TF_ROLE_METADATA[r];
    if (!meta) return false;
    // If the role's runtimeTarget matches the page, allow it
    if (meta.runtimeTarget === page) return true;
    // Admin/manager/owner can access anything
    return isAdminRole(r) || r === TF_ROLES.MANAGER;
  },
};

// ── 11. PHASE 7F.1E — PROTECTED RUNTIME ACCESS ───────────────────
// requireRuntimeAuth(page, opts)
//   Lightweight guard callable from any runtime page script.
//   Performs: session check → scope check → page access check → permission gate.
//   Redirects immediately if any check fails. Safe to call before DOM is ready.
//
//   page    : page key ('counter'|'table'|'kitchen'|'services'|'settings'|
//             'intelligence'|'billing'|'settlement'|'reports'|'superadmin')
//   opts    : { requiredPermission?, base?, skipScopeCheck? }
//
// Usage (top of counter.js / table.js / kitchen.js / settings.js etc.):
//   requireRuntimeAuth('counter');
//   requireRuntimeAuth('settings', { requiredPermission: 'manageSettings' });
//   requireRuntimeAuth('intelligence', { requiredPermission: 'viewIntelligence' });
//
// 7F.1E.1 — Runtime Access Guards (delegates to RuntimeRouteGuard when present)
// 7F.1E.3 — Role-Specific Runtime Flags (uses TF_ROLE_METADATA permission map)
// 7F.1E.4 — Session-Integrated Access (checks session + restaurantId together)
// 7F.1E.5 — Error & Warning Handling (console.warn + ActivityLogger if loaded)
//
const _TF_PAGE_ROLE_MAP = {
  counter     : ['cashier', 'admin', 'manager', 'restaurant'],
  table       : ['waiter',  'admin', 'manager', 'restaurant'],
  kitchen     : ['kitchen', 'admin', 'manager', 'restaurant'],
  services    : ['admin', 'manager', 'restaurant'],
  settings    : ['admin', 'manager', 'restaurant'],
  intelligence: ['admin', 'restaurant'],
  billing     : ['admin', 'manager', 'restaurant'],
  settlement  : ['admin', 'manager', 'cashier', 'restaurant'],
  reports     : ['admin', 'manager', 'restaurant'],
  // 7F.1G.2 — platform_admin and platform_staff can access the superadmin panel
  superadmin  : ['superadmin', 'platform_admin', 'platform_staff'],
};

function requireRuntimeAuth(page, opts) {
  opts = opts || {};
  const base               = opts.base || '..';
  const requiredPermission = opts.requiredPermission || null;
  const skipScope          = opts.skipScopeCheck || false;

  // 7F.1E.1 — Delegate to RuntimeRouteGuard when available (preferred path).
  // RuntimeRouteGuard.protect() handles all five guard steps.
  if (typeof RuntimeRouteGuard !== 'undefined') {
    RuntimeRouteGuard.protect({ page, requiredPermission, base, skipScopeCheck: skipScope });
    return;
  }

  // ── Inline fallback guard (used when RuntimeRouteGuard is not loaded) ─────
  // 7F.1E.4 — Session check
  if (!isLoggedIn()) {
    console.warn('[Auth 7F.1E] 🔒 No active session — redirecting to login. page:', page);
    _logSecurityEvent('NO_SESSION', page, '');
    redirectToLogin(base);
    return;
  }

  const role = normalizeRole(getRole());

  if (!role) {
    console.warn('[Auth 7F.1E] 🔒 Session has no role — redirecting to login. page:', page);
    _logSecurityEvent('NO_ROLE', page, '');
    redirectToLogin(base);
    return;
  }

  // ── 7F.1G.6 — Scoped Runtime Routing: cross-scope page access guard ───────
  // Platform roles (superadmin, platform_admin, platform_staff) cannot access
  // restaurant operational runtime pages. Restaurant roles cannot access
  // platform admin pages. This is the core isolation boundary.
  const isSuperadminPage = (page === 'superadmin');
  const isRestaurantPage = !isSuperadminPage;
  if (isSuperadminPage && !isPlatformRuntime(role)) {
    console.warn('[Auth 7F.1G.6] 🚫 Restaurant role "' + role + '" blocked from platform page "' + page + '"');
    _logSecurityEvent('CROSS_SCOPE_DENIED', page, role);
    redirectByRole(role, base);
    return;
  }
  if (isRestaurantPage && isPlatformRuntime(role)) {
    console.warn('[Auth 7F.1G.6] 🚫 Platform role "' + role + '" blocked from restaurant page "' + page + '"');
    _logSecurityEvent('CROSS_SCOPE_DENIED', page, role);
    window.location.replace(base + '/superadmin/superadmin.html');
    return;
  }

  // 7F.1E.4 — Restaurant scope check (all platform roles bypass — they have no restaurantId)
  if (!skipScope && !isPlatformRuntime(role)) {
    const rid = getRestaurantId();
    if (!rid) {
      console.warn('[Auth 7F.1E] 🔒 No restaurantId in session — redirecting to login. role:', role);
      _logSecurityEvent('NO_RESTAURANT_SCOPE', page, role);
      redirectToLogin(base);
      return;
    }
    // Cross-restaurant scope validation
    if (!validateRestaurantScope(rid)) {
      console.warn('[Auth 7F.1E] 🔒 Restaurant scope mismatch — redirecting to login. role:', role);
      _logSecurityEvent('SCOPE_MISMATCH', page, role);
      redirectToLogin(base);
      return;
    }
  }

  // 7F.1E.3 — Page role check
  const allowed = _TF_PAGE_ROLE_MAP[page];
  if (allowed) {
    const myH   = TF_ROLE_HIERARCHY[role] || 0;
    const minH  = Math.min(...allowed.map(r => TF_ROLE_HIERARCHY[r] || 0));
    const pass  = role === TF_ROLES.SUPERADMIN || myH >= minH;
    if (!pass) {
      console.warn('[Auth 7F.1E] 🚫 Role "' + role + '" cannot access page "' + page + '" — redirecting home.');
      _logSecurityEvent('PAGE_ACCESS_DENIED', page, role);
      redirectByRole(role, base);
      return;
    }
  }

  // 7F.1E.3 — Permission gate
  if (requiredPermission && !can(requiredPermission)) {
    console.warn('[Auth 7F.1E] 🚫 Permission "' + requiredPermission + '" denied for role "' + role + '".');
    _logSecurityEvent('PERMISSION_DENIED', page, role, requiredPermission);
    redirectByRole(role, base);
    return;
  }

  console.log('[Auth 7F.1E] ✅ Access granted — page:', page, '| role:', role, '| restaurantId:', getRestaurantId() || 'n/a');
}

// ── 7F.1E.5 — Security event logging helper ─────────────────────
// Logs to ActivityLogger if loaded; always logs to console.
function _logSecurityEvent(reason, page, role, permission) {
  const msg = '[SECURITY] ' + reason + ' — page:' + page + ' | role:' + (role || '(none)') + (permission ? ' | perm:' + permission : '');
  console.warn(msg);
  // Emit browser event so activity-logger.js or any listener can record it
  try {
    window.dispatchEvent(new CustomEvent('tf:security:denied', {
      detail: { reason, page, role: role || '', permission: permission || '', ts: Date.now() }
    }));
  } catch (_) {}
}

// Expose requireRuntimeAuth globally for all page scripts
window.requireRuntimeAuth = requireRuntimeAuth;

// ── 7F.1G — Runtime Scope Isolation global exports ────────────────────────
// Expose scope functions globally so any module can validate its runtime context
// without importing the full TF_AUTH object.
window.TF_SCOPE               = TF_SCOPE;
window.TF_PLATFORM_ROLES      = TF_PLATFORM_ROLES;
window.TF_RESTAURANT_ROLES    = TF_RESTAURANT_ROLES;
window.getRuntimeScope        = getRuntimeScope;
window.isPlatformRuntime      = isPlatformRuntime;
window.isRestaurantRuntime    = isRestaurantRuntime;
window.validateRuntimeScope   = validateRuntimeScope;
window.getStoredRuntimeScope  = getStoredRuntimeScope;
// 7F.1G.4 — Typed session constructors (globally available for runtime modules)
window.buildPlatformSession   = buildPlatformSession;
window.buildRestaurantSession = buildRestaurantSession;
window.getScopedSession       = getScopedSession;
// 7F.1G.5 — Scope assertion helpers (call at top of any runtime page script)
window.assertRestaurantScope  = assertRestaurantScope;
window.assertPlatformScope    = assertPlatformScope;

// ── 7F.1H — Inactivity Timeout global exports ───────────────────────────────
// Expose inactivity helpers so any page script can hook into the idle watcher.
window.touchActivity                = touchActivity;
window.isSessionExpiredByInactivity = isSessionExpiredByInactivity;
window.startInactivityWatcher       = startInactivityWatcher;
window.SESSION_TIMEOUT_MS           = SESSION_TIMEOUT_MS;

// ── 10. BACKWARD-COMPAT EXPORTS ─────────────────────────────────────
// All previously global functions remain available so existing modules
// don't need changes. New modules should prefer TF_AUTH.* methods.

console.log(
  '[Auth 7F.1G] ✅ Phase 7F.1G Runtime Isolation loaded.',
  'Role:', normalizeRole(getRole()) || '(not logged in)',
  '| Scope:', getStoredRuntimeScope(),
  '| Restaurant:', getRestaurantId() || '(none)',
  '| Runtime:', getRuntimeTarget() || 'unknown',
  '| Session:', localStorage.getItem(TF_KEYS.sessionId) || '(none)',
  '| Roles registered:', Object.keys(TF_ROLE_METADATA).join(', '),
  '\n  ✔ 7F.1G.4 Typed session builders: buildPlatformSession, buildRestaurantSession, getScopedSession',
  '\n  ✔ 7F.1G.5 Scope assertions: assertRestaurantScope, assertPlatformScope',
  '\n  ✔ 7F.1G.8 clearSession() guards against wiping platform scope when sa_token is live'
);